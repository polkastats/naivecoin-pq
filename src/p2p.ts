import {randomBytes} from 'node:crypto';
import WebSocket, {WebSocketServer} from 'ws';
import {
    addBlockToChain, Block, BlockHeader, blockWork, followsChainRules, getBlockchain, getChainWork, getCurrentTimestamp,
    getLatestBlock, getOurChainWork, handleReceivedTransaction, isTooFarAhead, isValidNextHeader, MAX_FUTURE_SECONDS,
    isKnownInvalidBlock, isValidBlockStructure, isValidNewBlock, replaceChain
} from './blockchain.js';
import {
    Announcement, decodeAnnouncement, decodeBlocks, decodeHeaders, decodeTransactions, encodeAnnouncement, encodeBlock,
    encodeBlocks, encodeHeaders, encodeTransactions
} from './encoding.js';
import {logger, short} from './log.js';
import {getTxSize, Transaction} from './transaction.js';
import {loadPeers, savePeers} from './storage.js';
import {getTransactionPool} from './transactionPool.js';
import {ipGroup, isLoopback, isPrivateHost, normalizeIp, sendWithin, takeWithinBudget, tokenBucket} from './util.js';

const log = logger('p2p');
const syncLog = logger('sync');

const sockets: WebSocket[] = [];

// Byte budget for the blocks or transactions of one RESPONSE_BLOCKS or RESPONSE_TRANSACTION_POOL message, in their
// binary encoding. Above MAX_BLOCK_BYTES, so a batch always carries at least one whole block. The chain itself can
// grow without limit: it syncs in batches.
const MAX_BATCH_BYTES: number = 4 * 1024 * 1024;

// Largest WebSocket message we accept (ws closes the connection with code 1009 above this): the biggest batch plus
// headroom. Binary frames have no escaping to allow for (JSON needed 16 MiB).
const MAX_P2P_MESSAGE_BYTES: number = MAX_BATCH_BYTES + 1024 * 1024;

// What we send a peer waits in our memory until it reads it. A peer that asks for blocks or the pool and never reads
// would make that grow without limit (each answer is up to MAX_BATCH_BYTES). Past two batches waiting, it is
// disconnected: not banned, it may only be on a slow link.
const MAX_SEND_BUFFER_BYTES: number = 2 * MAX_BATCH_BYTES;

// Messages that carry blocks, headers or transactions (2, 4, 6, 11) are binary WebSocket frames: the type byte, then
// the list in its binary encoding (encoding.ts). The others are small and stay JSON text frames: {"type": n, "data": "<json>"}.
enum MessageType {
    QUERY_LATEST = 0,               // -> RESPONSE_BLOCKCHAIN
    // 1 was QUERY_ALL (whole chain in one message): removed, use QUERY_BLOCKS
    RESPONSE_BLOCKCHAIN = 2,        // binary: our chain's total work, then [latestBlock] (an announcement)
    QUERY_TRANSACTION_POOL = 3,     // -> RESPONSE_TRANSACTION_POOL
    RESPONSE_TRANSACTION_POOL = 4,  // binary: Transaction[] (up to MAX_BATCH_BYTES)
    QUERY_BLOCKS = 5,               // data: {"from": blockIndex} or {"locator": LocatorEntry[]} -> RESPONSE_BLOCKS
    RESPONSE_BLOCKS = 6,            // binary: Block[] from "from", or from just after the fork point (up to MAX_BATCH_BYTES)
    HELLO = 7,                      // data: Hello. First message on every connection, in both directions
    QUERY_PEERS = 8,                // -> RESPONSE_PEERS
    RESPONSE_PEERS = 9,             // data: string[], up to MAX_SHARED_PEERS dialable ws:// URLs
    QUERY_HEADERS = 10,             // data: {"from": blockIndex} or {"locator": LocatorEntry[]} -> RESPONSE_HEADERS
    RESPONSE_HEADERS = 11,          // binary: up to MAX_HEADERS 88-byte headers, from "from" or just after the fork point
}

// Headers per RESPONSE_HEADERS: 176 KB.
const MAX_HEADERS = 2000;

// The handshake. Both sides send HELLO first and process nothing else until the other's arrives: peers on another
// protocol version or another chain (genesis) are disconnected instead of misunderstanding each other quietly.
// 2: blocks and transactions in their binary encoding; 3: proportional difficulty retarget; 4: announcements carry the
// chain's total work, and the chain with the most work wins; 5: headers-first sync; 6: slow-block relief (#86).
const PROTOCOL_VERSION = 6;
const HELLO_TIMEOUT_MS = 5000;
const nodeId: string = randomBytes(16).toString('hex'); // random per run: spots a connection to ourselves
const publicUrl: string | undefined = process.env.P2P_URL; // where other nodes can dial us, if anywhere

interface Hello {
    protocol: number;
    genesis: string;
    nodeId: string;
    url?: string;     // the sender's dialable P2P address (for peer discovery)
    time?: number;    // the sender's clock, in Unix seconds: spots clock skew at the handshake
}

// Connections whose HELLO checked out. Nothing but HELLO is processed from any other connection.
const ready = new Set<WebSocket>();

// Peer discovery. A node dials its bootstrap peers (PEERS) and the peers it remembers (DATA_DIR/peers.json), learns
// new addresses from handshakes (HELLO url) and from its peers' lists (RESPONSE_PEERS), and redials dropped
// outbound connections with exponential backoff. Bootstrap peers are retried forever; others are forgotten after
// MAX_DIAL_FAILURES failures in a row.
const MAX_OUTBOUND = 8;
const MAX_INBOUND = 32;
const MAX_KNOWN_PEERS = 256;       // a peer can't grow our address book without bound
const MAX_SHARED_PEERS = 32;       // per RESPONSE_PEERS
const MAX_DIAL_FAILURES = 5;
const MAX_REDIAL_DELAY_MS = 5 * 60 * 1000;
const bootstrapPeers: string[] = (process.env.PEERS || '').split(',').map((p) => p.trim()).filter((p) => p !== '');
const knownPeers = new Set<string>();
const selfUrls = new Set<string>();             // URLs that turned out to be this node
const outbound = new Map<string, WebSocket>();  // URL -> connection we opened (or are opening)
const dialFailures = new Map<string, number>();
const peerUrls = new Map<WebSocket, string>();  // a connection's dialable URL: dialled, or announced in HELLO
const peerNodeIds = new Map<WebSocket, string>(); // a handshaken connection's node id: one connection per node
const inbound = new Set<WebSocket>();

