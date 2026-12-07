// The wallet's addresses: many from one seed, each paid once, found again from the seed alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountSeed, addressFromSeed, childSeed, newSeed } from '../src/crypto.js';
import { getTxSize, MAX_TX_BYTES, Transaction, UnspentTxOut, validateTransaction } from '../src/transaction.js';
import { CONSOLIDATE_ABOVE, createConsolidation, createTransaction, freshAddress, getBalance, walletAddresses } from '../src/wallet.js';

const seed = newSeed();
const at = (index: number) => addressFromSeed(childSeed(seed, index));
const payee = addressFromSeed(newSeed());

// Unspent outputs of `amount` at the given addresses, one per address listed.
const coinsAt = (addresses: string[], amount = 50): UnspentTxOut[] =>
    addresses.map((address, i) => new UnspentTxOut((i + 1).toString(16).padStart(64, '0'), 0, address, amount));
const paidSet = (addresses: string[]) => (address: string) => addresses.includes(address);

test('child seeds: index 0 is the seed itself, every index its own deterministic address', () => {
    assert.equal(childSeed(seed, 0), seed);
    assert.equal(at(0), addressFromSeed(seed), 'a wallet from before fresh addresses keeps its address');
    assert.equal(childSeed(seed, 7), childSeed(seed, 7));
    assert.equal(new Set([0, 1, 2, 3, 0xffffffff].map((i) => childSeed(seed, i))).size, 5);
    assert.notEqual(childSeed(newSeed(), 1), childSeed(seed, 1));
    for (const bad of [-1, 1.5, 2 ** 32, NaN]) {
        assert.throws(() => childSeed(seed, bad), /u32/, String(bad));
    }
});

test('a fresh address is the first never paid, also skipping those to avoid', () => {
    assert.equal(freshAddress(seed, 'hot', paidSet([])), at(0));
    assert.equal(freshAddress(seed, 'hot', paidSet([at(0), at(1)])), at(2));
    assert.equal(freshAddress(seed, 'hot', paidSet([at(0)]), [at(1)]), at(2));
    assert.equal(freshAddress(seed, 'hot', paidSet([at(1)])), at(0), 'a gap is filled first');
});

test('restoring from the seed finds coins up to the gap limit (5 unpaid addresses in a row)', () => {
    const utxos = coinsAt([at(0), at(5), at(10)]);
    const used = paidSet([at(0), at(5), at(10)]);
    assert.deepEqual(walletAddresses(seed, 'hot', used), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(at));
    assert.equal(getBalance(seed, 'hot', utxos, used), 150);
    const beyond = coinsAt([at(0), at(6)]);
    assert.equal(getBalance(seed, 'hot', beyond, paidSet([at(0), at(6)])), 50, 'six unpaid in a row end the search');
});

test('a payment spends from several addresses, each input signed by its own keys; change goes to a fresh address', () => {
    const utxos = coinsAt([at(0), at(1), at(2)]);
    const tx = createTransaction(payee, 120, seed, utxos, []);
    assert.equal(tx.txIns.length, 3);
    assert.equal(new Set(tx.txIns.map((txIn) => (txIn.witness as any).pqPub)).size, 3);
    assert.deepEqual(tx.txOuts.map((o) => [o.address, o.amount]), [[payee, 120], [at(3), 30]]);
    assert.equal(validateTransaction(tx, utxos), true);
});

test('change never goes to an address paid before, even when its coins are all spent', () => {
    const utxos = coinsAt([at(2)]);
    const tx = createTransaction(payee, 10, seed, utxos, [], false, 0, paidSet([at(0), at(1), at(2)]));
    assert.equal(tx.txOuts[1].address, at(3));
    // A payment to the wallet's own next address: the change takes the one after.
    const toSelf = createTransaction(at(3), 10, seed, utxos, [], false, 0, paidSet([at(0), at(1), at(2)]));
    assert.deepEqual(toSelf.txOuts.map((o) => o.address), [at(3), at(4)]);
});

