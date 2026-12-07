// Integration: the HELLO handshake. Peers on another network or protocol, silent peers and connections to ourselves
// are disconnected; nothing but HELLO is processed before it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Block, calculateHash, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import { get, makeNode, post, QUERY_HEADERS, RawPeer, rawPeer, announce, sendHeaders, startNode, stopNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-hello-'));
const A = makeNode('A', 3131, 6131, dir);

before(() => startNode(A));
after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

const closed = (ws: WebSocket) => new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) { resolve(); } else { ws.once('close', () => resolve()); }
});
const types = (ws: RawPeer) => ws.messages.map((m) => m.type);

test('a valid HELLO is answered with HELLO, then the usual queries', async () => {
    const ws = await rawPeer(A, null);
    await waitFor('A says HELLO first', async () => types(ws).length > 0);
    assert.equal(types(ws)[0], 7);
    const hello = await new Promise<any>((resolve) => {
        const peer = new WebSocket(`ws://localhost:${A.p2p}`);
        peer.on('message', (raw, isBinary) => {
            const m = isBinary ? {} : JSON.parse(raw.toString());
            if (m.type === 7) { resolve(JSON.parse(m.data)); peer.close(); }
        });
    });
    assert.equal(hello.protocol, 5);
    assert.equal(hello.genesis, (await get(A, '/blocks'))[0].hash);
    assert.match(hello.nodeId, /^[0-9a-f]{32}$/);
    ws.close();

    const ok = await rawPeer(A);
    await waitFor('QUERY_LATEST and QUERY_TRANSACTION_POOL after the handshake', async () => types(ok).includes(0) && types(ok).includes(3));
    ok.close();
});

test('another genesis or protocol version, or a malformed HELLO, is disconnected', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
        [{ genesis: 'ab'.repeat(32) }, /different genesis block/],
        [{ protocol: 2 }, /protocol version 2, we speak 5/],
        [{ nodeId: 'not hex' }, /malformed node id/],
        [{ url: 'http://example.com' }, /malformed url/],
    ];
    for (const [hello, why] of cases) {
        const ws = await rawPeer(A, hello);
        await closed(ws);
        // The node logs, then closes; its stdout reaches us through a pipe, possibly after the close.
        await waitFor(`log line ${why}`, async () => why.test(A.log));
    }
    await waitFor('no peers left', async () => (await get(A, '/peers')).length === 0);
});

test('messages before HELLO are ignored, and a silent peer is dropped after 5 s', async () => {
    const ws = await rawPeer(A, null);
    // An announcement of a heavier chain would normally start a sync (QUERY_HEADERS).
    announce(ws, { index: 99, previousHash: 'cd'.repeat(32), timestamp: 1, data: [], difficulty: 0, nonce: 0 });
    await waitFor('ignored', async () => /Ignored message before handshake .*type=RESPONSE_BLOCKCHAIN/.test(A.log));
    const t0 = Date.now();
    await closed(ws);
    assert.ok(Date.now() - t0 < 7000);
    await waitFor('timeout logged', async () => /Disconnected silent peer: no handshake in time .*after=5000ms/.test(A.log));
    assert.ok(!types(ws).includes(QUERY_HEADERS), 'no sync was started for an unidentified peer');
});

test('a node that dials itself notices and hangs up', async () => {
    assert.equal((await post(A, '/addPeer', { peer: `ws://localhost:${A.p2p}` })).status, 200);
    await waitFor('self-connection detected', async () => /connected to ourselves/.test(A.log));
    await waitFor('both ends closed', async () => (await get(A, '/peers')).length === 0);
});

test('a peer whose clock is an hour ahead: warned at the handshake, and its early blocks cost it nothing', async () => {
    const now = Math.round(Date.now() / 1000);
    const ws = await rawPeer(A, { time: now + 3600 });
    await waitFor('clock warning', async () => /Clock differs from a peer's.*peerAhead=3[56]\d\ds/.test(A.log));

    // Its mined block on A's tip, dated by its clock: an hour ahead of A's. Real proof of work, so only the time is wrong.
    const chain: Block[] = await get(A, '/blocks');
    const prev = chain.at(-1)!, index = prev.index + 1, difficulty = getDifficulty(chain), ts = now + 3600;
    const data = [getCoinbaseTransaction(addressFromSeed(newSeed()), index)];
    let nonce = 0;
    while (!hexToBinary(calculateHash(index, prev.hash, ts, data, difficulty, nonce)).startsWith('0'.repeat(difficulty))) { nonce++; }
    const early = new Block(index, calculateHash(index, prev.hash, ts, data, difficulty, nonce), prev.hash, ts, data, difficulty, nonce);
    announce(ws, early);
    await waitFor('refusal logged', async () => /Refused a block too far ahead of this machine's clock.*ahead=3[56]\d\ds/.test(A.log));

    // The same block met during a sync, as a header: refused the same way, again without points.
    announce(ws, { ...early, index: 1000, previousHash: 'cd'.repeat(32) });
    await waitFor('A asks for headers', async () => types(ws).includes(QUERY_HEADERS));
    sendHeaders(ws, [early]);
    await waitFor('refused again', async () => (A.log.match(/Refused a block too far ahead/g) || []).length === 2);
    assert.doesNotMatch(A.log, /Peer misbehaved/);
    assert.equal(ws.readyState, WebSocket.OPEN, 'still connected');
    assert.equal((await get(A, '/blocks')).length, chain.length);
    ws.close();
});