const isValidPeerUrl = (url: unknown): url is string =>
    typeof url === 'string' && url.length <= 200 && /^wss?:\/\/\S+$/.test(url);

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname;
    } catch {
        return '';
    }
};

// Addresses learned from other peers (HELLO, RESPONSE_PEERS, the saved peers.json) are only proposals. Dialing a
// private one would let any peer make this node knock on hosts inside its own network, cloud metadata services
// included, so they are dropped, unless this node is itself on a private network (its own address or a bootstrap peer
// is private, or the operator added a private peer: a local testnet, Docker Compose, the tests). Addresses the operator
// gives (PEERS, /addPeer) always count.
let onPrivateNetwork: boolean = [publicUrl, ...bootstrapPeers].some((u) => u !== undefined && isPrivateHost(hostOf(u)));
const isLearnable = (url: unknown): url is string =>
    isValidPeerUrl(url) && url !== publicUrl && !selfUrls.has(url) && !knownPeers.has(url)
    && (onPrivateNetwork || !isPrivateHost(hostOf(url)));

// The address book is MAX_KNOWN_PEERS entries. A full book used to refuse everything new, so whoever filled it first
// (one peer's list of its own addresses) kept it. Now a newcomer replaces a random address we never managed to connect
// to: addresses that worked (`tried`) stay, so a flood of proposals can't push out the peers that are known to work.
// And each connection may propose at most MAX_LEARNED_PER_PEER addresses.
const MAX_LEARNED_PER_PEER = 32;
const tried = new Set<string>();
const learnedFrom = new Map<WebSocket, number>();

const rememberPeer = (url: string, fromOperator = false): void => {
    if (!(fromOperator ? isValidPeerUrl(url) && !knownPeers.has(url) : isLearnable(url))) {
        if (isValidPeerUrl(url) && !fromOperator && !onPrivateNetwork && isPrivateHost(hostOf(url))) {
            log.debug('Ignored a private peer address learned from the network', {url: url.slice(0, 100)});
        }
        return;
    }
    if (knownPeers.size >= MAX_KNOWN_PEERS) {
        const untried = [...knownPeers].filter((u) => !tried.has(u) && !bootstrapPeers.includes(u));
        if (untried.length === 0) {
            return;
        }
        knownPeers.delete(untried[Math.floor(Math.random() * untried.length)]);
    }
    knownPeers.add(url);
    savePeers([...knownPeers]);
};

// What a connection proposes: up to its remaining share of MAX_LEARNED_PER_PEER new, learnable addresses.
const learnPeers = (ws: WebSocket, urls: unknown[]): void => {
    const used = learnedFrom.get(ws) ?? 0;
    const fresh = urls.filter(isLearnable).slice(0, Math.max(0, MAX_LEARNED_PER_PEER - used));
    learnedFrom.set(ws, used + fresh.length);
    fresh.forEach((url) => rememberPeer(url));
    urls.filter((u) => isValidPeerUrl(u) && !isLearnable(u) && !onPrivateNetwork && isPrivateHost(hostOf(u)))
        .forEach((u) => log.debug('Ignored a private peer address learned from the network', {url: (u as string).slice(0, 100)}));
};

const forgetPeer = (url: string): void => {
    if (knownPeers.delete(url)) {
        savePeers([...knownPeers]);
    }
};

const connectedTo = (url: string): boolean => outbound.has(url) || [...peerUrls.values()].includes(url);

const dial = (url: string): void => {
    if (selfUrls.has(url) || url === publicUrl || connectedTo(url) || outbound.size >= MAX_OUTBOUND) {
        return;
    }
    const ws: WebSocket = new WebSocket(url, {maxPayload: MAX_P2P_MESSAGE_BYTES});
    outbound.set(url, ws);
    peerUrls.set(ws, url);
    ws.on('open', () => initConnection(ws));
    ws.on('error', () => { /* 'close' follows */ });
    ws.on('close', () => {
        const wasReady = ready.has(ws);
        outbound.delete(url);
        peerUrls.delete(ws);
        scheduleRedial(url, wasReady);
    });
};

const scheduleRedial = (url: string, wasReady: boolean): void => {
    if (selfUrls.has(url) || connectedTo(url) || (!knownPeers.has(url) && !bootstrapPeers.includes(url))) {
        return;
    }
    const failures = wasReady ? 0 : (dialFailures.get(url) ?? 0) + 1;
    dialFailures.set(url, failures);
    if (failures >= MAX_DIAL_FAILURES && !bootstrapPeers.includes(url)) {
        log.debug('Forgetting peer after failed dials', {url, failures});
        forgetPeer(url);
        return;
    }
    const delay = Math.min(MAX_REDIAL_DELAY_MS, 1000 * 2 ** failures);
    setTimeout(() => dial(url), delay);
};

const dialMore = (): void => {
    for (const url of [...bootstrapPeers, ...knownPeers]) {
        if (outbound.size >= MAX_OUTBOUND) {
            return;
        }
        dial(url);
    }
};

const responsePeersMsg = (ws: WebSocket): Message => ({
    'type': MessageType.RESPONSE_PEERS,
    'data': JSON.stringify([...knownPeers].filter((url) => url !== peerUrls.get(ws))
        .sort(() => Math.random() - 0.5).slice(0, MAX_SHARED_PEERS))
});

class Message {
    public type: MessageType;
    public data: any;
}

// A sync with one peer, headers first. Phase 1 streams the peer's 88-byte headers from the last block we share (the
// fork point), checking each one's proof of work, difficulty and timestamps as it arrives and keeping only the last 11:
// memory stays flat however long the chain. Only if the headers carry more work than our chain does phase 2 download
// the blocks. A chain that extends ours is added block by block, each one validated in full as it arrives, so nothing
// piles up. A fork (it replaces some of our blocks) is held until its last block and then validated by replaceChain:
// holding it costs memory, but its headers already proved more work than ours since the fork point, which takes real
// hash power to fake. (Before, every block of a claimed chain was held until the end, and a fork from genesis at
// difficulty 0 cost nothing to make: enough of it ran a node out of memory.)
interface ChainSync {
    claimed: bigint;          // the total work the peer announced
    phase: 'headers' | 'blocks';
    fork: number | null;      // the last block we share; null until the first headers arrive
    forkHash: string;
    window: BlockHeader[];    // the last 11 headers checked (ours up to the fork, then the peer's)
    work: bigint;             // our chain's work up to the fork, plus every header checked
    target: number;           // phase 2: the index of the last header, where the download ends
    next: number;             // phase 2: the next block to ask for
    blocks: Block[] | null;   // phase 2, a fork: our chain up to the fork point, then the peer's blocks so far
}

