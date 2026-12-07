// Integration: a fresh node syncs a chain bigger than the 5 MiB P2P message limit (paginated sync).
// Slow by design (~1 min): it signs ~1,200 hybrid transactions and fills ~6 full blocks.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_BLOCK_BYTES } from '../../src/blockchain.js';
import { getCoinbaseTransaction, Transaction, TxOut, UnspentTxOut } from '../../src/transaction.js';
import { bytes, get, makeNode, post, startNode, txFrom as signedTx, waitFor } from './helpers.js';

const MAX_P2P_MESSAGE_BYTES = 5 * 1024 * 1024; // src/p2p.ts
const TARGET_CHAIN_BYTES = MAX_P2P_MESSAGE_BYTES + 1024 * 1024; // comfortably above the message limit

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-sync-'));
const A = makeNode('A', 3301, 6301, dir);
const B = makeNode('B', 3302, 6302, dir);

after(() => {
    A.proc?.kill();
    B.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

const txFrom = (utxo: UnspentTxOut, outs: TxOut[]): Transaction => signedTx(A.seed, utxo, outs);

let height = 0;
let chainBytes = 0;
const mineRaw = async (txs: Transaction[]) => {
    const body = { data: [getCoinbaseTransaction(A.address, height + 1), ...txs] };
    const res = await post(A, '/mineRawBlock', body);
    assert.equal(res.status, 200, String(res.body).slice(0, 300));
    height = res.body.index;
    chainBytes += bytes(res.body);
};

test('a fresh node syncs a chain larger than MAX_P2P_MESSAGE_BYTES', { timeout: 15 * 60 * 1000 }, async () => {
    try {
        await run();
    } catch (e) {
        for (const n of [A, B]) { writeFileSync(join(tmpdir(), `naivecoin-pq-sync-${n.name}.log`), n.log); }
        console.log(`node logs written to ${join(tmpdir(), 'naivecoin-pq-sync-{A,B}.log')}; A exit code: ${A.proc?.exitCode}`);
        throw e;
    }
});

const run = async () => {
    await startNode(A);
    chainBytes = bytes((await get(A, '/blocks'))[0]);

    // 1. 34 coinbases of 50 coins each.
    for (let i = 0; i < 34; i++) {
        const res = await post(A, '/mineBlock');
        height = res.body.index;
        chainBytes += bytes(res.body);
    }
    // 2. Fan each coinbase out into 50 one-coin outputs (one block): 1,700 spendable UTXOs, more than needed.
    const coinbases: UnspentTxOut[] = await get(A, '/myUnspentTransactionOutputs');
    await mineRaw(coinbases.map((u) => txFrom(u, Array.from({ length: 50 }, () => new TxOut(A.address, 1)))));
    let utxos: UnspentTxOut[] = (await get(A, '/unspentTransactionOutputs'))
        .filter((u: UnspentTxOut) => u.address === A.address && u.amount === 1);

    // 3. Full blocks of 1-in/1-out hybrid-signed payments to B until the chain passes the target size.
    let paid = 0;
    while (chainBytes < TARGET_CHAIN_BYTES) {
        const txs: Transaction[] = [];
        let size = 60 + 86; // block header and count, coinbase
        while (utxos.length > 0) {
            const tx = txFrom(utxos[0], [new TxOut(B.address, 1)]);
            if (size + bytes(tx) > MAX_BLOCK_BYTES) { break; }
            txs.push(tx);
            size += bytes(tx);
            utxos = utxos.slice(1);
        }
        assert.ok(txs.length > 0, 'ran out of UTXOs before reaching the target chain size');
        await mineRaw(txs);
        paid += txs.length;
    }
    const chainA = await get(A, '/blocks');
    assert.ok(bytes(chainA) > MAX_P2P_MESSAGE_BYTES, `chain is ${bytes(chainA)} bytes`);
    // A page of full blocks stops at 4 MiB of blocks, however many were asked for.
    const page = await get(A, '/blocks?from=0&limit=100');
    assert.ok(page.length < chainA.length && bytes(page) <= 4 * 1024 * 1024, `${page.length} blocks, ${bytes(page)} bytes`);

    // 4. A fresh node joins and must end up with the whole chain.
    await startNode(B);
    await post(B, '/addPeer', { peer: `ws://localhost:${A.p2p}` });
    await waitFor('B synced', async () => (await get(B, '/balance')).balance === paid, 10 * 60 * 1000, 2000);

    const chainB = await get(B, '/blocks');
    assert.equal(chainB.length, height + 1);
    assert.equal(chainB[height].hash, chainA[height].hash);
    const batches = (B.log.match(/Downloaded blocks/g) || []).length;
    assert.ok(batches >= 2, `expected several batches, got ${batches}`);
    assert.match(B.log, /Headers checked: downloading blocks .*mode="extend our chain"/, 'added as they came, none held');
    assert.doesNotMatch(B.log, /Switched to a heavier chain/);
    assert.doesNotMatch(B.log, /connection failed/, 'no connection was dropped (e.g. 1009 message too big)');
    console.log(`chain: ${height + 1} blocks, ${bytes(chainA)} bytes, synced by B in ${batches} batches`);
};
