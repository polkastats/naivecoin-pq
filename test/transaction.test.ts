import { test } from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import { addressFromSeed, childSeed, newSeed, signHybrid } from '../src/crypto.js';
import {
    getAddressFromSeed, getCoinbaseTransaction, getTransactionId, getTxFee, isValidAddress, processTransactions,
    signTxIn, Transaction, UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { createTransaction } from '../src/wallet.js';

const seedA = newSeed(), addrA = getAddressFromSeed(seedA);
const seedB = newSeed(), addrB = getAddressFromSeed(seedB);

// Block 1 pays 50 coins to A.
const coinbase1 = getCoinbaseTransaction(addrA, 1);
const utxos: UnspentTxOut[] = processTransactions([coinbase1], [], 1);
const tx: Transaction = createTransaction(addrB, 30, seedA, utxos, []);

const withWitness = (t: Transaction, patch: object): Transaction => {
    const c = _.cloneDeep(t);
    c.txIns[0].witness = { ...c.txIns[0].witness, ...patch };
    return c;
};

test('valid hybrid-signed transaction is accepted', () => {
    assert.ok(utxos);
    assert.equal(tx.txIns.length, 1);
    assert.equal(validateTransaction(tx, utxos), true);
});

test('block with coinbase + spending tx is processed; balances move, change to a fresh address', () => {
    const coinbase2 = getCoinbaseTransaction(addrB, 2);
    const next = processTransactions([coinbase2, tx], utxos, 2);
    assert.ok(next);
    const sum = (a: string) => next.filter((u) => u.address === a).reduce((s, u) => s + u.amount, 0);
    assert.equal(sum(addrA), 0, 'nothing is left behind the keys this spend revealed');
    assert.equal(sum(addressFromSeed(childSeed(seedA, 1))), 20, "the change is at A's next address");
    assert.equal(sum(addrB), 80);
});

test('coinbase transaction (no witness) is still valid via its special-case path', () => {
    assert.equal(coinbase1.txIns[0].witness, null);
    assert.notEqual(processTransactions([coinbase1], [], 1), null);
    assert.equal(processTransactions([coinbase1], [], 2), null); // wrong height
});

test('the coinbase input must spend the null outpoint (32 zero bytes)', () => {
    assert.equal(coinbase1.txIns[0].txOutId, '0'.repeat(64));
    for (const txOutId of ['', 'ab'.repeat(32)]) {
        const c = _.cloneDeep(coinbase1);
        c.txIns[0].txOutId = txOutId;
        c.id = getTransactionId(c);
        assert.equal(processTransactions([c], [], 1), null, `txOutId '${txOutId}'`);
    }
});

test('a transaction without an exact binary encoding is rejected, even if its signatures verify', () => {
    // The same bytes in uppercase hex: noble would verify them, but they are not the canonical spelling.
    assert.equal(validateTransaction(withWitness(tx, { pqSig: tx.txIns[0].witness.pqSig.toUpperCase() }), utxos), false);
    const t = _.cloneDeep(tx);
    t.txIns[0].txOutIndex = 2 ** 32; // no u32
    t.id = getTransactionId(t);
    assert.doesNotThrow(() => validateTransaction(t, utxos));
    assert.equal(validateTransaction(t, utxos), false);
});

test('ECDSA valid + ML-DSA invalid -> tx rejected', () => {
    const wrong = signHybrid(seedA, 'cd'.repeat(32));
    assert.equal(validateTransaction(withWitness(tx, { pqSig: wrong.pqSig }), utxos), false);
});

test('ML-DSA valid + ECDSA invalid -> tx rejected', () => {
    const wrong = signHybrid(seedA, 'cd'.repeat(32));
    assert.equal(validateTransaction(withWitness(tx, { ecSig: wrong.ecSig }), utxos), false);
});

test('valid signatures by keys that do not hash to the UTXO address -> rejected', () => {
    const t = _.cloneDeep(tx);
    t.txIns[0].witness = signHybrid(seedB, t.id); // B signs A's coins
    assert.equal(validateTransaction(t, utxos), false);
});

test('witness reused from another transaction -> rejected', () => {
    const other = createTransaction(addrB, 10, seedA, utxos, []);
    assert.notEqual(other.id, tx.id);
    const t = _.cloneDeep(other);
    t.txIns[0].witness = tx.txIns[0].witness;
    assert.equal(validateTransaction(t, utxos), false);
});

test('malformed witnesses are rejected without throwing', () => {
    const bad: unknown[] = [undefined, null, '', 'abcd', 42, [], {}, { ecPub: 1, pqPub: 2, ecSig: 3, pqSig: 4 }];
    for (const w of bad) {
        const t = _.cloneDeep(tx);
        (t.txIns[0] as any).witness = w;
        assert.doesNotThrow(() => validateTransaction(t, utxos));
        assert.equal(validateTransaction(t, utxos), false);
    }
    assert.equal(validateTransaction(withWitness(tx, { pqSig: tx.txIns[0].witness.pqSig + '00' }), utxos), false);
    assert.equal(validateTransaction(withWitness(tx, { ecPub: 'xy' + tx.txIns[0].witness.ecPub.slice(2) }), utxos), false);
});

test('garbage transactions are rejected without throwing', () => {
    for (const t of [null, undefined, 1, 'tx', {}, { id: 'x', txIns: 'no', txOuts: [] }]) {
        assert.doesNotThrow(() => validateTransaction(t as any, utxos));
        assert.equal(validateTransaction(t as any, utxos), false);
    }
});

test('changing an amount invalidates the tx (id no longer matches)', () => {
    const t = _.cloneDeep(tx);
    t.txOuts[0].amount = 31;
    assert.equal(validateTransaction(t, utxos), false);
});

test('signTxIn refuses a seed that does not own the referenced UTXO', () => {
    assert.throws(() => signTxIn(tx, 0, seedB, utxos));
});

test('tx id excludes the witness and keeps the original algorithm/encoding', () => {
    const t = _.cloneDeep(tx);
    t.txIns[0].witness = null;
    assert.equal(getTransactionId(t), tx.id);
    // Original naivecoin genesis tx: same id as the crypto-js implementation produced.
    const oldGenesis = {
        txIns: [{ witness: null, txOutId: '', txOutIndex: 0 }],
        txOuts: [{
            address: '04bfcab8722991ae774db48f934ca79cfb7dd991229153b9f732ba5334aafcd8e7266e47076996b55a14bf9913ee3145ce0cfc1372ada8ada74bd287450313534a',
            amount: 50,
        }],
        id: '',
    } as Transaction;
    assert.equal(getTransactionId(oldGenesis), 'e655f6a5f26dc9b4cac6e46f52336428287759cf81ef5ff10854f69d68f43fa3');
});

test('isValidAddress accepts only a known version byte + 64 lowercase hex characters', () => {
    assert.equal(isValidAddress(addrA), true);
    assert.equal(isValidAddress(addrA.toUpperCase()), false);
    assert.equal(isValidAddress(addrA.slice(1)), false);
    assert.equal(isValidAddress(addrA.slice(2)), false); // unversioned 64-hex format
    assert.equal(isValidAddress('ff' + addrA.slice(2)), false); // unknown version: coins would be unspendable
    assert.equal(isValidAddress('04' + 'ab'.repeat(64)), false); // original naivecoin public-key format
    assert.equal(isValidAddress(undefined as any), false);
});

test('outputs to an invalid address make the tx invalid', () => {
    const t = _.cloneDeep(tx);
    t.txOuts[0].address = '04' + 'ab'.repeat(64);
    t.id = getTransactionId(t);
    assert.equal(validateTransaction(t, utxos), false);
});

// Re-sign after editing outputs, so the amounts are the only thing wrong with the tx.
const resigned = (txOuts: { address: string, amount: number }[]): Transaction => {
    const t = _.cloneDeep(tx);
    t.txOuts = txOuts;
    t.id = getTransactionId(t);
    t.txIns[0].witness = signTxIn(t, 0, seedA, utxos);
    return t;
};

test('negative amounts cannot mint coins (50 in -> +1000 / -950 out)', () => {
    assert.equal(validateTransaction(resigned([{ address: addrA, amount: 1000 }, { address: addrB, amount: -950 }]), utxos), false);
});

test('zero and non-finite amounts are rejected; a re-signed honest integer split is accepted', () => {
    assert.equal(validateTransaction(resigned([{ address: addrA, amount: 50 }, { address: addrB, amount: 0 }]), utxos), false);
    assert.equal(validateTransaction(resigned([{ address: addrB, amount: NaN }]), utxos), false);
    assert.equal(validateTransaction(resigned([{ address: addrB, amount: Infinity }]), utxos), false);
    assert.equal(validateTransaction(resigned([{ address: addrA, amount: 25 }, { address: addrB, amount: 25 }]), utxos), true);
});

test('float rounding cannot create coins (50 in -> 50 + 5 x 3e-15 out)', () => {
    // 50 + 3e-15 === 50 in floating point, so these outputs "balance" the input with floats.
    const dust = Array.from({ length: 5 }, () => ({ address: addrB, amount: 3e-15 }));
    assert.equal(validateTransaction(resigned([{ address: addrA, amount: 50 }, ...dust]), utxos), false);
});

test('amounts must be safe integers in the smallest unit', () => {
    assert.equal(validateTransaction(resigned([{ address: addrA, amount: 49.5 }, { address: addrB, amount: 0.5 }]), utxos), false);
    assert.equal(validateTransaction(resigned([{ address: addrB, amount: 2 ** 53 }]), utxos), false);
    assert.equal(validateTransaction(resigned([{ address: addrB, amount: '50' as unknown as number }]), utxos), false);
});

test('the wallet refuses non-integer and non-positive amounts', () => {
    for (const bad of [0.1, 0, -5, NaN, '30']) {
        assert.throws(() => createTransaction(addrB, bad as number, seedA, utxos, []), /positive integer/);
    }
});

test('a tx spending the same output twice is rejected (block check alone let it into the pool)', () => {
    const t = _.cloneDeep(tx);
    t.txIns = [t.txIns[0], _.cloneDeep(t.txIns[0])];
    t.txOuts = [{ address: addrA, amount: 100 }];
    t.id = getTransactionId(t);
    t.txIns.forEach((txIn, i) => { txIn.witness = signTxIn(t, i, seedA, utxos); });
    assert.equal(validateTransaction(t, utxos), false);
    assert.equal(processTransactions([getCoinbaseTransaction(addrB, 2), t], utxos, 2), null);
});

test('a non-coinbase tx without inputs is rejected (free pool spam otherwise)', () => {
    const empty = { txIns: [], txOuts: [] } as unknown as Transaction;
    empty.id = getTransactionId(empty);
    assert.equal(validateTransaction(empty, utxos), false);
});

test('fees: outputs may pay less than the inputs; the coinbase claims exactly reward + fees', () => {
    const t = resigned([{ address: addrB, amount: 30 }, { address: addrA, amount: 15 }]); // 50 in, 45 out
    assert.equal(validateTransaction(t, utxos), true);
    assert.equal(getTxFee(t, utxos), 5);
    const block = (fees: number) => processTransactions([getCoinbaseTransaction(addrB, 2, fees), t], utxos, 2);
    assert.notEqual(block(5), null, 'coinbase of 55 = reward 50 + fee 5');
    assert.equal(block(6), null, 'claiming more than the fees would mint a coin');
    assert.equal(block(0), null, 'claiming less is refused too: the rule is exact');
    assert.equal(validateTransaction(resigned([{ address: addrB, amount: 51 }]), utxos), false, 'outputs over inputs');
});

test('the wallet pays a fee: the inputs cover amount + fee, the change is the rest', () => {
    const t = createTransaction(addrB, 30, seedA, utxos, [], false, 2);
    assert.deepEqual(t.txOuts.map((o) => o.amount), [30, 18]);
    assert.equal(getTxFee(t, utxos), 2);
    assert.equal(validateTransaction(t, utxos), true);
    for (const bad of [-1, 0.5, '1']) {
        assert.throws(() => createTransaction(addrB, 30, seedA, utxos, [], false, bad as number), /fee must be/);
    }
});
