import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import { Block, calculateHash, getDifficulty, getLatestBlock, isValidNewBlock } from '../src/blockchain.js';
import { getAddressFromSeed, getCoinbaseTransaction, Transaction } from '../src/transaction.js';
import { hexToBinary } from '../src/util.js';

const addr = getAddressFromSeed(newSeed());
const genesis = getLatestBlock();
const now = () => Math.round(Date.now() / 1000);

const mine = (data: Transaction[], difficulty: number, ts = now()): Block => {
    for (let nonce = 0; ; nonce++) {
        const hash = calculateHash(1, genesis.hash, ts, data, difficulty, nonce);
        if (hexToBinary(hash).startsWith('0'.repeat(difficulty))) {
            return new Block(1, hash, genesis.hash, ts, data, difficulty, nonce);
        }
    }
};

test('a block that really meets its claimed difficulty is accepted', () => {
    assert.equal(isValidNewBlock(mine([getCoinbaseTransaction(addr, 1)], 8), genesis), true);
});

test('a block whose hash does not meet its claimed difficulty is rejected', () => {
    const data = [getCoinbaseTransaction(addr, 1)];
    const ts = now();
    // Correct hash of the contents, but no work done: nonce 0 with a 40-bit claim.
    let nonce = 0, hash = calculateHash(1, genesis.hash, ts, data, 40, nonce);
    while (hexToBinary(hash).startsWith('0')) { hash = calculateHash(1, genesis.hash, ts, data, 40, ++nonce); }
    assert.equal(isValidNewBlock(new Block(1, hash, genesis.hash, ts, data, 40, nonce), genesis), false);
});

test('non-integer, negative or absurd difficulty / nonce are rejected without throwing', () => {
    const data = [getCoinbaseTransaction(addr, 1)];
    const ts = now();
    for (const [difficulty, nonce] of [[-1, 0], ['abc', 0], [1.5, 0], [NaN, 0], [257, 0], [0, -1], [0, 'x'], [0, 0.5]]) {
        const hash = calculateHash(1, genesis.hash, ts, data, difficulty as number, nonce as number);
        const b = new Block(1, hash, genesis.hash, ts, data, difficulty as number, nonce as number);
        assert.doesNotThrow(() => isValidNewBlock(b, genesis));
        assert.equal(isValidNewBlock(b, genesis), false, `difficulty=${difficulty} nonce=${nonce}`);
    }
});

test('block hash commits to the transactions: a relayer cannot swap the coinbase to itself', () => {
    const honest = mine([getCoinbaseTransaction(addr, 1)], 4);
    const thief = getAddressFromSeed(newSeed());
    const stolen = new Block(1, honest.hash, honest.previousHash, honest.timestamp,
        [getCoinbaseTransaction(thief, 1)], honest.difficulty, honest.nonce);
    assert.equal(isValidNewBlock(honest, genesis), true);
    assert.equal(isValidNewBlock(stolen, genesis), false);
});

test('genesis hash is the real hash of the genesis block', () => {
    assert.equal(genesis.index, 0);
    assert.equal(calculateHash(genesis.index, genesis.previousHash, genesis.timestamp, genesis.data,
        genesis.difficulty, genesis.nonce), genesis.hash);
});

// Blocks 1..10 after genesis; getDifficulty only looks at index, timestamp and difficulty.
const fakeChain = (difficulty: number, secondsBetweenBlocks: number): Block[] => [genesis].concat(
    Array.from({ length: 10 }, (_, i) =>
        new Block(i + 1, 'h', 'p', genesis.timestamp + (i + 1) * secondsBetweenBlocks, [], difficulty, 0)));

test('difficulty adjusts on the chain it is given (not the node\'s global chain)', () => {
    assert.equal(getDifficulty(fakeChain(3, 1)), 4);    // 10 blocks in 9 s: too fast -> harder
    assert.equal(getDifficulty(fakeChain(3, 10)), 3);   // on target
    assert.equal(getDifficulty(fakeChain(3, 100)), 2);  // too slow -> easier
});

test('difficulty never drops below 0 (slow manual mining at difficulty 0)', () => {
    assert.equal(getDifficulty(fakeChain(0, 100)), 0);
});
