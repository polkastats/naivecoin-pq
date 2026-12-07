// Integration: 3 real nodes (dist/main.js) on localhost. Run with `npm run test:integration`.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import _ from 'lodash';
import { signHybrid } from '../../src/crypto.js';
import { decodeTransactions } from '../../src/encoding.js';
import { getTransactionId, signTxIn, Transaction, UnspentTxOut } from '../../src/transaction.js';
import { createTransaction } from '../../src/wallet.js';
import {
    addressAt, alive, get, getRaw, makeNode, ownerOf, post, rawPeer, RESPONSE_BLOCKCHAIN, RESPONSE_BLOCKS, RESPONSE_TRANSACTION_POOL, sendBlocks, sendTransactions, sleep,
    startNode, TestNode, waitFor,
} from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-'));
const nodes: TestNode[] = ['A', 'B', 'C'].map((name, i) => makeNode(name, 3201 + i, 6201 + i, dir));
const [A, B, C] = nodes;

const balanceOf = async (n: TestNode, address: string) =>
    ((await get(n, `/address/${address}`)).unspentTxOuts as UnspentTxOut[]).reduce((s, u) => s + u.amount, 0);
const height = async (n: TestNode) => (await get(n, '/blocks')).length;


before(async () => {
    await Promise.all(nodes.map(startNode));
    // Topology: A <- B <- C
    await post(B, '/addPeer', { peer: `ws://localhost:${A.p2p}` });
    await post(C, '/addPeer', { peer: `ws://localhost:${B.p2p}` });
    await waitFor('peers connected', async () => (await get(B, '/peers')).length === 2);
});

after(() => {
    for (const n of nodes) { n.proc?.kill(); }
    rmSync(dir, { recursive: true, force: true });
});

test('the HTTP API is reachable on loopback only; P2P on every interface', async (t) => {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal);
    if (!lan) { t.skip('no non-loopback IPv4 interface on this machine'); return; }
    await assert.rejects(fetch(`http://${lan.address}:${A.http}/blocks`), 'HTTP API reachable from the network');
    assert.equal(await alive(A), true);
    const ws = new WebSocket(`ws://${lan.address}:${A.p2p}`);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.close();
});

test('the HTTP API answers bad requests with the right status and a plain message', async () => {
    const zeros = '0'.repeat(64);
    const gets: [string, number, RegExp][] = [
        [`/block/${zeros}`, 404, /block not found/],
        [`/transaction/${zeros}`, 404, /transaction not found/],
        ['/address/xyz', 400, /invalid address/],
        [`/block/${(await get(A, '/blocks'))[0].hash}`, 200, /"index":0/],
    ];
    for (const [path, status, body] of gets) {
        const res = await getRaw(A, path);
        assert.equal(res.status, status, `GET ${path}: ${res.body.slice(0, 200)}`);
        assert.match(res.body, body, `GET ${path}`);
    }
    const posts: [string, unknown, number, RegExp][] = [
        ['/mineRawBlock', {}, 400, /data must be an array/],
        ['/mineRawBlock', { data: 'x' }, 400, /data must be an array/],
        ['/mineRawBlock', { data: [null] }, 400, /transaction: expected an object/],
        ['/addPeer', {}, 400, /peer must be a ws/],
        ['/addPeer', { peer: 'nope' }, 400, /peer must be a ws/],
        ['/addPeer', { peer: 'ws://' }, 400, /invalid peer/],
        ['/sendTransaction', { address: 'xyz', amount: 1 }, 400, /^invalid address/],
        ['/sendTransaction', '{bad json', 400, /JSON/],
    ];
    for (const [path, body, status, message] of posts) {
        const res = await post(A, path, body);
        const text = String(res.body);
        assert.equal(res.status, status, `POST ${path} ${JSON.stringify(body)}: ${text.slice(0, 200)}`);
        assert.match(text, message, `POST ${path} ${JSON.stringify(body)}`);
        assert.doesNotMatch(text, /<!DOCTYPE|\bat .*\.js:\d+/, 'no HTML error page or stack trace');
    }
    assert.equal((await get(A, '/blocks')).length, 1, 'no block was mined by a bad request');
});

test('A mines, sends to B; after sync every node sees B\'s balance', async () => {
    assert.equal((await get(A, '/address')).address, A.address);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await waitFor('block 1 on C', async () => (await height(C)) === 2);

    const logBefore = nodes.map((n) => n.log.length);
    const send = await post(A, '/sendTransaction', { address: B.address, amount: 30 });
    assert.equal(send.status, 200, JSON.stringify(send.body));
    assert.equal(send.body.txIns[0].witness.pqSig.length, 3309 * 2);
    await waitFor('tx in B pool', async () => (await get(B, '/transactionPool')).length === 1);

    assert.equal((await post(B, '/mineBlock')).status, 200);
    for (const n of nodes) {
        await waitFor(`block 2 on ${n.name}`, async () => (await height(n)) === 3);
        // A's payment took B's first address, so B's block paid its next; A's change went to A's next address.
        assert.equal(await balanceOf(n, B.address), 30, `B balance seen by ${n.name}`);
        assert.equal(await balanceOf(n, addressAt(B, 1)), 50, `B's coinbase seen by ${n.name}`);
        assert.equal(await balanceOf(n, A.address), 0, `A's spent address seen by ${n.name}`);
        assert.equal(await balanceOf(n, addressAt(A, 1)), 20, `A's change seen by ${n.name}`);
    }
    assert.equal((await get(B, '/balance')).balance, 80);
    assert.equal((await get(A, '/address')).address, addressAt(A, 2), 'A has been paid at addresses 0 and 1');

    // One ~11 KB payment, gossiped and mined: logs should name it, not dump it (or the pool, or the UTXO set).
    const logged = nodes.map((n, i) => n.log.length - logBefore[i]);
    assert.ok(Math.max(...logged) < 3000, `bytes logged per node for one payment: ${logged.join(', ')}`);
});

