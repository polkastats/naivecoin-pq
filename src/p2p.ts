import {randomBytes} from 'node:crypto';
import WebSocket, {WebSocketServer} from 'ws';
import {
    addBlockToChain, Block, followsChainRules, getBlockchain, getChainWork, getLatestBlock, getOurChainWork,
    handleReceivedTransaction,
    isKnownInvalidBlock, isValidBlockStructure, isValidNewBlock, replaceChain
} from './blockchain.js';
import {
    Announcement, decodeAnnouncement, decodeBlocks, decodeTransactions, encodeAnnouncement, encodeBlock, encodeBlocks,
    encodeTransactions
} from './encoding.js';
import {logger, short} from './log.js';
import {getTxSize, Transaction} from './transaction.js';
import {loadPeers, savePeers} from './storage.js';
import {getTransactionPool} from './transactionPool.js';
import {isLoopback, normalizeIp, sendWithin, takeWithinBudget, tokenBucket} from './util.js';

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

// Messages that carry blocks or transactions (2, 4, 6) are binary WebSocket frames: the type byte, then the list in
// its binary encoding (encoding.ts). The others are small and stay JSON text frames: {"type": n, "data": "<json>"}.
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
}

// The handshake. Both sides send HELLO first and process nothing else until the other's arrives: peers on another
// protocol version or another chain (genesis) are disconnected instead of misunderstanding each other quietly.
// 2: blocks and transactions in their binary encoding; 3: proportional difficulty retarget; 4: announcements carry the
// chain's total work, and the chain with the most work wins.
const PROTOCOL_VERSION = 4;
const HELLO_TIMEOUT_MS = 5000;
const nodeId: string = randomBytes(16).toString('hex'); // random per run: spots a connection to ourselves
const publicUrl: string | undefined = process.env.P2P_URL; // where other nodes can dial us, if anywhere

interface Hello {
    protocol: number;
    genesis: string;
    nodeId: string;
    url?: string;     // the sender's dialable P2P address (for peer discovery)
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

const rememberPeer = (url: string): void => {
    if (!isValidPeerUrl(url) || url === publicUrl || selfUrls.has(url) || knownPeers.has(url)
            || knownPeers.size >= MAX_KNOWN_PEERS) {
        return;
    }
    knownPeers.add(url);
    savePeers([...knownPeers]);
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

// A download of a peer's chain in progress. blocks = our own chain up to the fork point, then the peer's blocks
// received so far, each one checked against the previous (links, hash, PoW, difficulty); full tx validation
// runs in replaceChain at the end. null until the first batch tells us where the fork point is.
interface ChainSync {
    claimed: bigint;  // the total work the peer announced: we download until we have it
    work: bigint;     // the total work of `blocks`
    blocks: Block[] | null;
}

// One of our blocks, so a peer can find the last block we have in common (the fork point).
interface LocatorEntry {
    index: number;
    hash: string;
}
const MAX_LOCATOR_ENTRIES = 128;
const syncs = new Map<WebSocket, ChainSync>();

// Misbehaving peers. Every connection gets a message rate limit and a budget of transactions it may make us verify,
// and collects points for invalid data. At MISBEHAVIOUR_LIMIT points it is disconnected and its IP banned for
// BAN_SECONDS. Transactions earn no points: an honest peer relaying its pool right after a block sends transactions
// that are double spends for us; the budget bounds the signature checks instead. Loopback peers (this machine) are
// only disconnected, never banned or capped per IP.
const MISBEHAVIOUR_LIMIT = 100;
const banMs: number = (parseInt(process.env.BAN_SECONDS) || 3600) * 1000;
const MAX_INBOUND_PER_IP = 4;
const banned = new Map<string, number>(); // IP -> banned until (ms)

interface PeerLimits {
    ip: string;
    messages: () => boolean;  // 100 at once, 20 per second
    inputs: (count: number) => boolean;  // transaction inputs whose signatures we check: 500 at once, 50 per second
    score: number;
}
const limits = new Map<WebSocket, PeerLimits>();

const remoteIp = (ws: WebSocket): string => normalizeIp((ws as any)._socket?.remoteAddress ?? '');

const isBanned = (ip: string): boolean => {
    const until = banned.get(ip);
    if (until !== undefined && Date.now() >= until) {
        banned.delete(ip);
    }
    return banned.has(ip);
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
        banned.set(peer.ip, Date.now() + banMs);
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
        const ip = normalizeIp(req.socket.remoteAddress ?? '');
        if (isBanned(ip)) {
            log.debug('Refused connection from banned peer', {peer: ip});
            ws.close();
            return;
        }
        if (!isLoopback(ip) && [...inbound].filter((s) => remoteIp(s) === ip).length >= MAX_INBOUND_PER_IP) {
            log.debug('Refused connection: too many from one address', {peer: ip, max: MAX_INBOUND_PER_IP});
            ws.close();
            return;
        }
        if (inbound.size >= MAX_INBOUND) {
            log.warn('Refused connection: inbound limit reached', {peer: ip, max: MAX_INBOUND});
            ws.close();
            return;
        }
        inbound.add(ws);
        ws.on('close', () => inbound.delete(ws));
        initConnection(ws);
    });
    log.info('P2P listening', {port: p2pPort, node: nodeId.slice(0, 8), protocol: PROTOCOL_VERSION,
        genesis: short(getBlockchain()[0].hash), url: publicUrl});
    loadPeers().forEach(rememberPeer);
    dialMore();
};

