import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import { Block, calculateHash, getLatestBlock, isValidNewBlock, MAX_BLOCK_BYTES } from '../src/blockchain.js';
import {
    getAddressFromSeed, getCoinbaseTransaction, getTxSize, MAX_TX_BYTES, processTransactions, Transaction,
    UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { addToTransactionPool, getTransactionPool } from '../src/transactionPool.js';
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

// Expected value = what the original crypto-js calculateHash returns for these inputs.
// (The old hard-coded genesis hash 91a73664... was never derived from calculateHash: genesis is
// compared by JSON equality, not re-hashed.)
test('block hash keeps the original algorithm/encoding (same output as crypto-js)', () => {
    const oldGenesisTx = {
        txIns: [{ witness: null, txOutId: '', txOutIndex: 0 }],
        txOuts: [{ address: '04bfcab8722991ae774db48f934ca79cfb7dd991229153b9f732ba5334aafcd8e7266e47076996b55a14bf9913ee3145ce0cfc1372ada8ada74bd287450313534a', amount: 50 }],
        id: 'e655f6a5f26dc9b4cac6e46f52336428287759cf81ef5ff10854f69d68f43fa3',
    } as Transaction;
    assert.equal(calculateHash(0, '', 1465154705, [oldGenesisTx], 0, 0),
        '880cd9043b8b61b333bb164d707f0de2c17802d7bf58714f1f48a492b7a919d5');
});