// One of our blocks, so a peer can find the last block we have in common (the fork point).
interface LocatorEntry {
    index: number;
    hash: string;
}
const MAX_LOCATOR_ENTRIES = 128;
const syncs = new Map<WebSocket, ChainSync>();

// Misbehaving peers. Every connection gets a message rate limit and a budget of transactions it may make us verify,
// and collects points for invalid data. At MISBEHAVIOUR_LIMIT points it is disconnected and its address group (an IPv4
// address, or an IPv6 /64: util.ts, ipGroup) banned for BAN_SECONDS. Transactions earn no points: an honest peer
// relaying its pool right after a block sends transactions that are double spends for us; the budget bounds the
// signature checks instead. Loopback peers (this machine) are only disconnected, never banned or capped per group.
const MISBEHAVIOUR_LIMIT = 100;
const banMs: number = (parseInt(process.env.BAN_SECONDS) || 3600) * 1000;
const MAX_INBOUND_PER_IP = 4;
const banned = new Map<string, number>(); // address group -> banned until (ms)

interface PeerLimits {
    ip: string;
    group: string;            // its address group (ipGroup): what bans apply to
    messages: () => boolean;  // 100 at once, 20 per second
    inputs: (count: number) => boolean;  // transaction inputs whose signatures we check: 500 at once, 50 per second
    score: number;
}
const limits = new Map<WebSocket, PeerLimits>();

const remoteIp = (ws: WebSocket): string => normalizeIp((ws as any)._socket?.remoteAddress ?? '');

const isBanned = (group: string): boolean => {
    const until = banned.get(group);
    if (until !== undefined && Date.now() >= until) {
        banned.delete(group);
    }
    return banned.has(group);
};

// A full node still takes newcomers. With every inbound slot taken, it makes room by dropping one inbound peer, chosen
// so that whoever fills the slots mostly displaces themselves: never one of the PROTECTED_USEFUL peers that most
// recently gave us a block or transaction we accepted, nor one of the PROTECTED_OLDEST longest connected; of the rest,
// the youngest connection from the address group with the most connections. (Bitcoin evicts along the same lines.)
// Before, 8 IPv4 addresses, or one IPv6 /64, could take all 32 slots and lock every new user out.
const PROTECTED_USEFUL = 8;
const PROTECTED_OLDEST = 8;
const connectedAt = new Map<WebSocket, number>();
const lastUseful = new Map<WebSocket, number>();
const markUseful = (ws: WebSocket): void => {
    lastUseful.set(ws, Date.now());
};

const evictionCandidate = (): WebSocket | undefined => {
    const peers = [...inbound].filter((s) => s.readyState === WebSocket.OPEN);
    const protectedPeers = new Set([
        ...peers.filter((s) => lastUseful.has(s)).sort((a, b) => lastUseful.get(b) - lastUseful.get(a)).slice(0, PROTECTED_USEFUL),
        ...[...peers].sort((a, b) => connectedAt.get(a) - connectedAt.get(b)).slice(0, PROTECTED_OLDEST),
    ]);
    const byGroup = new Map<string, WebSocket[]>();
    for (const s of peers.filter((p) => !protectedPeers.has(p))) {
        const group = ipGroup(remoteIp(s));
        byGroup.has(group) ? byGroup.get(group).push(s) : byGroup.set(group, [s]);
    }
    const largest = [...byGroup.values()].sort((a, b) => b.length - a.length)[0];
    return largest?.sort((a, b) => connectedAt.get(b) - connectedAt.get(a))[0];
};

const penalize = (ws: WebSocket, points: number, why: string): void => {
    const peer = limits.get(ws);
    if (peer === undefined) {
        return;
    }
    peer.score += points;
    log.debug('Peer misbehaved', {peer: peer.ip, reason: why, points, score: peer.score});
    if (peer.score < MISBEHAVIOUR_LIMIT) {
        return;
    }
    if (isLoopback(peer.ip)) {
        log.warn('Disconnected misbehaving peer (loopback peers are never banned)', {peer: peer.ip, score: peer.score});
    } else {
        banned.set(peer.group, Date.now() + banMs);
        log.warn('Banned misbehaving peer', {peer: peer.ip, score: peer.score, for: `${banMs / 1000}s`});
        if (peerUrls.has(ws)) {
            forgetPeer(peerUrls.get(ws));
        }
    }
    limits.delete(ws);
    ws.close();
};

const initP2PServer = (p2pPort: number) => {
    const server = new WebSocketServer({port: p2pPort, maxPayload: MAX_P2P_MESSAGE_BYTES});
    server.on('connection', (ws: WebSocket, req) => {
        const ip = normalizeIp(req.socket.remoteAddress ?? ''), group = ipGroup(ip);
        if (isBanned(group)) {
            log.debug('Refused connection from banned peer', {peer: ip});
            ws.close();
            return;
        }
        if (!isLoopback(ip) && [...inbound].filter((s) => ipGroup(remoteIp(s)) === group).length >= MAX_INBOUND_PER_IP) {
            log.debug('Refused connection: too many from one address', {peer: ip, group, max: MAX_INBOUND_PER_IP});
            ws.close();
            return;
        }
        if (inbound.size >= MAX_INBOUND) {
            const evicted = evictionCandidate();
            if (evicted === undefined) {
                log[connectionLevel('warn')]('Refused connection: inbound limit reached', {peer: ip, max: MAX_INBOUND});
                ws.close();
                return;
            }
            log[connectionLevel('info')]('Inbound slots full: dropped a peer to make room', {dropped: peerName(evicted), for: ip});
            inbound.delete(evicted);
            evicted.terminate();
        }
        inbound.add(ws);
        ws.on('close', () => inbound.delete(ws));
        initConnection(ws);
    });
    log.info('P2P listening', {port: p2pPort, node: nodeId.slice(0, 8), protocol: PROTOCOL_VERSION,
        genesis: short(getBlockchain()[0].hash), url: publicUrl});
    loadPeers().forEach((url) => rememberPeer(url)); // learned earlier: no more trusted than when it was learned
    dialMore();
};

