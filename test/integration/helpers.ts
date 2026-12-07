// Shared helpers for integration tests: real nodes (dist/main.js) on localhost.
import { ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { join } from 'node:path';
import { addressFromSeed, childSeed, newSeed } from '../../src/crypto.js';
import { encodeAnnouncement, encodeBlock, encodeBlocks, encodeHeaders, encodeTransaction, encodeTransactions } from '../../src/encoding.js';
import { getTransactionId, signTxIn, Transaction, TxIn, TxOut, UnspentTxOut } from '../../src/transaction.js';

export interface TestNode {
    name: string; http: number; p2p: number; seed: string; address: string; seedFile: string; dataDir: string;
    proc?: ChildProcess; log: string;
    env?: Record<string, string>; // extra environment, e.g. { MINE: '1' }; LOG_LEVEL is debug unless set here
    args?: string[];              // command-line arguments, e.g. ['--log-level=warn']
}

// The test owns each node's seed, so it can sign transactions as that node.
export const makeNode = (name: string, http: number, p2p: number, dir: string): TestNode => {
    const seed = newSeed(), seedFile = join(dir, `${name}.seed`);
    writeFileSync(seedFile, seed);
    return { name, http, p2p, seed, address: addressFromSeed(seed), seedFile, dataDir: join(dir, `${name}-data`), log: '' };
};

// A node's hot address number `index`: every block it mines, and all its change, goes to a fresh one.
export const addressAt = (n: TestNode, index: number): string => addressFromSeed(childSeed(n.seed, index));

// The child seed that owns one of `seed`'s hot addresses, for signing as the node would (searches the first 1,000).
const owners = new Map<string, string>(), searched = new Map<string, number>();
export const ownerOf = (seed: string, address: string): string => {
    let index = searched.get(seed) ?? 0;
    while (!owners.has(address) && index < 1000) {
        const child = childSeed(seed, index++);
        owners.set(addressFromSeed(child), child);
    }
    searched.set(seed, index);
    if (!owners.has(address)) { throw Error(`${address} is not one of this seed's first 1,000 addresses`); }
    return owners.get(address)!;
};

// One input (owned by `seed`, at any of its addresses), the given outputs, hybrid-signed.
export const txFrom = (seed: string, utxo: UnspentTxOut, outs: TxOut[]): Transaction => {
    const txIn = new TxIn();
    txIn.txOutId = utxo.txOutId;
    txIn.txOutIndex = utxo.txOutIndex;
    const tx = new Transaction();
    tx.txIns = [txIn];
    tx.txOuts = outs;
    tx.id = getTransactionId(tx);
    txIn.witness = signTxIn(tx, 0, ownerOf(seed, utxo.address), [utxo]);
    return tx;
};

// Size in the binary encoding, what the node's limits count: of a block, a transaction, or the sum over a list of them.
export const bytes = (x: any): number =>
    Array.isArray(x) ? x.reduce((n, item) => n + bytes(item), 0) : ('data' in x ? encodeBlock(x) : encodeTransaction(x)).length;

// Blocks and transactions travel between peers as binary frames: the message type, then the encoded list.
export const RESPONSE_BLOCKCHAIN = 2, RESPONSE_TRANSACTION_POOL = 4, QUERY_BLOCKS = 5, RESPONSE_BLOCKS = 6;
export const QUERY_HEADERS = 10, RESPONSE_HEADERS = 11;
export const sendBlocks = (ws: WebSocket, type: number, blocks: unknown[]): void =>
    ws.send(Buffer.concat([Buffer.of(type), encodeBlocks(blocks)]));
// The 88-byte headers of these blocks, as a RESPONSE_HEADERS.
export const sendHeaders = (ws: WebSocket, blocks: unknown[]): void =>
    ws.send(Buffer.concat([Buffer.of(RESPONSE_HEADERS), encodeHeaders(blocks)]));

// Answer a node's QUERY_HEADERS and QUERY_BLOCKS from `chain()`, the way a node would: from the block after the first
// locator entry it holds, or from "from". Returns the queries, as {type, ...query}, in the order they came.
export const serveChain = (ws: WebSocket, chain: () => { hash: string }[]): { type: number, [key: string]: any }[] => {
    const queries: { type: number, [key: string]: any }[] = [];
    ws.on('message', (raw: Buffer, isBinary) => {
        if (isBinary) { return; }
        const m = JSON.parse(raw.toString());
        if (m.type !== QUERY_HEADERS && m.type !== QUERY_BLOCKS) { return; }
        const q = JSON.parse(m.data), blocks = chain();
        queries.push({ type: m.type, ...q });
        const hit = q.locator?.find((e: any) => blocks[e.index]?.hash === e.hash);
        const from = q.locator ? (hit ? hit.index + 1 : blocks.length) : q.from;
        if (m.type === QUERY_HEADERS) { sendHeaders(ws, blocks.slice(from, from + 2000)); }
        else { sendBlocks(ws, RESPONSE_BLOCKS, blocks.slice(from)); }
    });
    return queries;
};
// Announce `block` as our tip, claiming a chain with `work` in total (by default far more than any test chain has).
export const announce = (ws: WebSocket, block: unknown, work: bigint = 1n << 200n): void =>
    ws.send(Buffer.concat([Buffer.of(RESPONSE_BLOCKCHAIN), encodeAnnouncement(work, [block])]));
export const sendTransactions = (ws: WebSocket, txs: unknown[]): void =>
    ws.send(Buffer.concat([Buffer.of(RESPONSE_TRANSACTION_POOL), encodeTransactions(txs)]));

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// node:http with a fresh connection per request. Pooled keep-alive sockets (fetch's default) raced the server's
// 5 s idle timeout: after a few seconds of busy test code, the next request reused a socket the server had just
// closed and failed (ECONNRESET, "fetch failed").
const httpRequest = (n: TestNode, method: string, path: string, payload?: string): Promise<{ status: number, text: string }> =>
    new Promise((resolve, reject) => {
        const headers = payload === undefined ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
        const req = request({ host: 'localhost', port: n.http, path, method, agent: false, headers }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode!, text }));
        });
        req.on('error', (e) => reject(Error(`${method} ${path} to ${n.name} failed: ${e}`)));
        req.end(payload);
    });

