// The binary encoding (src/encoding.ts): exact round trips, one encoding per value, and strict decoding of untrusted
// bytes (an error, never a crash or a second spelling).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import { bytesToHex } from '@noble/hashes/utils.js';
import { coldAddressFromSeed, newSeed } from '../src/crypto.js';
import { Block, calculateHash, getLatestBlock } from '../src/blockchain.js';
import {
    decodeAnnouncement, decodeBlock, decodeBlocks, decodeHeaders, decodeTransaction, decodeTransactions, encodeAnnouncement,
    encodeBlock, encodeBlocks, encodeHeaders, encodeTransaction, encodeTransactions, transactionsHash,
} from '../src/encoding.js';
import { getAddressFromSeed, getCoinbaseTransaction, processTransactions, Transaction, UnspentTxOut } from '../src/transaction.js';
import { createTransaction } from '../src/wallet.js';

const seed = newSeed(), addr = getAddressFromSeed(seed), cold = coldAddressFromSeed(seed);
const receiver = getAddressFromSeed(newSeed());
let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 3; h++) { utxos = processTransactions([getCoinbaseTransaction(addr, h)], utxos, h); }
utxos = processTransactions([getCoinbaseTransaction(cold, 4)], utxos, 4);

const coinbase = getCoinbaseTransaction(addr, 7, 12);
const hot = createTransaction(receiver, 120, seed, utxos.filter((u) => u.address === addr), []); // 3 inputs, change
const coldTx = createTransaction(receiver, 49, seed, utxos.filter((u) => u.address === cold), [], true);
const json = (x: unknown) => JSON.parse(JSON.stringify(x));

test('transactions round-trip exactly, id included (recomputed, not sent)', () => {
    for (const tx of [coinbase, hot, coldTx]) {
        assert.deepEqual(decodeTransaction(encodeTransaction(tx)), json(tx));
    }
});

test('sizes follow from the fixed-width layout', () => {
    assert.equal(encodeTransaction(coinbase).length, 4 + (32 + 4 + 1) + 4 + (33 + 8)); // 86
    assert.equal(encodeTransaction(hot).length, 8 + 3 * (37 + 33 + 1952 + 64 + 3309) + 2 * 41);
    assert.equal(encodeTransaction(coldTx).length, 8 + (37 + 32 + 7856) + 2 * 41); // payment + change
    const jsonBytes = Buffer.byteLength(JSON.stringify(hot));
    assert.ok(encodeTransaction(hot).length < 0.51 * jsonBytes, 'half of hex JSON, or less');
});

test('blocks round-trip, and decoding recomputes the hash that calculateHash gives', () => {
    const prev = getLatestBlock(), ts = 1800000000, data = [coinbase, hot, coldTx];
    const block = new Block(1, calculateHash(1, prev.hash, ts, data, 3, 42), prev.hash, ts, data, 3, 42);
    const bytes = encodeBlock(block);
    assert.equal(bytes.length, 60 + data.reduce((n, tx) => n + encodeTransaction(tx).length, 0));
    assert.deepEqual(decodeBlock(bytes), json(block));
    assert.deepEqual(decodeBlocks(encodeBlocks([block, prev])), json([block, prev]));
    assert.deepEqual(decodeTransactions(encodeTransactions(data)), json(data));
    // The hash isn't in the bytes: a block that claims another one simply gets its real hash back.
    assert.deepEqual(encodeBlock({ ...block, hash: 'ff'.repeat(32) }), bytes);
});

test('anything without an exact encoding is refused, with the field named', () => {
    const cases: [string, (t: Transaction) => void, RegExp][] = [
        ['uppercase hex', (t) => { (t.txIns[0].witness as any).ecSig = (t.txIns[0].witness as any).ecSig.toUpperCase(); }, /ecSig/],
        ['short txOutId', (t) => { t.txIns[0].txOutId = t.txIns[0].txOutId.slice(2); }, /txIns\[0\]\.txOutId/],
        ['txOutIndex too big', (t) => { t.txIns[0].txOutIndex = 2 ** 32; }, /txOutIndex/],
        ['fractional amount', (t) => { t.txOuts[0].amount = 1.5; }, /txOuts\[0\]\.amount/],
        ['negative amount', (t) => { t.txOuts[0].amount = -1; }, /amount/],
        ['unsafe amount', (t) => { t.txOuts[0].amount = 2 ** 53; }, /amount/],
        ['short address', (t) => { t.txOuts[1].address = t.txOuts[1].address.slice(2); }, /txOuts\[1\]\.address/],
        ['missing witness', (t) => { delete (t.txIns[1] as any).witness; }, /txIns\[1\]\.witness/],
        ['unknown witness', (t) => { (t.txIns[2] as any).witness = { sig: 'ab' }; }, /txIns\[2\]\.witness/],
        ['txIns not a list', (t) => { (t as any).txIns = {}; }, /txIns/],
    ];
    for (const [name, change, field] of cases) {
        const t = _.cloneDeep(hot);
        change(t);
        assert.throws(() => encodeTransaction(t), field, name);
    }
    for (const f of ['ecPub', 'pqPub', 'ecSig', 'pqSig']) {
        for (const delta of ['', '00']) {
            const t = _.cloneDeep(hot), w = t.txIns[0].witness as any;
            w[f] = delta === '' ? w[f].slice(2) : w[f] + delta; // one byte short, one byte long
            assert.throws(() => encodeTransaction(t), new RegExp(f), `${f} ${delta ? '+1' : '-1'} byte`);
        }
    }
    for (const garbage of [null, undefined, 1, 'tx', [], {}]) {
        assert.throws(() => encodeTransaction(garbage), Error);
    }
});

