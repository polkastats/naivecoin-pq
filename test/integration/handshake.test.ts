// Integration: the HELLO handshake. Peers on another network or protocol, silent peers and connections to ourselves
// are disconnected; nothing but HELLO is processed before it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { get, makeNode, post, rawPeer, startNode, stopNode, waitFor } from './helpers.js';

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
const received = (ws: WebSocket) => {
    const types: number[] = [];
    ws.on('message', (raw) => types.push(JSON.parse(raw.toString()).type));
    return types;
};

test('a valid HELLO is answered with HELLO, then the usual queries', async () => {
    const ws = await rawPeer(A, null);
    const types = received(ws);
    await waitFor('A says HELLO first', async () => types.length > 0);
    assert.equal(types[0], 7);
    const hello = await new Promise<any>((resolve) => {
        const peer = new WebSocket(`ws://localhost:${A.p2p}`);
        peer.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (m.type === 7) { resolve(JSON.parse(m.data)); peer.close(); }
        });
    });
    assert.equal(hello.protocol, 1);
    assert.equal(hello.genesis, (await get(A, '/blocks'))[0].hash);
    assert.match(hello.nodeId, /^[0-9a-f]{32}$/);
    ws.close();

    const ok = await rawPeer(A);
    const after = received(ok);
    await waitFor('QUERY_LATEST and QUERY_TRANSACTION_POOL after the handshake', async () => after.includes(0) && after.includes(3));
    ok.close();
});

test('another genesis or protocol version, or a malformed HELLO, is disconnected', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
        [{ genesis: 'ab'.repeat(32) }, /different genesis block/],
        [{ protocol: 2 }, /protocol version 2, we speak 1/],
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
    const types = received(ws);
    // An announcement of a taller chain would normally start a sync (QUERY_BLOCKS, type 5).
    ws.send(JSON.stringify({ type: 2, data: JSON.stringify([{ index: 99, hash: 'ab'.repeat(32), previousHash: 'cd'.repeat(32), timestamp: 1, data: [], difficulty: 0, nonce: 0 }]) }));
    await waitFor('ignored', async () => /message type 2 before HELLO ignored/.test(A.log));
    const t0 = Date.now();
    await closed(ws);
    assert.ok(Date.now() - t0 < 7000);
    await waitFor('timeout logged', async () => /no HELLO within 5000 ms/.test(A.log));
    assert.ok(!types.includes(5), 'no sync was started for an unidentified peer');
});

test('a node that dials itself notices and hangs up', async () => {
    assert.equal((await post(A, '/addPeer', { peer: `ws://localhost:${A.p2p}` })).status, 200);
    await waitFor('self-connection detected', async () => /connected to ourselves/.test(A.log));
    await waitFor('both ends closed', async () => (await get(A, '/peers')).length === 0);
});