test('tampered tx over P2P is rejected, the node survives, the honest tx is accepted', async () => {
    const utxos: UnspentTxOut[] = await get(A, '/unspentTransactionOutputs');
    const good: Transaction = createTransaction(C.address, 5, A.seed, utxos, []);
    const other = signHybrid(A.seed, 'ee'.repeat(32)); // well-formed sigs by A over another message
    // Spends A's UTXO twice, validly signed. If the pool took it, the honest tx below would clash with it
    // and every later /mineBlock would build an invalid block.
    const twice: Transaction = _.cloneDeep(good);
    twice.txIns = [twice.txIns[0], _.cloneDeep(twice.txIns[0])];
    twice.txOuts = [{ address: A.address, amount: 2 * twice.txOuts.reduce((s, o) => s + o.amount, 0) }];
    twice.id = getTransactionId(twice);
    const owner = ownerOf(A.seed, utxos.find((u) => u.txOutId === good.txIns[0].txOutId && u.txOutIndex === good.txIns[0].txOutIndex)!.address);
    twice.txIns.forEach((txIn, i) => { txIn.witness = signTxIn(twice, i, owner, utxos); });

    const tampered: Transaction[] = [
        _.merge(_.cloneDeep(good), { txIns: [{ witness: { pqSig: other.pqSig } }] }),           // ECDSA ok, ML-DSA bad
        _.merge(_.cloneDeep(good), { txIns: [{ witness: { ecSig: other.ecSig } }] }),           // ML-DSA ok, ECDSA bad
        _.merge(_.cloneDeep(good), { txIns: [{ witness: signHybrid(B.seed, good.id) }] }),      // keys != address
        twice,
        // (A key or signature of the wrong length can't even be sent: the binary encoding has no room for one.)
    ];
    const ws = await rawPeer(A);
    for (const t of tampered) {
        sendTransactions(ws, [t]);
    }
    await sleep(800);
    assert.equal(await alive(A), true);
    assert.equal((await get(A, '/transactionPool')).length, 0, 'no tampered tx in pool');
    assert.match(A.log, /Invalid input: witness does not verify/);
    assert.match(A.log, /duplicate input/);

    sendTransactions(ws, [good]);
    await waitFor('honest tx in A pool', async () => (await get(A, '/transactionPool')).length === 1);
    await waitFor('honest tx gossiped to C', async () => (await get(C, '/transactionPool')).length === 1);
    ws.close();
});

test('malformed and oversized WebSocket messages do not crash the node', async () => {
    // Frames that don't decode exactly: empty, truncated, trailing bytes, a bogus count, a type that isn't binary.
    const binaryJunk = [
        Buffer.of(), Buffer.of(2), Buffer.of(4), Buffer.of(2, 0, 0, 0, 1), Buffer.of(4, 0, 0, 0, 1, 1, 2, 3),
        Buffer.of(6, 0, 0, 0, 0, 0), Buffer.of(2, 0, 0, 0, 0, 7), Buffer.of(4, 0xff, 0xff, 0xff, 0xff), Buffer.of(0),
        Buffer.of(9, 0), Buffer.from([0xff, 0x00, 0xfe]),
    ];
    const junk = [
        // blocks and transactions must come as binary frames
        '{"type":2,"data":"[]"}', '{"type":4,"data":"[]"}',
        'not json', '{', '42', 'null', '[]', '{"type":99,"data":null}', '{"type":"2","data":"[]"}',
        '{"type":2,"data":5}', '{"type":2,"data":"5"}', '{"type":2,"data":"[null]"}', '{"type":2,"data":"[{}]"}',
        '{"type":2,"data":"[{\\"index\\":99,\\"hash\\":\\"x\\",\\"previousHash\\":\\"y\\",\\"timestamp\\":1,\\"data\\":null}]"}',
        '{"type":4,"data":"{}"}', '{"type":4,"data":"[null, 1, \\"x\\", {\\"txIns\\":5}]"}',
        // paginated sync: removed QUERY_ALL, bad QUERY_BLOCKS, unsolicited / junk RESPONSE_BLOCKS
        '{"type":1,"data":null}', '{"type":5,"data":null}', '{"type":5,"data":"{\\"from\\":-1}"}',
        '{"type":5,"data":"{\\"from\\":\\"x\\"}"}', '{"type":5,"data":"{\\"from\\":1e99}"}', '{"type":5,"data":"{\\"from\\":999999}"}',
        '{"type":6,"data":"[]"}', '{"type":6,"data":"[null]"}', '{"type":6,"data":"{}"}',
    ];
    // Each malformed message costs 10 points: the peer is cut off at 100, and the node keeps running.
    for (const batch of [binaryJunk, junk]) {
        const ws = await rawPeer(A);
        const cutOff = new Promise<void>((r) => ws.once('close', () => r()));
        for (const m of batch) { ws.send(m); }
        await cutOff;
    }
    assert.equal(await alive(A), true);
    await waitFor('disconnected for misbehaving', async () => /Disconnected misbehaving peer/.test(A.log));

    // > 5 MiB: ws closes this connection with 1009 (message too big); the node keeps running.
    const big = await rawPeer(A);
    const closed = new Promise<number>((r) => big.once('close', (code) => r(code)));
    big.send('x'.repeat(5 * 1024 * 1024 + 1));
    assert.equal(await closed, 1009);
    await sleep(300);
    assert.equal(await alive(A), true);

    // The honest peers are still connected to A: B, and C, which found A through B (peer exchange).
    assert.equal((await get(A, '/peers')).length, 2);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await waitFor('new block reaches C', async () => (await height(C)) === 4);
    assert.equal((await get(C, '/transactionPool')).length, 0, 'mined tx left the pool');
});

