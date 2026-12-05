import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressFromSeed, HybridWitness, newSeed, signHybrid, SIZES, verifyHybrid } from '../src/crypto.js';

const seed = newSeed();
const address = addressFromSeed(seed);
const txA = 'aa'.repeat(32);
const txB = 'bb'.repeat(32);
const w = signHybrid(seed, txA);
const wOnB = signHybrid(seed, txB); // well-formed signatures by the same keys, over another message

test('witness fields have the exact expected sizes', () => {
  assert.equal(w.ecPub.length, SIZES.ecPub * 2);
  assert.equal(w.pqPub.length, SIZES.pqPub * 2);
  assert.equal(w.ecSig.length, SIZES.ecSig * 2);
  assert.equal(w.pqSig.length, SIZES.pqSig * 2);
  assert.match(address, /^[0-9a-f]{64}$/);
});

test('valid hybrid signature is accepted', () => {
  assert.equal(verifyHybrid(address, txA, w), true);
});

test('ECDSA valid + ML-DSA invalid is rejected', () => {
  assert.equal(verifyHybrid(address, txA, { ...w, pqSig: wOnB.pqSig }), false);
});

test('ML-DSA valid + ECDSA invalid is rejected', () => {
  assert.equal(verifyHybrid(address, txA, { ...w, ecSig: wOnB.ecSig }), false);
});

test('correct signatures but keys that do not hash to the address are rejected', () => {
  const other = addressFromSeed(newSeed());
  assert.equal(verifyHybrid(other, txA, w), false);
  // keys of another wallet, signatures of ours: address check fails first
  const w2 = signHybrid(newSeed(), txA);
  assert.equal(verifyHybrid(address, txA, { ...w, ecPub: w2.ecPub }), false);
  assert.equal(verifyHybrid(address, txA, { ...w, pqPub: w2.pqPub }), false);
});

test('signature for txId A reused on txId B is rejected', () => {
  assert.equal(verifyHybrid(address, txB, w), false);
});

for (const field of ['ecPub', 'pqPub', 'ecSig', 'pqSig'] as const) {
  test(`${field}: ±1 byte, non-hex, odd length, wrong type -> rejected without throwing`, () => {
    const bad: unknown[] = [
      w[field] + '00',            // +1 byte
      w[field].slice(0, -2),      // -1 byte
      'zz' + w[field].slice(2),   // non-hex
      w[field] + 'a',             // odd length
      '',
      undefined,
      12345,
    ];
    for (const v of bad) {
      const tampered = { ...w, [field]: v } as unknown as HybridWitness;
      assert.doesNotThrow(() => verifyHybrid(address, txA, tampered));
      assert.equal(verifyHybrid(address, txA, tampered), false);
    }
  });
}

test('garbage witness / txId does not throw', () => {
  assert.equal(verifyHybrid(address, txA, undefined as unknown as HybridWitness), false);
  assert.equal(verifyHybrid(address, txA, null as unknown as HybridWitness), false);
  assert.equal(verifyHybrid(address, 'not-hex', w), false);
});

test('same seed -> same address; different seeds -> different addresses', () => {
  assert.equal(addressFromSeed(seed), address);
  assert.notEqual(addressFromSeed(newSeed()), address);
});