export const get = async (n: TestNode, path: string) => JSON.parse((await httpRequest(n, 'GET', path)).text);

export const getRaw = async (n: TestNode, path: string) => {
    const { status, text } = await httpRequest(n, 'GET', path);
    return { status, body: text };
};

// A string body is sent as is (to test malformed JSON); anything else as JSON.
export const post = async (n: TestNode, path: string, body: unknown = {}): Promise<{ status: number, body: any }> => {
    const { status, text } = await httpRequest(n, 'POST', path, typeof body === 'string' ? body : JSON.stringify(body));
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* plain-text error message */ }
    return { status, body: parsed };
};

export const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 10000, pollMs = 150) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try { if (await cond()) { return; } } catch { /* node not up yet */ }
        await sleep(pollMs);
    }
    throw Error('timeout waiting for ' + what);
};

export const alive = async (n: TestNode) => Array.isArray(await get(n, '/blocks'));

export const startNode = async (n: TestNode) => {
    await stopNode(n); // never two processes for one node
    n.proc = spawn(process.execPath, ['dist/main.js', ...(n.args ?? [])], {
        env: {
            ...process.env, HTTP_PORT: String(n.http), P2P_PORT: String(n.p2p), SEED_FILE: n.seedFile, DATA_DIR: n.dataDir,
            LOG_LEVEL: 'debug', // tests check why things were rejected
            ...n.env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    n.proc.stdout.on('data', (d) => { n.log += d; });
    n.proc.stderr.on('data', (d) => { n.log += d; });
    await waitFor(`${n.name} up`, () => alive(n));
};

// Stop a node and wait until its process has exited (its files are closed).
// A failing test must not hang its cleanup (CI would wait for the job timeout): force-kill after 5 s.
export const stopNode = async (n: TestNode) => {
    const p = n.proc;
    if (!p || p.exitCode !== null || p.signalCode !== null) { return; }
    const exited = new Promise((resolve) => p.once('exit', resolve));
    p.kill();
    await Promise.race([exited, sleep(5000)]);
    if (p.exitCode === null && p.signalCode === null) {
        p.kill('SIGKILL');
        await Promise.race([exited, sleep(2000)]);
    }
};

// A raw P2P peer the test controls (often playing an attacker). It sends a valid HELLO first, as every peer must;
// pass hello fields to override them, or hello: null to send none.
// `messages` records every message received, from the very first: the node's HELLO can arrive in the same read as the
// WebSocket upgrade, before a listener attached after rawPeer() returns would exist. A binary frame is recorded with its
// type and data null.
export type RawPeer = WebSocket & { messages: { type: number, data: string | null }[] };

export const rawPeer = async (n: TestNode, hello: Record<string, unknown> | null = {}, host = 'localhost'): Promise<RawPeer> => {
    const genesis = (await get(n, '/blocks'))[0].hash;
    const ws = new WebSocket(`ws://${host}:${n.p2p}`) as RawPeer;
    ws.messages = [];
    ws.on('message', (raw: Buffer, isBinary) => {
        if (isBinary) { ws.messages.push({ type: raw[0], data: null }); return; }
        try { ws.messages.push(JSON.parse(raw.toString())); } catch { /* not JSON */ }
    });
    ws.on('error', () => { /* expected when the node closes us */ });
    await new Promise((resolve) => ws.once('open', resolve));
    if (hello !== null) {
        const data = { protocol: 6, genesis, nodeId: randomBytes(16).toString('hex'), ...hello };
        ws.send(JSON.stringify({ type: 7, data: JSON.stringify(data) }));
    }
    return ws;
};