test('a peer that announces a tall chain and then serves forged blocks cannot disturb the node', async () => {
    const chainBefore = await get(A, '/blocks');
    const tip = chainBefore[chainBefore.length - 1];
    const ws = await rawPeer(A);
    const queries: any[] = [];
    ws.on('message', (raw, isBinary) => {
        const m = isBinary ? {} : JSON.parse(raw.toString());
        if (m.type === 5) { queries.push(JSON.parse(m.data)); }
    });
    const now = Math.round(Date.now() / 1000);
    const fake = { index: 1000, previousHash: 'cd'.repeat(32), timestamp: now, data: [], difficulty: 0, nonce: 0 };
    const announce = () => sendBlocks(ws, RESPONSE_BLOCKCHAIN, [fake]); // "I'm at block 1000"
    const serve = (blocks: unknown[]) => sendBlocks(ws, RESPONSE_BLOCKS, blocks);

    // 1. The first batch must start right after a block A holds...
    announce();
    await waitFor('A asks with a locator', async () => queries.length === 1 && Array.isArray(queries[0].locator));
    serve([{ ...fake, index: tip.index + 5 }]);
    await waitFor('sync aborted', async () => /Sync aborted: the answer does not start right after a block we hold/.test(A.log));
    serve([{ ...fake, index: tip.index + 1, previousHash: tip.hash }]); // now unsolicited: ignored, no points
    await waitFor('unsolicited response ignored', async () => /Ignored blocks nobody asked for/.test(A.log));

    // ...and link to it.
    announce();
    await waitFor('A asks again', async () => queries.length === 2);
    serve([{ ...fake, index: tip.index }]); // claims the fork is at tip - 1, but previousHash is not that block's
    await waitFor('sync aborted', async () => new RegExp(`Sync aborted: invalid block .*number=${tip.index}\\b`).test(A.log));

    // 2. A block that links to A's tip but is dated an hour ahead. (Its hash can't lie: blocks travel without one,
    // and the receiver computes it.)
    announce();
    await waitFor('A asks a third time', async () => queries.length === 3);
    const forged = { ...fake, index: tip.index + 1, previousHash: tip.hash, timestamp: now + 3600 };
    const cutOff = new Promise<void>((r) => ws.once('close', () => r()));
    serve([forged]);
    await waitFor('sync aborted', async () => new RegExp(`Sync aborted: invalid block .*number=${forged.index}\\b`).test(A.log));
    // 20 + 50 + 50 points: this peer is cut off (from loopback: disconnected, not banned).
    await cutOff;

    assert.deepEqual(await get(A, '/blocks'), chainBefore);
    assert.equal(queries.length, 3, 'no further requests to a peer whose sync was aborted');
    ws.close();
});

test('gossip relays only the new transaction, never the whole pool', async () => {
    const ws = await rawPeer(A);
    const relayed: Transaction[][] = [];
    ws.on('message', (raw: Buffer, isBinary) => {
        if (isBinary && raw[0] === RESPONSE_TRANSACTION_POOL) { relayed.push(decodeTransactions(raw.subarray(1))); }
    });
    await waitFor('handshake', async () => ws.messages.some((m) => m.type === 7));
    const sent: Transaction[] = [];
    for (let i = 1; i <= 2; i++) {
        sent.push((await post(A, '/sendTransaction', { address: B.address, amount: i })).body);
        await waitFor(`payment ${i} relayed`, async () => relayed.length === i);
    }
    assert.equal((await get(A, '/transactionPool')).length >= 2, true);
    assert.deepEqual(relayed.map((txs) => txs.map((t) => t.id)), sent.map((t) => [t.id]), 'one new transaction per message');
    ws.close();
});