const getSockets = () => sockets;

// A connection for log lines: its dialable address if we know one, else ip:port.
const peerName = (ws: WebSocket): string =>
    peerUrls.get(ws) ?? `${remoteIp(ws)}:${(ws as any)._socket?.remotePort ?? '?'}`;

const handshakenPeers = (): number => ready.size;

const initConnection = (ws: WebSocket) => {
    limits.set(ws, {ip: remoteIp(ws), messages: tokenBucket(100, 20), inputs: tokenBucket(500, 50), score: 0});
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
        ...(publicUrl ? {url: publicUrl} : {})})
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
    return null;
};

const handleHello = (ws: WebSocket, hello: Hello) => {
    if (ready.has(ws)) {
        return; // only the first HELLO counts
    }
    const problem = helloProblem(hello);
    if (problem !== null) {
        // Another version or another network is worth an operator's attention; the rest is noise.
        const level = problem.startsWith('protocol version') || problem.startsWith('different genesis') ? 'warn' : 'debug';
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
        rememberPeer(hello.url);
    }
    log.info('Peer connected', {peer: peerName(ws), node: hello.nodeId.slice(0, 8), inbound: inbound.has(ws),
        peers: ready.size});
    write(ws, queryChainLengthMsg());
    write(ws, queryTransactionPoolMsg());
    write(ws, {'type': MessageType.QUERY_PEERS, 'data': null});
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
            : type === MessageType.RESPONSE_BLOCKCHAIN ? decodeAnnouncement(payload) : decodeBlocks(payload);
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
                    urls.filter(isValidPeerUrl).forEach(rememberPeer);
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

const queryLocatorMsg = (): Message => ({
    'type': MessageType.QUERY_BLOCKS,
    'data': JSON.stringify({locator: blockLocator(getBlockchain())})
});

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
            log.info('Peer disconnected', {peer: peerName(myWs), peers: ready.size});
        } else if (sockets.includes(myWs)) {
            log.debug('Connection closed before the handshake', {peer: peerName(myWs)});
        }
        syncs.delete(myWs);
        limits.delete(myWs);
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
        logger('chain').info('Imported new block', {number: latestBlockReceived.index, hash: short(latestBlockReceived.hash),
            txs: latestBlockReceived.data.length, peer: peerName(ws)});
        broadcast(responseLatestMsg());
    } else {
        logger('chain').debug('Rejected new block from peer', {number: latestBlockReceived.index,
            hash: short(latestBlockReceived.hash), peer: peerName(ws)});
        // Real proof of work but invalid transactions: no honest node relays that (each validates first).
        if (isKnownInvalidBlock(latestBlockReceived.hash)) {
            penalize(ws, 50, 'invalid block');
        }
    }
};

// Start (or resume) downloading the peer's chain. The first request carries a locator, so the peer answers from
// just after our last block in common; later requests continue from the first block we don't have yet.
// Resuming re-asks for the same batch, so a lost or stalled response heals on the next announcement.
const requestChain = (ws: WebSocket, claimedWork: bigint) => {
    let sync = syncs.get(ws);
    if (sync === undefined) {
        sync = {claimed: claimedWork, work: 0n, blocks: null};
        syncs.set(ws, sync);
        syncLog.info('Syncing chain from peer', {peer: peerName(ws), ours: getLatestBlock().index,
            work: getOurChainWork().toString(), claimed: claimedWork.toString()});
    } else if (claimedWork > sync.claimed) {
        sync.claimed = claimedWork;
    }
    write(ws, sync.blocks === null ? queryLocatorMsg() : queryBlocksMsg(sync.blocks.length));
};