test('decoding refuses truncated data, trailing bytes, unknown witness types and unsafe amounts', () => {
    const bytes = encodeTransaction(hot);
    for (const n of [0, 1, 3, 4, 40, 100, bytes.length - 1]) {
        assert.throws(() => decodeTransaction(bytes.subarray(0, n)), /unexpected end/, `first ${n} bytes`);
    }
    assert.throws(() => decodeTransaction(Uint8Array.from([...bytes, 0])), /1 trailing bytes/);
    const badType = bytes.slice();
    badType[4 + 36] = 9; // the first input's witness type
    assert.throws(() => decodeTransaction(badType), /unknown witness type 9/);
    const bigAmount = encodeTransaction(coinbase).slice();
    bigAmount.fill(0xff, bigAmount.length - 8); // the amount: 2^64 - 1
    assert.throws(() => decodeTransaction(bigAmount), /safe integer/);
    // A count of 4 billion inputs with nothing behind it: an error at once, not an allocation.
    assert.throws(() => decodeTransactions(Uint8Array.of(0xff, 0xff, 0xff, 0xff)), /unexpected end/);
});

test('random corruption either fails to decode or decodes to something that encodes back to the same bytes', () => {
    const bytes = encodeTransactions([coinbase, hot]);
    let decoded = 0;
    for (let i = 0; i < 300; i++) {
        const mutated = bytes.slice();
        for (let k = 0; k < 1 + (i % 3); k++) { mutated[Math.floor(Math.random() * mutated.length)] = Math.floor(Math.random() * 256); }
        let txs;
        try {
            txs = decodeTransactions(mutated);
        } catch (e) {
            assert.ok(e instanceof Error);
            continue;
        }
        decoded++;
        assert.equal(bytesToHex(encodeTransactions(txs)), bytesToHex(mutated), 'one encoding per value');
    }
    assert.ok(decoded > 0, 'most single-byte changes hit a key or signature and still decode');
});

test('a header is the 88 bytes the block hash covers: its hash is the block hash', () => {
    const prev = getLatestBlock(), ts = 1800000000, data = [coinbase, hot];
    const block = new Block(1, calculateHash(1, prev.hash, ts, data, 3, 42), prev.hash, ts, data, 3, 42);
    const bytes = encodeHeaders([block, prev]);
    assert.equal(bytes.length, 4 + 2 * 88);
    const [header] = decodeHeaders(bytes);
    assert.deepEqual(header, { index: 1, hash: block.hash, previousHash: prev.hash, timestamp: ts,
        dataHash: transactionsHash(data), difficulty: 3, nonce: 42 });
    assert.throws(() => decodeHeaders(bytes.subarray(0, bytes.length - 1)), /unexpected end/);
});

test('an announcement carries the chain work in as few bytes as it takes, one encoding per value', () => {
    const tip = getLatestBlock();
    for (const work of [0n, 1n, 255n, 256n, (1n << 300n) + 7n]) {
        const decoded = decodeAnnouncement(encodeAnnouncement(work, [tip]));
        assert.equal(decoded.work, work);
        assert.equal(decoded.blocks[0].hash, tip.hash);
    }
    assert.equal(encodeAnnouncement(256n, [])[0], 2, 'two bytes for 256');
    assert.throws(() => decodeAnnouncement(Uint8Array.of(2, 0, 1, 0, 0, 0, 0)), /leading zero/);
    assert.throws(() => decodeAnnouncement(Uint8Array.of(65, ...new Uint8Array(65).fill(1), 0, 0, 0, 0)), /over 64 bytes/);
    assert.throws(() => encodeAnnouncement(-1n, []), /non-negative/);
});