const getSockets = () => sockets;

// A connection for log lines: its dialable address if we know one, else ip:port.
const peerName = (ws: WebSocket): string =>
    peerUrls.get(ws) ?? `${remoteIp(ws)}:${(ws as any)._socket?.remotePort ?? '?'}`;

const handshakenPeers = (): number => ready.size;

const initConnection = (ws: WebSocket) => {
    limits.set(ws, {ip: remoteIp(ws), group: ipGroup(remoteIp(ws)), messages: tokenBucket(100, 20), inputs: tokenBucket(500, 50), score: 0});
    connectedAt.set(ws, Date.now());
    sockets.push(ws);
    initMessageHandler(ws);
    initErrorHandler(ws);
    write(ws, helloMsg());
    setTimeout(() => {
        if (!ready.has(ws) && ws.readyState === WebSocket.OPEN) {
            log.debug('Disconnected silent peer: no handshake in time', {peer: peerName(ws), after: `${HELLO_TIMEOUT_MS}ms`});
            ws.close();
        }
    }, HELLO_TIMEOUT_MS);
};

const helloMsg = (): Message => ({
    'type': MessageType.HELLO,
    'data': JSON.stringify({protocol: PROTOCOL_VERSION, genesis: getBlockchain()[0].hash, nodeId,
        time: getCurrentTimestamp(), ...(publicUrl ? {url: publicUrl} : {})})
});

// Why this HELLO is unacceptable, or null if it's fine.
const helloProblem = (hello: any): string | null => {
    if (hello == null || typeof hello !== 'object') {
        return 'malformed HELLO';
    }
    if (hello.protocol !== PROTOCOL_VERSION) {
        return `protocol version ${String(hello.protocol).slice(0, 20)}, we speak ${PROTOCOL_VERSION}`;
    }
    if (hello.genesis !== getBlockchain()[0].hash) {
        return 'different genesis block: another network';
    }
    if (typeof hello.nodeId !== 'string' || !/^[0-9a-f]{32}$/.test(hello.nodeId)) {
        return 'malformed node id';
    }
    if (hello.nodeId === nodeId) {
        return 'connected to ourselves';
    }
    if (hello.url !== undefined && (typeof hello.url !== 'string' || hello.url.length > 200 || !/^wss?:\/\/\S+$/.test(hello.url))) {
        return 'malformed url';
    }
    if (hello.time !== undefined && !Number.isSafeInteger(hello.time)) {
        return 'malformed time';
    }
    return null;
};

const handleHello = (ws: WebSocket, hello: Hello) => {
    if (ready.has(ws)) {
        return; // only the first HELLO counts
    }
    const problem = helloProblem(hello);
    if (problem !== null) {
        // Another version or another network is worth an operator's attention; the rest is noise.
        const level = problem.startsWith('protocol version') || problem.startsWith('different genesis') ? connectionLevel('warn') : 'debug';
        log[level]('Handshake failed, disconnecting', {peer: peerName(ws), reason: problem});
        if (problem === 'connected to ourselves' && peerUrls.has(ws)) {
            selfUrls.add(peerUrls.get(ws));      // never dial that address again
            forgetPeer(peerUrls.get(ws));
        }
        ws.close();
        return;
    }
    // Already connected to this node (it dialled us, or we know it under another address): keep the existing
    // connection, attach this address to it so nobody redials it, and close the new one.
    const existing = [...peerNodeIds].find(([, id]) => id === hello.nodeId)?.[0];
    if (existing !== undefined) {
        log.debug('Closed duplicate connection to a known node', {peer: peerName(ws), node: hello.nodeId.slice(0, 8)});
        if (peerUrls.has(ws) && !peerUrls.has(existing)) {
            peerUrls.set(existing, peerUrls.get(ws));
        }
        ws.close();
        return;
    }
    peerNodeIds.set(ws, hello.nodeId);
    ready.add(ws);
    if (hello.url !== undefined) {
        if (!peerUrls.has(ws)) {
            peerUrls.set(ws, hello.url);         // an inbound peer: now we know where it can be dialled
        }
        learnPeers(ws, [hello.url]);
    }
    if (outbound.get(peerUrls.get(ws)) === ws) {
        tried.add(peerUrls.get(ws)); // we dialed it and it answered: an address that works
    }
    log[connectionLevel('info')]('Peer connected', {peer: peerName(ws), node: hello.nodeId.slice(0, 8), inbound: inbound.has(ws),
        peers: ready.size});
    if (hello.time !== undefined) {
        checkClock(ws, hello.time - getCurrentTimestamp());
    }
    write(ws, queryChainLengthMsg());
    write(ws, queryTransactionPoolMsg());
    write(ws, {'type': MessageType.QUERY_PEERS, 'data': null});
};

// Lines any peer can trigger at will, by connecting and disconnecting: connections, refusals, failed handshakes. Up to 30
// at their level, then one every 2 seconds; past that they drop to debug, so a peer cycling connections can't fill the
// disk with logs. Saying so once when it starts.
const connectionLogs = tokenBucket(30, 0.5);
let connectionLogsQuiet = false;
const connectionLevel = (level: 'warn' | 'info'): 'warn' | 'info' | 'debug' => {
    if (connectionLogs()) {
        connectionLogsQuiet = false;
        return level;
    }
    if (!connectionLogsQuiet) {
        connectionLogsQuiet = true;
        log.info('Connection lines are coming faster than one every 2 s: logging them at debug until they slow down');
    }
    return 'debug';
};

// Clock skew. A block more than MAX_FUTURE_SECONDS ahead of a node's clock is refused, so a clock off by about a minute
// keeps a node from following the chain (behind), or makes every other node refuse the blocks it mines (ahead). Neither
// side can tell whose clock is wrong; the operator can, so the node says so, plainly: at the handshake, when a peer's
// clock differs from ours by more than half the limit, and when a block from a peer is too far ahead.
const checkClock = (ws: WebSocket, peerAhead: number): void => {
    if (Math.abs(peerAhead) > MAX_FUTURE_SECONDS / 2) {
        log.warn('Clock differs from a peer\'s: blocks more than a minute ahead of a node\'s clock are refused; '
            + 'sync this machine\'s clock (NTP) if it is the one that is off', {peer: peerName(ws), peerAhead: `${peerAhead}s`});
    }
};