test("all of an address's coins are spent together, so none stays behind its revealed keys", () => {
    const utxos = coinsAt([at(0), at(0), at(0), at(1)], 20);
    const tx = createTransaction(payee, 10, seed, utxos, []);
    assert.equal(tx.txIns.length, 3, 'one coin would do, but address 0 is emptied');
    assert.equal(tx.txOuts[1].amount, 50);
    assert.equal(validateTransaction(tx, utxos), true);
});

test('an address with more coins than one transaction holds gives only as many as needed', () => {
    const utxos = coinsAt(Array(20).fill(at(0)), 10);
    assert.equal(createTransaction(payee, 25, seed, utxos, []).txIns.length, 3);
    assert.equal(createTransaction(payee, 120, seed, utxos, []).txIns.length, 12);
    assert.throws(() => createTransaction(payee, 121, seed, utxos, []), /not enough coins in 12 inputs/);
    assert.throws(() => createTransaction(payee, 201, seed, utxos, []), /not enough coins: required 201, available 200/);
});

test('many coins: a payment also spends further whole addresses, up to 12 inputs, merged into its change', () => {
    assert.equal(CONSOLIDATE_ABOVE, 8);
    const eight = coinsAt([...Array(8).keys()].map(at), 10);
    assert.equal(createTransaction(payee, 5, seed, eight, []).txIns.length, 1, '8 coins: only what the payment needs');
    const many = coinsAt([...Array(15).keys()].map(at), 10);
    const tx = createTransaction(payee, 5, seed, many, [], false, 1);
    assert.deepEqual(tx.txIns.map((i) => i.txOutId), many.slice(0, 12).map((u) => u.txOutId), 'the oldest 12: as many as fit');
    assert.deepEqual(tx.txOuts.map((o) => o.amount), [5, 120 - 5 - 1]);
    assert.ok(getTxSize(tx) <= MAX_TX_BYTES);
    assert.equal(validateTransaction(tx, many), true);
});

test('createConsolidation merges the oldest hot coins, up to 12, into one at a fresh address, less the fee', () => {
    assert.equal(createConsolidation(seed, coinsAt([...Array(8).keys()].map(at), 10), [], 1), null, '8 coins: nothing to do');
    const many = coinsAt([...Array(15).keys()].map(at), 10);
    const tx = createConsolidation(seed, many, [], 1);
    assert.ok(tx);
    assert.equal(tx.txIns.length, 12);
    assert.deepEqual(tx.txOuts.map((o) => [o.address, o.amount]), [[at(15), 119]], 'one coin, at the first fresh address');
    assert.equal(validateTransaction(tx, many), true);
    assert.equal(createConsolidation(seed, many, [tx], 1), null, 'the 3 coins the pool leaves are few');
    assert.equal(createConsolidation(seed, coinsAt([...Array(9).keys()].map(at), 1), [], 9), null, 'worth no more than the fee');
});

test('coins a pool transaction already spends are left alone; its change address is taken', () => {
    const utxos = coinsAt([at(0), at(1)]);
    const first = createTransaction(payee, 10, seed, utxos, []);
    assert.equal(first.txOuts[1].address, at(2));
    const pool: Transaction[] = [first];
    const second = createTransaction(payee, 10, seed, utxos, pool);
    assert.equal(second.txIns[0].txOutId, utxos[1].txOutId);
    assert.equal(second.txOuts[1].address, at(3), 'not the pool transaction\'s change address');
});

test('accounts: account 0 is the wallet seed itself; the others are seeds of their own, unlike any address\'s', () => {
    const seed = newSeed();
    assert.equal(accountSeed(seed, 0), seed, 'a wallet from before accounts is its account 0');
    assert.match(accountSeed(seed, 1), /^[0-9a-f]{64}$/);
    assert.equal(accountSeed(seed, 1), accountSeed(seed, 1));
    assert.notEqual(accountSeed(seed, 1), accountSeed(seed, 2));
    assert.notEqual(accountSeed(seed, 1), childSeed(seed, 1), 'another domain than the addresses');
    assert.notEqual(accountSeed(newSeed(), 1), accountSeed(seed, 1));
    assert.throws(() => accountSeed(seed, -1), /u32/);
    assert.throws(() => accountSeed(seed, 2 ** 32), /u32/);
});

