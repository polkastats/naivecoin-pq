// The pool does the cheap checks first and verifies signatures last, so duplicates and double spends cost nothing,
// and a peer's verification budget pays per input for real work only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import {
    findUnspentTxOut, getAddressFromSeed, getCoinbaseTransaction, processTransactions, Transaction, UnspentTxOut,
} from '../src/transaction.js';
import { addToTransactionPool, expireTransactions, getTransactionPool, POOL_EXPIRY_MS } from '../src/transactionPool.js';
import { tokenBucket } from '../src/util.js';
import { createTransaction } from '../src/wallet.js';

const seed = newSeed(), other = newSeed(), payee = getAddressFromSeed(newSeed());
let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 3; h++) { utxos = processTransactions([getCoinbaseTransaction(getAddressFromSeed(seed), h)], utxos, h); }
utxos = processTransactions([getCoinbaseTransaction(getAddressFromSeed(other), 4)], utxos, 4);

// The same transaction with one signature byte flipped: any check of it would fail.
const tampered = (tx: Transaction): Transaction => {
    const t = structuredClone(tx);
    const w = t.txIns[0].witness as { pqSig: string };
    w.pqSig = (w.pqSig[0] === '0' ? '1' : '0') + w.pqSig.slice(1);
    return t;
};

test('duplicates and double spends are refused before any signature is checked', () => {
    const asked: number[] = [];
    const mayVerify = (inputs: number) => { asked.push(inputs); return true; };
    const tx = createTransaction(payee, 10, seed, utxos, []); // all three coins of address 0 go together
    addToTransactionPool(tx, utxos, mayVerify);
    assert.deepEqual(asked, [3], 'its three inputs were verified');

    assert.throws(() => addToTransactionPool(tx, utxos, mayVerify), /already in the pool/);
    // A rival spending the same coins, with a broken signature: refused as a double spend, never verified.
    const rival = tampered(createTransaction(payee, 11, seed, utxos, []));
    assert.throws(() => addToTransactionPool(rival, utxos, mayVerify), /another pool transaction already spends/);
    assert.deepEqual(asked, [3]);
});

test('over the verification budget: refused unverified, and accepted later', () => {
    const tx = createTransaction(payee, 5, other, utxos, getTransactionPool());
    assert.throws(() => addToTransactionPool(tx, utxos, () => false), /over the verification budget/);
    assert.equal(getTransactionPool().length, 1);
    addToTransactionPool(tx, utxos);
    assert.equal(getTransactionPool().length, 2);
});

test('a token bucket can charge several tokens at once', () => {
    const take = tokenBucket(10, 0.001);
    assert.equal(take(7), true);
    assert.equal(take(4), false, 'only 3 left');
    assert.equal(take(3), true);
    assert.equal(take(), false);
});

test('a UTXO set is looked up by outpoint, and frozen once indexed: it must never change in place', () => {
    const set = processTransactions([getCoinbaseTransaction(payee, 9)], utxos, 9);
    const coinbase = set.at(-1)!;
    assert.equal(findUnspentTxOut(coinbase.txOutId, 0, set), coinbase);
    assert.equal(findUnspentTxOut(coinbase.txOutId, 1, set), undefined);
    assert.equal(findUnspentTxOut('00'.repeat(32), 0, set), undefined);
    assert.ok(Object.isFrozen(set));
    assert.throws(() => set.push(coinbase), TypeError);
});

test('a payment stuck with a low fee is replaced by one spending the same coins and paying more', () => {
    const stuck = getTransactionPool().find((t) => t.txOuts[0].amount === 10)!; // fee 0, from the first test
    // A replacement must pay the waiting fees plus 1: 0 + 1. One that pays enough but is forged is still refused.
    const bump = createTransaction(payee, 10, seed, utxos, [], false, 1);
    assert.throws(() => addToTransactionPool(tampered(bump), utxos), /invalid tx/);
    assert.ok(getTransactionPool().some((t) => t.id === stuck.id), 'a forged replacement replaces nothing');
    addToTransactionPool(bump, utxos);
    const pool = getTransactionPool();
    assert.ok(pool.some((t) => t.id === bump.id) && !pool.some((t) => t.id === stuck.id));
    // The next replacement must pay more again, and is refused before its signatures are checked.
    const asked: number[] = [];
    const same = createTransaction(payee, 9, seed, utxos, [], false, 1);
    assert.throws(() => addToTransactionPool(same, utxos, (n) => { asked.push(n); return true; }), /pay a fee of at least 2/);
    assert.deepEqual(asked, []);
});

test('a transaction that waited longer than POOL_EXPIRY_MS is dropped, and its coins are free again', () => {
    assert.equal(getTransactionPool().length, 2);
    expireTransactions(Date.now() + POOL_EXPIRY_MS - 1000);
    assert.equal(getTransactionPool().length, 2, 'not yet');
    expireTransactions(Date.now() + POOL_EXPIRY_MS + 1000);
    assert.equal(getTransactionPool().length, 0);
});

