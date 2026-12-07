// Integration: a pool bigger than a block, and bigger than MAX_POOL_BYTES, is capped and mined empty
// across several blocks. ~1 min: it signs 800 hybrid transactions. And a miner with AUTO_CONSOLIDATE=1 merges its
// coinbases before they pile up past what one payment can spend.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_BLOCK_BYTES } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction, Transaction, TxOut, UnspentTxOut } from '../../src/transaction.js';
import { MAX_POOL_BYTES } from '../../src/transactionPool.js';
import { bytes, get, makeNode, post, rawPeer, sendTransactions, sleep, startNode, txFrom, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-mining-'));
const A = makeNode('A', 3401, 6401, dir);
const B = makeNode('B', 3402, 6402, dir);
B.env = { AUTO_CONSOLIDATE: '1' };
const payee = addressFromSeed(newSeed());

after(() => {
    A.proc?.kill();
    B.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

test('the pool is capped at MAX_POOL_BYTES and mined empty in blocks of at most MAX_BLOCK_BYTES', { timeout: 5 * 60 * 1000 }, async () => {
    await startNode(A);

    // 800 one-coin UTXOs: 16 coinbases, each fanned out into 50 outputs. A 17th stays whole, to pay a fee later.
    for (let i = 0; i < 17; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const coinbases: UnspentTxOut[] = await get(A, '/myUnspentTransactionOutputs'); // each at its own fresh address
    assert.equal(new Set(coinbases.map((u) => u.address)).size, 17);
    const feeSource = coinbases[16];
    const fanOut = coinbases.slice(0, 16).map((u) => txFrom(A.seed, u, Array.from({ length: 50 }, () => new TxOut(A.address, 1))));
    const height = (await get(A, '/blocks')).length;
    assert.equal((await post(A, '/mineRawBlock', { data: [getCoinbaseTransaction(A.address, height), ...fanOut] })).status, 200);
    const ones: UnspentTxOut[] = (await get(A, '/unspentTransactionOutputs')).filter((u: UnspentTxOut) => u.address === A.address && u.amount === 1);
    assert.equal(ones.length, 800);

    // 800 payments (5,444 bytes each, ~4.4 MB) sent by a raw peer in 8 batches: more than the pool may hold. The peer
    // must stay within its budget of inputs to verify (500 at once, then 50 per second): the first five batches spend
    // it, and each later one waits 2 s for 100 more. (A fast machine verifies a batch in well under 2 s.)
    const payments: Transaction[] = ones.map((u) => txFrom(A.seed, u, [new TxOut(payee, 1)]));
    assert.equal(bytes(payments[0]), 8 + 5395 + 41);
    assert.ok(bytes(payments) > MAX_POOL_BYTES);
    const ws = await rawPeer(A);
    let poolBroadcasts = 0;
    ws.on('message', (raw: Buffer, isBinary) => { if (isBinary && raw[0] === 4) { poolBroadcasts++; } });
    for (let i = 0; i < 8; i++) {
        if (i >= 5) { await sleep(2000); }
        sendTransactions(ws, payments.slice(i * 100, (i + 1) * 100));
        await waitFor(`batch ${i + 1} handled`, async () => poolBroadcasts > i, 60000);
    }
    await waitFor('pool full', async () => (A.log.match(/Refused transaction: pool full/g) || []).length > 0, 60000);
    await sleep(500);
    assert.equal(poolBroadcasts, 8, 'the new transactions of each batch are relayed in one message, not one per transaction');
    assert.doesNotMatch(A.log, /Skipped transactions over the peer's verification budget/);
    const pool: Transaction[] = await get(A, '/transactionPool');
    assert.ok(bytes(pool) <= MAX_POOL_BYTES, `pool holds ${bytes(pool)} bytes`);
    assert.ok(pool.length > 700 && pool.length < 800, `pool holds ${pool.length} txs`);
    ws.close();

    // The full pool still takes a payment that pays more per byte than its cheapest: it evicts as many as needed.
    const payee2 = addressFromSeed(newSeed());
    const feeTx = txFrom(A.seed, feeSource, [new TxOut(payee2, 45)]); // 50 in, 45 out: a fee of 5
    const accepted = await post(A, '/transaction', feeTx);
    assert.equal(accepted.status, 200, String(accepted.body));
    assert.match(A.log, /Pool full: evicted transactions paying less per byte +count=\d+/);
    const poolAfter: Transaction[] = await get(A, '/transactionPool');
    assert.ok(bytes(poolAfter) <= MAX_POOL_BYTES);
    assert.ok(poolAfter.some((t) => t.id === feeTx.id));
    const refused = payments.filter((p) => !poolAfter.some((t) => t.id === p.id)); // the evicted ones included

    // Mining drains the pool block by block; every block stays within the limit.
    let blocks = 0;
    while ((await get(A, '/transactionPool')).length > 0) {
        const res = await post(A, '/mineBlock');
        assert.equal(res.status, 200, String(res.body).slice(0, 200));
        if (blocks === 0) {
            assert.equal(res.body.data[1].id, feeTx.id, 'the best fee per byte is mined first');
            assert.equal(res.body.data[0].txOuts[0].amount, 55, 'the coinbase claims the reward plus the fee');
        }
        assert.ok(bytes(res.body) <= MAX_BLOCK_BYTES, `block of ${bytes(res.body)} bytes`);
        assert.ok(res.body.data.length > 1, 'each block carries pool transactions');
        blocks++;
    }
    assert.ok(blocks >= 4, `drained in ${blocks} blocks`);

    // A full pool only refuses for now: the refused payments are accepted once there's room.
    const ws2 = await rawPeer(A);
    sendTransactions(ws2, refused);
    await waitFor('refused payments accepted', async () => (await get(A, '/transactionPool')).length === refused.length, 30000);
    ws2.close();
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await get(A, `/address/${payee}`)).unspentTxOuts.length, 800);
});

test('AUTO_CONSOLIDATE=1: a node holding more than 8 hot coins merges them, up to 12, into one', async () => {
    await startNode(B);
    const coins = async (): Promise<UnspentTxOut[]> => get(B, '/myUnspentTransactionOutputs');
    for (let i = 0; i < 8; i++) { assert.equal((await post(B, '/mineBlock')).status, 200); }
    await sleep(11000); // a full check interval
    assert.deepEqual(await get(B, '/transactionPool'), [], '8 coins: nothing to do');
    assert.equal((await post(B, '/mineBlock')).status, 200);
    assert.equal((await coins()).length, 9);
    await waitFor('the merge', async () => /Combined coins .*coins=9/.test(B.log), 15000);
    const [merge]: Transaction[] = await get(B, '/transactionPool');
    assert.equal(merge.txIns.length, 9);
    assert.deepEqual(merge.txOuts.map((o) => o.amount), [9 * 50 - 1], 'one coin, less a fee of 1');
    assert.equal((await post(B, '/mineBlock')).status, 200);
    assert.deepEqual((await coins()).map((u) => u.amount).sort((a, b) => a - b), [50 + 1, 9 * 50 - 1], 'the merged coin, and a coinbase with the fee');
    assert.equal((await get(B, '/balance')).balance, 10 * 50);
});