// A block too far ahead of our clock isn't invalid, only early, or our clock is behind. It costs the peer no points:
// a node whose clock runs slow would otherwise ban every honest peer. The sync stops; the next announcement retries it.
// Warned at most once a minute: with a slow clock, every block looks early.
let lastClockWarning = 0;
const refuseEarlyBlock = (ws: WebSocket, block: BlockHeader): void => {
    const ahead = block.timestamp - getCurrentTimestamp();
    const level = Date.now() - lastClockWarning > 60 * 1000 ? 'warn' : 'debug';
    if (level === 'warn') {
        lastClockWarning = Date.now();
    }
    syncLog[level]('Refused a block too far ahead of this machine\'s clock: if this keeps happening, sync the clock (NTP)',
        {peer: peerName(ws), number: block.index, ahead: `${ahead}s`, max: `${MAX_FUTURE_SECONDS}s`});
};

const JSONToObject = <T>(data: string): T => {
    try {
        return JSON.parse(data);
    } catch (e) {
        log.trace('Unparsable JSON', {error: e.message});
        return null;
    }
};

const BINARY_MESSAGES = new Set<number>([
    MessageType.RESPONSE_BLOCKCHAIN, MessageType.RESPONSE_TRANSACTION_POOL, MessageType.RESPONSE_BLOCKS,
    MessageType.RESPONSE_HEADERS,
]);

// Untrusted input: only {type: <known MessageType that isn't binary>, data: string | null} is accepted.
const isValidMessage = (m: any): m is Message =>
    m != null && typeof m === 'object'
    && Number.isInteger(m.type) && MessageType[m.type] !== undefined && !BINARY_MESSAGES.has(m.type)
    && (m.data === null || typeof m.data === 'string');

// A binary frame: the type byte, then the encoded blocks or transactions. Null unless it decodes exactly; decoding
// recomputes every tx id and block hash, so what comes out is canonical.
const parseBinaryMessage = (bytes: Buffer): Message | null => {
    const type = bytes[0];
    if (!BINARY_MESSAGES.has(type)) {
        return null;
    }
    try {
        const payload = bytes.subarray(1);
        const data = type === MessageType.RESPONSE_TRANSACTION_POOL ? decodeTransactions(payload)
            : type === MessageType.RESPONSE_BLOCKCHAIN ? decodeAnnouncement(payload)
            : type === MessageType.RESPONSE_HEADERS ? decodeHeaders(payload) : decodeBlocks(payload);
        return {type, data};
    } catch (e) {
        log.debug('Undecodable message', {type: MessageType[type], reason: e.message});
        return null;
    }
};

const binaryMessage = (type: MessageType, payload: Uint8Array): Uint8Array => {
    const frame = new Uint8Array(1 + payload.length);
    frame[0] = type;
    frame.set(payload, 1);
    return frame;
};

const initMessageHandler = (ws: WebSocket) => {
    ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
        const bytes: Buffer = Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]);

        if (limits.has(ws) && !limits.get(ws).messages()) {
            penalize(ws, 1, 'message rate exceeded');
            return;
        }
        try {
            const message: Message = isBinary ? parseBinaryMessage(bytes) : JSONToObject<Message>(bytes.toString());
            if (message === null || (!isBinary && !isValidMessage(message))) {
                log.debug('Invalid message from peer', {peer: peerName(ws), bytes: bytes.length,
                    start: isBinary ? `binary type ${bytes[0]}` : bytes.toString().slice(0, 80)});
                penalize(ws, 10, 'invalid message');
                return;
            }
            if (message.type === MessageType.HELLO) {
                handleHello(ws, JSONToObject<Hello>(message.data));
                return;
            }
            if (!ready.has(ws)) {
                log.debug('Ignored message before handshake', {peer: peerName(ws), type: MessageType[message.type]});
                return;
            }
            log.trace('Received message', {peer: peerName(ws), type: MessageType[message.type], bytes: bytes.length});
            switch (message.type) {
                case MessageType.QUERY_LATEST:
                    write(ws, responseLatestMsg());
                    break;
                case MessageType.RESPONSE_BLOCKCHAIN:
                    handleBlockchainResponse(ws, message.data);
                    break;
                case MessageType.QUERY_BLOCKS: {
                    const from = startOfBlocksQuery(JSONToObject(message.data));
                    if (from === null) {
                        log.debug('Invalid block request', {peer: peerName(ws), data: String(message.data).slice(0, 80)});
                        penalize(ws, 10, 'invalid QUERY_BLOCKS');
                        break;
                    }
                    write(ws, responseBlocksMsg(from));
                    break;
                }
                case MessageType.RESPONSE_BLOCKS:
                    handleBlocksResponse(ws, message.data);
                    break;
                case MessageType.QUERY_HEADERS: {
                    const from = startOfBlocksQuery(JSONToObject(message.data));
                    if (from === null) {
                        log.debug('Invalid header request', {peer: peerName(ws), data: String(message.data).slice(0, 80)});
                        penalize(ws, 10, 'invalid QUERY_HEADERS');
                        break;
                    }
                    write(ws, responseHeadersMsg(from));
                    break;
                }
                case MessageType.RESPONSE_HEADERS:
                    handleHeadersResponse(ws, message.data);
                    break;
                case MessageType.QUERY_TRANSACTION_POOL:
                    write(ws, responseTransactionPoolMsg());
                    break;
                case MessageType.QUERY_PEERS:
                    write(ws, responsePeersMsg(ws));
                    break;
                case MessageType.RESPONSE_PEERS: {
                    const urls = JSONToObject<string[]>(message.data);
                    if (!Array.isArray(urls) || urls.length > MAX_SHARED_PEERS) {
                        log.debug('Invalid peer list', {peer: peerName(ws)});
                        penalize(ws, 10, 'invalid RESPONSE_PEERS');
                        break;
                    }
                    learnPeers(ws, urls);
                    dialMore();
                    break;
                }
                case MessageType.RESPONSE_TRANSACTION_POOL: {
                    const receivedTransactions: Transaction[] = message.data;
                    const added: Transaction[] = [];
                    let overBudget = 0;
                    // Charged per input, and only for transactions that get as far as their signatures. Over budget:
                    // not verified, and no points (gossip will offer it again).
                    const mayVerify = (inputs: number): boolean => {
                        const ok = limits.get(ws)?.inputs(inputs) ?? false;
                        overBudget += ok ? 0 : 1;
                        return ok;
                    };
                    receivedTransactions.forEach((transaction: Transaction) => {
                        try {
                            handleReceivedTransaction(transaction, mayVerify); // throws if not added to the pool
                            added.push(transaction);
                        } catch (e) {
                            log.trace('Transaction from peer not added', {peer: peerName(ws), id: short(transaction.id), reason: e.message});
                        }
                    });
                    if (overBudget > 0) {
                        log.debug('Skipped transactions over the peer\'s verification budget', {peer: peerName(ws), count: overBudget});
                        askPoolAgainLater(ws);
                    }
                    // Only what is new to us, once per batch. Sending the whole pool (up to 4 MiB) to every peer after
                    // each addition was quadratic traffic, and every peer had to look through all of it.
                    if (added.length > 0) {
                        markUseful(ws);
                    }
                    broadcastTransactions(added);
                    break;
                }
            }
        } catch (e) {
            log.error('Error handling a peer message', {peer: peerName(ws), error: e.message});
        }
    });
};

