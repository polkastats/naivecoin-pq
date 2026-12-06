// Cold (address version 02, SLH-DSA-SHA2-128s) addresses. Signing takes ~1 s, so signatures are made once and reused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import {
    addressFromSeed, childSeed, coldAddressFromSeed, COLD_SIZES, ColdWitness, newSeed, signCold, signHybrid, verifyWitness,
} from '../src/crypto.js';
import {
    getCoinbaseTransaction, processTransactions, signTxIn, UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { createTransaction } from '../src/wallet.js';

const seed = newSeed(), cold = coldAddressFromSeed(seed), hot = addressFromSeed(seed);
const txA = 'aa'.repeat(32), txB = 'bb'.repeat(32);
const w: ColdWitness = signCold(seed, txA);

test('cold address = 02 || SHA3-256(02 || slhPub), deterministic, distinct from the hot address', () => {
    assert.match(cold, /^02[0-9a-f]{64}$/);
    const v = Uint8Array.of(0x02);
    assert.equal(cold, '02' + bytesToHex(sha3_256(concatBytes(v, hexToBytes(w.slhPub)))));
    assert.equal(coldAddressFromSeed(seed), cold);
    assert.notEqual(coldAddressFromSeed(newSeed()), cold);
    assert.notEqual(cold.slice(2), hot.slice(2));
});

test('a cold witness has the exact SLH-DSA-SHA2-128s sizes and verifies', () => {
    assert.equal(w.slhPub.length, COLD_SIZES.slhPub * 2);
    assert.equal(w.slhSig.length, COLD_SIZES.slhSig * 2);
    assert.equal(verifyWitness(cold, txA, w), true);
});

test('cold witness: replayed, tampered or foreign -> rejected', () => {
    assert.equal(verifyWitness(cold, txB, w), false, 'signature for txA reused on txB');
    const flipped = w.slhSig.slice(0, 100) + (w.slhSig[100] === '0' ? '1' : '0') + w.slhSig.slice(101);
    assert.equal(verifyWitness(cold, txA, { ...w, slhSig: flipped }), false, 'one bit of the signature changed');
    assert.equal(verifyWitness(coldAddressFromSeed(newSeed()), txA, w), false, 'key does not hash to the address');
});

test('cross-version witnesses are rejected', () => {
    assert.equal(verifyWitness(cold, txA, signHybrid(seed, txA)), false, 'hybrid witness on a cold address');
    assert.equal(verifyWitness(hot, txA, w), false, 'cold witness on a hot address');
    assert.equal(verifyWitness('01' + cold.slice(2), txA, w), false, 'cold hash under the hybrid version');
});

test('malformed cold witnesses are rejected without throwing', () => {
    const cases: [string, unknown][] = [
        ['slhPub -1 byte', { ...w, slhPub: w.slhPub.slice(2) }],
        ['slhPub +1 byte', { ...w, slhPub: w.slhPub + '00' }],
        ['slhSig -1 byte', { ...w, slhSig: w.slhSig.slice(2) }],
        ['slhSig +1 byte', { ...w, slhSig: w.slhSig + '00' }],
        ['odd-length hex', { ...w, slhPub: w.slhPub + '0' }],
        ['non-hex', { ...w, slhSig: 'zz' + w.slhSig.slice(2) }],
        ['missing field', { slhPub: w.slhPub }],
        ['null', null],
    ];
    for (const [name, bad] of cases) {
        assert.doesNotThrow(() => verifyWitness(cold, txA, bad), name);
        assert.equal(verifyWitness(cold, txA, bad), false, name);
    }
});

test('the cold key is SLH-DSA-SHA2-128s: the library verifies our signature directly', () => {
    const msg = concatBytes(new TextEncoder().encode('naivecoin-pq-v1|'), hexToBytes(txA));
    assert.equal(slh_dsa_sha2_128s.verify(hexToBytes(w.slhSig), msg, hexToBytes(w.slhPub)), true);
});

// Block 1 pays 50 coins to the cold address.
const utxos: UnspentTxOut[] = processTransactions([getCoinbaseTransaction(cold, 1)], [], 1);
const addrB = addressFromSeed(newSeed());

test('spending from the cold address: SLH-DSA witness, change to a fresh cold address, valid', () => {
    const tx = createTransaction(addrB, 30, seed, utxos, [], true);
    assert.equal(typeof (tx.txIns[0].witness as ColdWitness).slhSig, 'string');
    assert.deepEqual(tx.txOuts.map((o) => [o.address, o.amount]), [[addrB, 30], [coldAddressFromSeed(childSeed(seed, 1)), 20]]);
    assert.equal(validateTransaction(tx, utxos), true);
});

test('the hot wallet does not spend cold coins, and a foreign seed cannot sign them', () => {
    assert.throws(() => createTransaction(addrB, 30, seed, utxos, []), /not enough coins/);
    const tx = createTransaction(addrB, 30, seed, utxos, [], true);
    assert.throws(() => signTxIn(tx, 0, newSeed(), utxos), /does not own/);
});
