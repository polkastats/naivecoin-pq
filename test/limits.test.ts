import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import { Block, calculateHash, getLatestBlock, isValidNewBlock, MAX_BLOCK_BYTES } from '../src/blockchain.js';
import {
    getAddressFromSeed, getCoinbaseTransaction, getTransactionId, getTxSize, MAX_TX_BYTES, processTransactions, Transaction,
    UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { addToTransactionPool, getTransactionPool } from '../src/transactionPool.js';
import { takeWithinBudget } from '../src/util.js';
import { createTransaction } from '../src/wallet.js';

const seedA = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(newSeed());
let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 8; h++) { utxos = processTransactions([getCoinbaseTransaction(addrA, h)], utxos, h); }

test('a 6-input tx fits MAX_TX_BYTES and enters the pool', () => {
    const tx = createTransaction(addrB, 6 * 50 - 1, seedA, utxos, []);
    assert.equal(tx.txIns.length, 6);
    assert.ok(getTxSize(tx) <= MAX_TX_BYTES, `size ${getTxSize(tx)}`);
    addToTransactionPool(tx, utxos);
    assert.equal(getTransactionPool().length, 1);
});

test('oversized tx (7 inputs) is rejected by the pool and by validation', () => {
    const tx = createTransaction(addrB, 7 * 50 - 1, seedA, utxos, []);
    assert.equal(tx.txIns.length, 7);
    assert.ok(getTxSize(tx) > MAX_TX_BYTES);
    assert.equal(validateTransaction(tx, utxos), false); // also applies to txs mined directly into blocks
    assert.throws(() => addToTransactionPool(tx, utxos));
    assert.equal(getTransactionPool().length, 1);
});

const blockWith = (data: Transaction[]): Block => {
    const prev = getLatestBlock(), ts = Math.round(Date.now() / 1000);
    return new Block(1, calculateHash(1, prev.hash, ts, data, 0, 0), prev.hash, ts, data, 0, 0);
};

test('a normal-size block passes the block checks', () => {
    assert.equal(isValidNewBlock(blockWith([getCoinbaseTransaction(addrA, 1)]), getLatestBlock()), true);
});

test('oversized block is rejected by validation', () => {
    const tx = createTransaction(addrB, 49, seedA, utxos, []);
    const data = [getCoinbaseTransaction(addrA, 1)];
    while (JSON.stringify(data).length <= MAX_BLOCK_BYTES) { data.push(tx); }
    assert.equal(isValidNewBlock(blockWith(data), getLatestBlock()), false);
});

test('malformed blocks are rejected without throwing', () => {
    for (const b of [null, undefined, {}, { index: 1, hash: 'x', previousHash: 'y', timestamp: 1, data: null }]) {
        assert.doesNotThrow(() => isValidNewBlock(b as any, getLatestBlock()));
        assert.equal(isValidNewBlock(b as any, getLatestBlock()), false);
    }
});

test('the pool refuses input-less txs', () => {
    const empty = { txIns: [], txOuts: [] } as unknown as Transaction;
    empty.id = getTransactionId(empty);
    assert.throws(() => addToTransactionPool(empty, utxos));
});

test('takeWithinBudget takes the longest prefix that fits, and never nothing', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: i, pad: 'x'.repeat(100) })); // equal JSON sizes
    const each = JSON.stringify(items[0]).length + 1; // + ","
    const taken = takeWithinBudget(items, 2 + 3 * each);
    assert.deepEqual(taken, items.slice(0, 3));
    assert.ok(JSON.stringify(taken).length <= 2 + 3 * each);
    assert.deepEqual(takeWithinBudget(items, 2 + 3 * each - 1), items.slice(0, 2));
    assert.deepEqual(takeWithinBudget(items, 1), items.slice(0, 1)); // a block always gets its coinbase
    assert.deepEqual(takeWithinBudget([], 100), []);
});
