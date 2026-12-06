// Integration: a peer that serves a fork near our tip is synced from the fork point, not from genesis.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Block, calculateHash, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import {
    get, makeNode, post, rawPeer, RESPONSE_BLOCKCHAIN, RESPONSE_BLOCKS, sendBlocks, startNode, stopNode, waitFor,
} from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-fork-'));
const A = makeNode('A', 3601, 6601, dir);
const miner = addressFromSeed(newSeed());

after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

// Mine the next block on `chain` the way a node would: coinbase only, at the difficulty the chain requires.
const mineOn = (chain: Block[]): Block => {
    const prev = chain[chain.length - 1], index = prev.index + 1, difficulty = getDifficulty(chain);
    const ts = Math.round(Date.now() / 1000), data = [getCoinbaseTransaction(miner, index)];
    for (let nonce = 0; ; nonce++) {
        const hash = calculateHash(index, prev.hash, ts, data, difficulty, nonce);
        if (hexToBinary(hash).startsWith('0'.repeat(difficulty))) {
            return new Block(index, hash, prev.hash, ts, data, difficulty, nonce);
        }
    }
};

test('a fork near the tip is downloaded from the fork point, not from genesis', async () => {
    await startNode(A);
    for (let i = 0; i < 10; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    // Block 11 (soon abandoned) carries a payment, so undoing it must give A back the coins it spent.
    const payee = addressFromSeed(newSeed());
    assert.equal((await post(A, '/sendTransaction', { address: payee, amount: 7 })).status, 200);
    for (let i = 0; i < 2; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const chainA: Block[] = await get(A, '/blocks'); // blocks 0..12
    assert.equal(chainA[11].data.length, 2);

    // The peer's chain shares blocks 0..10 with A, then has 4 blocks of its own (A has 2): heavier.
    const fork = 10;
    const alt: Block[] = chainA.slice(0, fork + 1);
    while (alt.length < chainA.length + 2) { alt.push(mineOn(alt)); }

    // The peer answers QUERY_BLOCKS like a node: from the block after the first locator entry it holds.
    const ws = await rawPeer(A);
    const queries: any[] = [];
    ws.on('message', (raw, isBinary) => {
        const m = isBinary ? {} : JSON.parse(raw.toString());
        if (m.type !== 5) { return; }
        const q = JSON.parse(m.data);
        queries.push(q);
        const hit = q.locator?.find((e: any) => alt[e.index]?.hash === e.hash);
        const from = q.locator ? (hit ? hit.index + 1 : alt.length) : q.from;
        sendBlocks(ws, RESPONSE_BLOCKS, alt.slice(from));
    });
    sendBlocks(ws, RESPONSE_BLOCKCHAIN, [alt[alt.length - 1]]); // announce the tip

    await waitFor('A switched to the heavier fork', async () => (await get(A, '/blocks')).length === alt.length);
    assert.deepEqual((await get(A, '/blocks')).map((b: Block) => b.hash), alt.map((b) => b.hash));

    const locator = queries[0].locator;
    assert.ok(Array.isArray(locator), 'the first query carries a locator');
    assert.deepEqual(locator[0], { index: 12, hash: chainA[12].hash }, 'locator starts at our tip');
    assert.equal(locator[locator.length - 1].index, 0, 'locator ends at genesis');
    assert.ok(locator.some((e: any) => e.index === fork), 'recent blocks are listed one by one');
    assert.equal(queries.length, 1, 'one batch: only the blocks after the fork point were requested');
    assert.match(A.log, /Found the last block in common with the peer .*fork=10\b/);
    assert.match(A.log, /Switched to a heavier chain .*fork=10 .*validated=4\b/, 'only the blocks after the fork were validated');
    ws.close();

    // Rewinding with undo data must end where a full validation ends: a restart re-validates the stored chain from
    // genesis, so the UTXO set must come back identical.
    const key = (u: { txOutId: string, txOutIndex: number, address: string, amount: number }) =>
        `${u.txOutId}:${u.txOutIndex}:${u.address}:${u.amount}`;
    assert.equal((await get(A, `/address/${payee}`)).unspentTxOuts.length, 0, 'the abandoned payment is undone');
    // ... but not lost: it's back in the pool, and the next block confirms it on the new chain.
    const payment = chainA[11].data[1];
    assert.deepEqual((await get(A, '/transactionPool')).map((t: { id: string }) => t.id), [payment.id]);
    assert.match(A.log, /Returned transactions from abandoned blocks to the pool +count=1\b/);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.deepEqual((await get(A, `/address/${payee}`)).unspentTxOuts.map((u: { amount: number }) => u.amount), [7]);

    const before = (await get(A, '/unspentTransactionOutputs')).map(key).sort();
    await stopNode(A);
    await startNode(A);
    assert.deepEqual((await get(A, '/unspentTransactionOutputs')).map(key).sort(), before);
});
