// Integration: a pool bigger than a block, and bigger than MAX_POOL_BYTES, is capped and mined empty
// across several blocks. ~30 s: it signs 400 hybrid transactions.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { MAX_BLOCK_BYTES } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction, Transaction, TxOut, UnspentTxOut } from '../../src/transaction.js';
import { MAX_POOL_BYTES } from '../../src/transactionPool.js';
import { bytes, get, makeNode, post, sleep, startNode, txFrom, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-mining-'));
const A = makeNode('A', 3401, 6401, dir);
const payee = addressFromSeed(newSeed());

after(() => {
    A.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

test('the pool is capped at MAX_POOL_BYTES and mined empty in blocks of at most MAX_BLOCK_BYTES', { timeout: 5 * 60 * 1000 }, async () => {
    await startNode(A);

    // 400 one-coin UTXOs: 8 coinbases, each fanned out into 50 outputs.
    for (let i = 0; i < 8; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const coinbases: UnspentTxOut[] = (await get(A, '/unspentTransactionOutputs')).filter((u: UnspentTxOut) => u.address === A.address);
    const fanOut = coinbases.map((u) => txFrom(A.seed, u, Array.from({ length: 50 }, () => new TxOut(A.address, 1))));
    const height = (await get(A, '/blocks')).length;
    assert.equal((await post(A, '/mineRawBlock', { data: [getCoinbaseTransaction(A.address, height), ...fanOut] })).status, 200);
    const ones: UnspentTxOut[] = (await get(A, '/unspentTransactionOutputs')).filter((u: UnspentTxOut) => u.address === A.address && u.amount === 1);
    assert.equal(ones.length, 400);

    // 400 payments (~4.3 MB) sent by a raw peer in 4 batches: more than the pool may hold.
    const payments: Transaction[] = ones.map((u) => txFrom(A.seed, u, [new TxOut(payee, 1)]));
    assert.ok(bytes(payments) > MAX_POOL_BYTES);
    const ws = new WebSocket(`ws://localhost:${A.p2p}`);
    let poolBroadcasts = 0;
    ws.on('message', (raw) => { if (JSON.parse(raw.toString()).type === 4) { poolBroadcasts++; } });
    await new Promise((r) => ws.once('open', r));
    for (let i = 0; i < 4; i++) {
        ws.send(JSON.stringify({ type: 4, data: JSON.stringify(payments.slice(i * 100, (i + 1) * 100)) }));
    }
    await waitFor('pool full', async () => (A.log.match(/transaction pool is full/g) || []).length > 0, 60000);
    await waitFor('all batches handled', async () => poolBroadcasts >= 4, 60000);
    await sleep(500);
    assert.equal(poolBroadcasts, 4, 'the pool is re-broadcast once per batch, not once per transaction');
    const pool: Transaction[] = await get(A, '/transactionPool');
    assert.ok(bytes(pool) <= MAX_POOL_BYTES, `pool holds ${bytes(pool)} bytes`);
    assert.ok(pool.length > 300 && pool.length < 400, `pool holds ${pool.length} txs`);
    const refused = payments.filter((p) => !pool.some((t) => t.id === p.id));
    ws.close();

    // Mining drains the pool block by block; every block stays within the limit.
    let blocks = 0;
    while ((await get(A, '/transactionPool')).length > 0) {
        const res = await post(A, '/mineBlock');
        assert.equal(res.status, 200, String(res.body).slice(0, 200));
        assert.ok(bytes(res.body) <= MAX_BLOCK_BYTES, `block of ${bytes(res.body)} bytes`);
        assert.ok(res.body.data.length > 1, 'each block carries pool transactions');
        blocks++;
    }
    assert.ok(blocks >= 4, `drained in ${blocks} blocks`);

    // A full pool only refuses for now: the refused payments are accepted once there's room.
    const ws2 = new WebSocket(`ws://localhost:${A.p2p}`);
    await new Promise((r) => ws2.once('open', r));
    ws2.send(JSON.stringify({ type: 4, data: JSON.stringify(refused) }));
    await waitFor('refused payments accepted', async () => (await get(A, '/transactionPool')).length === refused.length, 30000);
    ws2.close();
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await get(A, `/address/${payee}`)).unspentTxOuts.length, 400);
});