// A Message goes out as JSON text; a Uint8Array is an already built binary frame.
const write = (ws: WebSocket, message: Message | Uint8Array): void => {
    const queued = ws.bufferedAmount;
    if (!sendWithin(ws, message instanceof Uint8Array ? message : JSON.stringify(message), MAX_SEND_BUFFER_BYTES)) {
        log.debug('Disconnected a peer that is not reading what we send', {peer: peerName(ws), queued});
    }
};
const broadcast = (message: Message | Uint8Array): void => sockets.filter((s) => ready.has(s)).forEach((s) => write(s, message));

const queryChainLengthMsg = (): Message => ({'type': MessageType.QUERY_LATEST, 'data': null});

const responseLatestMsg = (): Uint8Array =>
    binaryMessage(MessageType.RESPONSE_BLOCKCHAIN, encodeAnnouncement(getOurChainWork(), [getLatestBlock()]));

const queryBlocksMsg = (from: number): Message => ({
    'type': MessageType.QUERY_BLOCKS,
    'data': JSON.stringify({from})
});

// Our blocks from the tip backwards: the last 10 one by one, then exponentially sparser, always ending at
// genesis. About 10 + log2(height) entries; a fork within the last 10 blocks is found exactly.
const blockLocator = (chain: Block[]): LocatorEntry[] => {
    const locator: LocatorEntry[] = [];
    let step = 1;
    for (let i = chain.length - 1; i > 0; i -= step) {
        locator.push({index: i, hash: chain[i].hash});
        if (locator.length >= 10) {
            step *= 2;
        }
    }
    locator.push({index: 0, hash: chain[0].hash});
    return locator;
};

const queryHeadersMsg = (query: {locator: LocatorEntry[]} | {from: number}): Message => ({
    'type': MessageType.QUERY_HEADERS,
    'data': JSON.stringify(query)
});

const responseHeadersMsg = (from: number): Uint8Array =>
    binaryMessage(MessageType.RESPONSE_HEADERS, encodeHeaders(getBlockchain().slice(from, from + MAX_HEADERS)));

// Where the answer to a QUERY_BLOCKS starts; null if the query is malformed. For a locator: right after the first
// entry that is also in our chain (the fork point), or past our tip (nothing to send) if no entry is.
const startOfBlocksQuery = (query: any): number | null => {
    if (query == null || typeof query !== 'object') {
        return null;
    }
    if (Number.isSafeInteger(query.from) && query.from >= 0) {
        return query.from;
    }
    if (!Array.isArray(query.locator) || query.locator.length > MAX_LOCATOR_ENTRIES) {
        return null;
    }
    const chain = getBlockchain();
    for (const entry of query.locator) {
        if (entry != null && Number.isSafeInteger(entry.index) && entry.index >= 0
                && chain[entry.index] !== undefined && chain[entry.index].hash === entry.hash) {
            return entry.index + 1;
        }
    }
    return chain.length;
};

const responseBlocksMsg = (from: number): Uint8Array => binaryMessage(MessageType.RESPONSE_BLOCKS,
    encodeBlocks(takeWithinBudget(getBlockchain().slice(from), MAX_BATCH_BYTES, (block) => encodeBlock(block).length)));

const queryTransactionPoolMsg = (): Message => ({
    'type': MessageType.QUERY_TRANSACTION_POOL,
    'data': null
});

const responseTransactionPoolMsg = (): Uint8Array => binaryMessage(MessageType.RESPONSE_TRANSACTION_POOL,
    encodeTransactions(takeWithinBudget(getTransactionPool(), MAX_BATCH_BYTES, getTxSize)));

const initErrorHandler = (ws: WebSocket) => {
    const closeConnection = (myWs: WebSocket) => {
        if (ready.has(myWs)) {
            ready.delete(myWs);
            log[connectionLevel('info')]('Peer disconnected', {peer: peerName(myWs), peers: ready.size});
        } else if (sockets.includes(myWs)) {
            log.debug('Connection closed before the handshake', {peer: peerName(myWs)});
        }
        syncs.delete(myWs);
        limits.delete(myWs);
        connectedAt.delete(myWs);
        lastUseful.delete(myWs);
        learnedFrom.delete(myWs);
        ready.delete(myWs);
        peerNodeIds.delete(myWs);
        if (!outbound.has(peerUrls.get(myWs))) {
            peerUrls.delete(myWs);               // inbound; outbound connections clean up in dial()
        }
        const i = sockets.indexOf(myWs);
        if (i >= 0) { // 'error' and 'close' can both fire: never splice(-1) another peer away
            sockets.splice(i, 1);
        }
    };
    ws.on('close', () => closeConnection(ws));
    ws.on('error', () => closeConnection(ws));
};

