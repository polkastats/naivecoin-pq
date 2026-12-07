// Integration: misbehaving peers and greedy HTTP clients. Bans are per IP and never apply to loopback, so the ban tests
// connect through this machine's LAN address (skipped if it has none).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Block, calculateHash, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import {
    get, makeNode, RawPeer, rawPeer, RESPONSE_BLOCKCHAIN, RESPONSE_BLOCKS, sendBlocks, sleep, startNode, stopNode, waitFor,
} from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-misbehaviour-'));
const A = makeNode('A', 3171, 6171, dir);
A.env = { BAN_SECONDS: '3', PUBLIC_HTTP_PORT: '3172' };
const lan = Object.values(networkInterfaces()).flat().find((i) => i!.family === 'IPv4' && !i!.internal)?.address;

before(() => startNode(A));
after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

const closed = (ws: WebSocket) => waitFor('connection closed', async () => ws.readyState === WebSocket.CLOSED);
// A connection the node accepts sends HELLO (type 7) first; a refused one is closed without it.
const greeted = async (ws: RawPeer): Promise<boolean> => {
    await waitFor('greeted or refused', async () => ws.messages.some((m) => m.type === 7) || ws.readyState === WebSocket.CLOSED);
    return ws.messages.some((m) => m.type === 7);
};
const handshakes = async (host: string) => {
    const ws = await rawPeer(A, {}, host);
    const ok = await greeted(ws);
    ws.close();
    return ok;
};

test('junk from a loopback peer: disconnected at 100 points, but never banned', async () => {
    const ws = await rawPeer(A);
    for (let i = 0; i < 10; i++) { ws.send('not json'); }
    await closed(ws);
    await waitFor('disconnect logged', async () => /Disconnected misbehaving peer \(loopback peers are never banned\)/.test(A.log));
    assert.equal(await handshakes('localhost'), true, 'the same address may connect again');
});

test('a flooding peer is banned for BAN_SECONDS; loopback peers are unaffected', async (t) => {
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    const ws = await rawPeer(A, {}, lan);
    for (let i = 0; i < 400; i++) { ws.send(JSON.stringify({ type: 0, data: null })); } // 100 at once, 20/s allowed
    await closed(ws);
    await waitFor('ban logged', async () => new RegExp(`Banned misbehaving peer +peer=${lan.replace(/\./g, '\\.')} .*for=3s`).test(A.log));

    assert.equal(await handshakes(lan), false, 'refused while banned');
    await waitFor('refusal logged', async () => /Refused connection from banned peer/.test(A.log));
    assert.equal(await handshakes('localhost'), true, 'loopback peers still welcome');
    await sleep(3200);
    assert.equal(await handshakes(lan), true, 'welcome again after the ban');
});

test('a peer serving invalid blocks during sync is banned', async (t) => {
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    const tip = (await get(A, '/blocks')).at(-1);
    const ws = await rawPeer(A, {}, lan);
    let queries = 0;
    ws.on('message', (raw, isBinary) => { if (!isBinary && JSON.parse(raw.toString()).type === 5) { queries++; } });
    const now = Math.round(Date.now() / 1000);
    const fake = { index: 1000, previousHash: 'cd'.repeat(32), timestamp: now, data: [], difficulty: 0, nonce: 0 };
    // (A hash in the message couldn't lie: blocks travel without one, the receiver computes it.)
    const forged = { ...fake, index: tip.index + 1, previousHash: tip.hash, timestamp: now + 3600 }; // an hour ahead
    for (let round = 1; round <= 2; round++) {
        sendBlocks(ws, RESPONSE_BLOCKCHAIN, [fake]); // "I'm at block 1000"
        await waitFor(`query ${round}`, async () => queries === round);
        sendBlocks(ws, RESPONSE_BLOCKS, [forged]);
    }
    await closed(ws); // 50 + 50 points
    await waitFor('ban logged', async () => /Peer misbehaved .*reason="invalid block during sync" points=50 score=100/.test(A.log));
    assert.equal(await handshakes(lan), false);
    await sleep(3200);
});

test('a block with real proof of work but invalid transactions costs its sender 50 points, and a replay costs us nothing', async (t) => {
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    const chain: Block[] = await get(A, '/blocks');
    const prev = chain.at(-1)!, index = prev.index + 1, difficulty = getDifficulty(chain);
    const ts = Math.max(Math.round(Date.now() / 1000), prev.timestamp);
    const data = [getCoinbaseTransaction(addressFromSeed(newSeed()), index, 1)]; // claims a fee no transaction paid
    let nonce = 0;
    while (!hexToBinary(calculateHash(index, prev.hash, ts, data, difficulty, nonce)).startsWith('0'.repeat(difficulty))) { nonce++; }
    const block = new Block(index, calculateHash(index, prev.hash, ts, data, difficulty, nonce), prev.hash, ts, data, difficulty, nonce);

    const ws = await rawPeer(A, {}, lan);
    await greeted(ws);
    sendBlocks(ws, RESPONSE_BLOCKCHAIN, [block]);
    await waitFor('penalty logged', async () => /Peer misbehaved .*reason="invalid block" points=50 score=50/.test(A.log));
    sendBlocks(ws, RESPONSE_BLOCKCHAIN, [block]); // the same block again: a lookup, then the ban
    await closed(ws);
    assert.match(A.log, /Rejected block: already known to be invalid/);
    assert.equal((await get(A, '/blocks')).length, chain.length);
    await sleep(3200); // the ban expires before the next test
});

test('at most 4 inbound connections per IP', async (t) => {
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    const peers = [];
    for (let i = 0; i < 4; i++) { peers.push(await rawPeer(A, {}, lan)); }
    assert.equal(await handshakes(lan), false, 'the fifth is refused');
    await waitFor('refusal logged', async () => new RegExp(`Refused connection: too many from one address +peer=${lan.replace(/\./g, '\\.')}`).test(A.log));
    peers.forEach((p) => p.close());
});

test('the public API limits each client; loopback clients are exempt', async (t) => {
    if (!lan) { t.skip('no non-loopback IPv4 interface'); return; }
    // The wallet's and explorer's files are free: one wallet page is over 20 module files.
    for (const path of ['/wallet/', '/wallet/app.js', '/wallet/crypto.js', '/wallet/encoding.js', '/vendor/@noble/post-quantum/ml-dsa.js', '/explorer/', '/explorer/app.js']) {
        for (let i = 0; i < 20; i++) {
            assert.equal((await fetch(`http://${lan}:3172${path}`)).status, 200, `static ${path} never rate-limited`);
        }
    }
    const statuses = async (host: string) => {
        const codes: number[] = [];
        for (let i = 0; i < 80; i++) { codes.push((await fetch(`http://${host}:3172/transactionPool`)).status); }
        return codes;
    };
    const fromLan = await statuses(lan);
    assert.ok(fromLan.includes(429), 'a burst over 60 requests is cut off');
    assert.ok(fromLan.slice(0, 60).every((c) => c === 200), 'the first 60 are served');
    assert.ok((await statuses('localhost')).every((c) => c === 200));
});
