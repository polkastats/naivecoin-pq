import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes } from '@noble/hashes/utils.js';
import {
    HybridWitness, SIZES, addressFromSeed, addressOfWitness, checksumAddress, coldAddressFromSeed, keysFromSeed, newSeed, parseAddress, signCold, signHybrid, verifyHybrid, verifyWitness,
} from '../src/crypto.js';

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
  assert.match(address, /^01[0-9a-f]{64}$/);
});

test('address = version || SHA3-256(version || ecPub || pqPub), version 01 = hybrid', () => {
  const k = keysFromSeed(seed);
  const v = Uint8Array.of(0x01);
  assert.equal(address, '01' + bytesToHex(sha3_256(concatBytes(v, k.ecPub, k.pqPub))));
  // the version is part of the hash input, not just a prefix on the old address
  assert.notEqual(address.slice(2), bytesToHex(sha3_256(concatBytes(k.ecPub, k.pqPub))));
});

test('verifyWitness dispatches on the address version; unknown versions are invalid', () => {
  assert.equal(verifyWitness(address, txA, w), true);
  for (const v of ['00', '02', 'ff']) {
    assert.equal(verifyWitness(v + address.slice(2), txA, w), false, `version ${v}`);
  }
  assert.equal(verifyWitness(address.slice(2), txA, w), false, 'unversioned (old) address');
  assert.equal(verifyWitness(undefined as unknown as string, txA, w), false);
  assert.doesNotThrow(() => verifyWitness(address, txA, 'junk'));
  assert.equal(verifyWitness(address, txA, 'junk'), false);
});

test('addressOfWitness: the address an input spends from, as its public keys spell it; never throws', () => {
  assert.equal(addressOfWitness(w), address);
  assert.equal(addressOfWitness(signCold(seed, txA)), coldAddressFromSeed(seed));
  assert.equal(addressOfWitness(null), null, 'a coinbase');
  for (const bad of ['junk', {}, { ...w, ecPub: w.ecPub + '00' }, { ...w, pqPub: 'zz' }, { slhPub: 'ab' }, { slhPub: 7 }]) {
    assert.equal(addressOfWitness(bad), null, JSON.stringify(bad).slice(0, 40));
  }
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

test('checksummed addresses: the case of the letters carries a checksum, the hex stays the same', () => {
    const address = addressFromSeed(newSeed()), shown = checksumAddress(address);
    assert.equal(shown.toLowerCase(), address);
    assert.equal(shown.slice(0, 2), address.slice(0, 2), 'the version byte is digits');
    assert.match(shown, /[A-F]/);
    assert.match(shown, /[a-f]/);
    assert.equal(checksumAddress(shown), shown);
    // Lowercase (no checksum), uppercase (no checksum) and the checksummed form all spell the plain address.
    for (const input of [address, shown, address.toUpperCase(), `  ${shown}\n`]) {
        assert.equal(parseAddress(input), address, input);
    }
    // One letter in the wrong case: the checksum no longer matches.
    const at = [...shown].findIndex((c, i) => i > 1 && /[a-fA-F]/.test(c));
    const typo = shown.slice(0, at) + (shown[at] === shown[at].toUpperCase() ? shown[at].toLowerCase() : shown[at].toUpperCase()) + shown.slice(at + 1);
    assert.equal(parseAddress(typo), null);
    for (const bad of ['', 'nope', address.slice(0, 65), address + '0', '03' + address.slice(2), null, 42, { a: 1 }]) {
        assert.equal(parseAddress(bad), null, String(bad));
    }
});