// A peer announced its latest block and its chain's total work. Only more work than ours is worth anything: the chain
// with the most work wins, however many blocks it has. (Upstream compared block numbers, so a heavier chain with
// fewer blocks was never even asked for, and two halves of a network could stay split.)
const handleBlockchainResponse = (ws: WebSocket, announcement: Announcement) => {
    const receivedBlocks = announcement.blocks as Block[];
    if (receivedBlocks.length !== 1) {
        log.debug('Invalid block announcement: expected exactly one block', {peer: peerName(ws), blocks: receivedBlocks.length});
        return;
    }
    const latestBlockReceived: Block = receivedBlocks[0];
    if (!isValidBlockStructure(latestBlockReceived)) {
        log.debug('Invalid block announcement', {peer: peerName(ws)});
        penalize(ws, 10, 'invalid announced block');
        return;
    }
    if (announcement.work <= getOurChainWork()) {
        log.trace('Peer announced a chain with no more work than ours', {number: latestBlockReceived.index, peer: peerName(ws)});
        return;
    }
    // It extends our tip: just that block. Otherwise: download the peer's chain from the last block we share.
    if (getLatestBlock().hash !== latestBlockReceived.previousHash) {
        requestChain(ws, announcement.work);
        return;
    }
    if (addBlockToChain(latestBlockReceived)) {
        markUseful(ws);
        logger('chain').info('Imported new block', {number: latestBlockReceived.index, hash: short(latestBlockReceived.hash),
            txs: latestBlockReceived.data.length, peer: peerName(ws)});
        broadcast(responseLatestMsg());
    } else if (isTooFarAhead(latestBlockReceived.timestamp)) {
        refuseEarlyBlock(ws, latestBlockReceived);
    } else {
        logger('chain').debug('Rejected new block from peer', {number: latestBlockReceived.index,
            hash: short(latestBlockReceived.hash), peer: peerName(ws)});
        // Real proof of work but invalid transactions: no honest node relays that (each validates first).
        if (isKnownInvalidBlock(latestBlockReceived.hash)) {
            penalize(ws, 50, 'invalid block');
        }
    }
};

// Start (or resume) a sync with this peer. Resuming re-asks for the same batch, so a lost or stalled response heals on
// the peer's next announcement.
const requestChain = (ws: WebSocket, claimedWork: bigint) => {
    let sync = syncs.get(ws);
    if (sync === undefined) {
        sync = {claimed: claimedWork, phase: 'headers', fork: null, forkHash: '', window: [], work: 0n, target: 0, next: 0,
            blocks: null};
        syncs.set(ws, sync);
        syncLog.info('Syncing chain from peer', {peer: peerName(ws), ours: getLatestBlock().index,
            work: getOurChainWork().toString(), claimed: claimedWork.toString()});
    } else if (claimedWork > sync.claimed) {
        sync.claimed = claimedWork;
    }
    askNext(ws, sync);
};

const askNext = (ws: WebSocket, sync: ChainSync): void => {
    if (sync.phase === 'blocks') {
        write(ws, queryBlocksMsg(sync.next));
    } else if (sync.fork === null) {
        write(ws, queryHeadersMsg({locator: blockLocator(getBlockchain())})); // the answer starts after the fork point
    } else {
        write(ws, queryHeadersMsg({from: sync.window[sync.window.length - 1].index + 1}));
    }
};

// Phase 1: the peer's headers, checked as they stream in.
const handleHeadersResponse = (ws: WebSocket, headers: BlockHeader[]) => {
    const sync = syncs.get(ws);
    if (sync === undefined || sync.phase !== 'headers') {
        syncLog.debug('Ignored headers nobody asked for', {peer: peerName(ws)});
        return;
    }
    if (sync.fork === null) {
        if (headers.length === 0) {
            headersDone(ws, sync); // nothing after the blocks we share: no more work than ours
            return;
        }
        // The answer to our locator starts right after the fork point, which must be a block we hold. Our own blocks
        // up to there (already validated) are the start of the window; that the first header really links to them is
        // checked below, like every other header.
        const first = headers[0], chain = getBlockchain();
        if (first.index < 1 || first.index > chain.length) {
            syncLog.debug('Sync aborted: the answer does not start right after a block we hold', {peer: peerName(ws), first: first.index});
            penalize(ws, 20, 'sync answer not after a block we hold');
            syncs.delete(ws);
            return;
        }
        sync.fork = first.index - 1;
        sync.forkHash = chain[sync.fork].hash;
        sync.window = chain.slice(Math.max(0, sync.fork - 10), sync.fork + 1);
        sync.work = getOurChainWork() - getChainWork(chain.slice(sync.fork + 1));
        syncLog.debug('Found the last block in common with the peer', {peer: peerName(ws), fork: sync.fork});
    } else if (headers.length > 0 && headers[0].index !== sync.window[sync.window.length - 1].index + 1) {
        syncLog.debug('Ignored stale or out-of-order headers', {peer: peerName(ws)});
        return;
    }
    for (const header of headers) {
        if (isTooFarAhead(header.timestamp)) {
            refuseEarlyBlock(ws, header);
            syncs.delete(ws);
            return;
        }
        if (!isValidNextHeader(header, sync.window)) {
            syncLog.debug('Sync aborted: invalid header', {peer: peerName(ws), number: header.index});
            penalize(ws, 50, 'invalid header during sync');
            syncs.delete(ws);
            return;
        }
        sync.window.push(header);
        if (sync.window.length > 11) {
            sync.window.shift();
        }
        sync.work += blockWork(header);
    }
    if (headers.length === MAX_HEADERS) {
        askNext(ws, sync); // a full batch: there may be more
    } else {
        headersDone(ws, sync); // the peer's tip
    }
};