// Cheap per-block checks while downloading, so a peer can't feed us endless junk: the block must
// extend the downloaded prefix and carry real proof of work at the difficulty that prefix requires.
const extendsSync = (sync: ChainSync, block: Block): boolean => {
    if (!isValidBlockStructure(block) || block.index !== sync.blocks.length) {
        return false;
    }
    return isValidNewBlock(block, sync.blocks[sync.blocks.length - 1]) && followsChainRules(block, sync.blocks);
};

const handleBlocksResponse = (ws: WebSocket, receivedBlocks: Block[]) => {
    const sync = syncs.get(ws);
    if (sync === undefined) {
        syncLog.debug('Ignored blocks nobody asked for', {peer: peerName(ws)});
        return;
    }
    if (receivedBlocks.length === 0) {
        syncLog.debug('The peer has no more blocks for us', {peer: peerName(ws)});
        finishSync(ws, sync);
        return;
    }
    if (sync.blocks === null) {
        // The answer to our locator starts right after the fork point, which must be a block we hold. Our own
        // chain up to there (already fully validated) becomes the prefix; only the blocks after it are downloaded.
        // That the first block really links to the prefix is checked below, like every other block (extendsSync).
        const first = receivedBlocks[0], chain = getBlockchain();
        if (first == null || !Number.isSafeInteger(first.index) || first.index < 1 || first.index > chain.length) {
            syncLog.debug('Sync aborted: the answer does not start right after a block we hold', {peer: peerName(ws), first: first?.index});
            penalize(ws, 20, 'sync answer not after a block we hold');
            syncs.delete(ws);
            return;
        }
        sync.blocks = chain.slice(0, first.index);
        sync.work = getChainWork(sync.blocks);
        syncLog.debug('Found the last block in common with the peer', {peer: peerName(ws), fork: first.index - 1});
    }
    if (receivedBlocks[0] == null || receivedBlocks[0].index !== sync.blocks.length) {
        syncLog.debug('Ignored stale or out-of-order blocks', {peer: peerName(ws)});
        return;
    }
    for (const block of receivedBlocks) {
        if (!extendsSync(sync, block)) {
            syncLog.debug('Sync aborted: invalid block', {peer: peerName(ws), number: block?.index});
            penalize(ws, 50, 'invalid block during sync');
            syncs.delete(ws);
            return;
        }
        sync.blocks.push(block);
    }
    sync.work += getChainWork(receivedBlocks);
    syncLog.info('Downloaded blocks', {peer: peerName(ws), from: receivedBlocks[0].index, to: sync.blocks.length - 1});
    if (sync.work < sync.claimed) {
        write(ws, queryBlocksMsg(sync.blocks.length));
    } else {
        finishSync(ws, sync);
    }
};

// The download is over: the peer's chain reached the work it claimed, or it has no more blocks. Switch if that chain
// has more work than ours (replaceChain validates it in full). A chain that turns out invalid, or that falls short of
// the work its peer claimed while that claim beat ours, costs the peer 50 points: an honest peer never claims work it
// doesn't have. (Our chain may have grown during the download: then the peer's is lighter, and that is no one's fault.)
const finishSync = (ws: WebSocket, sync: ChainSync): void => {
    syncs.delete(ws);
    const outcome = sync.blocks === null ? 'lighter' : replaceChain(sync.blocks); // full validation (txs, UTXOs)
    if (outcome === 'invalid') {
        penalize(ws, 50, 'invalid chain');
    } else if (outcome === 'lighter' && sync.work < sync.claimed && sync.claimed > getOurChainWork()) {
        syncLog.debug('The peer served less work than it claimed', {peer: peerName(ws), claimed: sync.claimed.toString(),
            served: sync.work.toString()});
        penalize(ws, 50, 'served less work than it claimed');
    }
};

const isSyncing = (): boolean => syncs.size > 0;

const broadcastLatest = (): void => {
    broadcast(responseLatestMsg());
};

// /addPeer: remember the address and dial it now.
const connectToPeers = (newPeer: string): void => {
    rememberPeer(newPeer);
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