// All the peer's headers are checked. More work than ours: download the blocks. Otherwise stop here, and if the peer
// claimed more work than ours but its headers don't carry it, it pays 50 points: an honest peer never claims work it
// doesn't have. (If our chain grew during the sync, the claim no longer beats ours, and no one is at fault.)
const headersDone = (ws: WebSocket, sync: ChainSync): void => {
    if (sync.fork === null || sync.work <= getOurChainWork()) {
        syncs.delete(ws);
        if (sync.work < sync.claimed && sync.claimed > getOurChainWork()) {
            syncLog.debug('The peer served less work than it claimed', {peer: peerName(ws), claimed: sync.claimed.toString(),
                served: sync.work.toString()});
            penalize(ws, 50, 'served less work than it claimed');
        } else {
            syncLog.debug('The peer\'s chain has no more work than ours', {peer: peerName(ws)});
        }
        return;
    }
    const chain = getBlockchain();
    if (chain[sync.fork]?.hash !== sync.forkHash) {
        syncLog.debug('Sync stopped: our chain changed meanwhile', {peer: peerName(ws)}); // the next announcement restarts it
        syncs.delete(ws);
        return;
    }
    sync.phase = 'blocks';
    sync.target = sync.window[sync.window.length - 1].index;
    sync.next = sync.fork + 1;
    sync.blocks = sync.fork === chain.length - 1 ? null : chain.slice(0, sync.fork + 1);
    syncLog.info('Headers checked: downloading blocks', {peer: peerName(ws), fork: sync.fork, to: sync.target,
        mode: sync.blocks === null ? 'extend our chain' : 'replace our blocks after the fork'});
    askNext(ws, sync);
};

// Cheap per-block checks while downloading a fork, so a peer can't feed us endless junk: the block must
// extend the downloaded prefix and carry real proof of work at the difficulty that prefix requires.
const extendsSync = (blocks: Block[], block: Block): boolean => {
    if (!isValidBlockStructure(block) || block.index !== blocks.length) {
        return false;
    }
    return isValidNewBlock(block, blocks[blocks.length - 1]) && followsChainRules(block, blocks);
};

// Phase 2: the blocks.
const handleBlocksResponse = (ws: WebSocket, receivedBlocks: Block[]) => {
    const sync = syncs.get(ws);
    if (sync === undefined || sync.phase !== 'blocks') {
        syncLog.debug('Ignored blocks nobody asked for', {peer: peerName(ws)});
        return;
    }
    if (receivedBlocks.length === 0) {
        syncLog.debug('The peer has no more blocks for us', {peer: peerName(ws)});
        finishSync(ws, sync);
        return;
    }
    if (receivedBlocks[0] == null || receivedBlocks[0].index !== sync.next) {
        syncLog.debug('Ignored stale or out-of-order blocks', {peer: peerName(ws)});
        return;
    }
    const from = sync.next;
    for (const block of receivedBlocks) {
        if (sync.next > sync.target) {
            break; // beyond the headers we checked
        }
        if (block != null && isTooFarAhead(block.timestamp)) {
            refuseEarlyBlock(ws, block);
            syncs.delete(ws);
            return;
        }
        if (sync.blocks === null) {
            // Extending our chain: validated in full and added at once.
            if (!addBlockToChain(block)) {
                syncs.delete(ws);
                if (block.previousHash !== getLatestBlock().hash) {
                    syncLog.debug('Sync stopped: our chain changed meanwhile', {peer: peerName(ws)});
                } else {
                    syncLog.debug('Sync aborted: invalid block', {peer: peerName(ws), number: block.index});
                    penalize(ws, 50, 'invalid block during sync');
                }
                return;
            }
        } else {
            if (!extendsSync(sync.blocks, block)) {
                syncLog.debug('Sync aborted: invalid block', {peer: peerName(ws), number: block?.index});
                penalize(ws, 50, 'invalid block during sync');
                syncs.delete(ws);
                return;
            }
            sync.blocks.push(block);
        }
        sync.next++;
    }
    syncLog.info('Downloaded blocks', {peer: peerName(ws), from, to: sync.next - 1, target: sync.target});
    if (sync.next <= sync.target) {
        askNext(ws, sync);
    } else {
        finishSync(ws, sync);
    }
};

// The blocks are in (or the peer stopped sending them). Blocks that extended our chain are already ours; a fork is
// validated in full now, and replaces our blocks after the fork point if it has more work. A fork that turns out
// invalid costs the peer 50 points, and so does one whose blocks fall short of the work its headers carried.
const finishSync = (ws: WebSocket, sync: ChainSync): void => {
    syncs.delete(ws);
    if (sync.blocks === null) {
        markUseful(ws);
        syncLog.info('Synced with peer', {peer: peerName(ws), number: getLatestBlock().index, hash: short(getLatestBlock().hash)});
        broadcast(responseLatestMsg());
        return;
    }
    const outcome = replaceChain(sync.blocks); // full validation (txs, UTXOs) + the most-work rule
    if (outcome === 'switched') {
        markUseful(ws);
    } else if (outcome === 'invalid') {
        penalize(ws, 50, 'invalid chain');
    } else if (outcome === 'lighter' && getChainWork(sync.blocks) < sync.work && sync.work > getOurChainWork()) {
        syncLog.debug('The peer\'s blocks fall short of its headers', {peer: peerName(ws)});
        penalize(ws, 50, 'served blocks short of its headers');
    }
};

const isSyncing = (): boolean => syncs.size > 0;

const broadcastLatest = (): void => {
    broadcast(responseLatestMsg());
};

// /addPeer: remember the address and dial it now.
const connectToPeers = (newPeer: string): void => {
    onPrivateNetwork ||= isPrivateHost(hostOf(newPeer));
    rememberPeer(newPeer, true);
    dial(newPeer);
};

// Relay transactions just added to the pool. Gossip carries only new ones; the whole pool goes to a peer that asks
// (on connecting, and below).
const broadcastTransactions = (txs: Transaction[]): void => {
    if (txs.length > 0) {
        broadcast(binaryMessage(MessageType.RESPONSE_TRANSACTION_POOL,
            encodeTransactions(takeWithinBudget(txs, MAX_BATCH_BYTES, getTxSize))));
    }
};

// Transactions skipped over a peer's verification budget aren't offered again by gossip, which carries only new ones:
// ask that peer for its pool once the budget has refilled.
const POOL_RETRY_MS = 10 * 1000;
const poolRetries = new Set<WebSocket>();
const askPoolAgainLater = (ws: WebSocket): void => {
    if (poolRetries.has(ws)) {
        return;
    }
    poolRetries.add(ws);
    setTimeout(() => {
        poolRetries.delete(ws);
        if (ready.has(ws)) {
            write(ws, queryTransactionPoolMsg());
        }
    }, POOL_RETRY_MS).unref();
};

export {connectToPeers, broadcastLatest, broadcastTransactions, initP2PServer, getSockets, handshakenPeers, isSyncing};
