import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import {
    Block, calculateHash, findBlock, followsChainRules, getDifficulty, getLatestBlock, isValidChain, isValidNewBlock,
    medianTimePast, spentOutputs, undoBlock,
} from '../src/blockchain.js';
import { createTransaction } from '../src/wallet.js';
import { getAddressFromSeed, getCoinbaseTransaction, isValidAddress, processTransactions, Transaction } from '../src/transaction.js';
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
        const hash = 'ab'.repeat(32); // most of these headers have no binary encoding, so no hash to compute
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

test('the genesis coinbase is valid and pays a current-format address', () => {
    assert.notEqual(processTransactions(genesis.data, [], 0), null);
    assert.equal(isValidAddress(genesis.data[0].txOuts[0].address), true);
});

// Blocks 1..10 after genesis; getDifficulty only looks at index, timestamp and difficulty.
const fakeChain = (difficulty: number, secondsBetweenBlocks: number): Block[] => [genesis].concat(
    Array.from({ length: 10 }, (_, i) =>
        new Block(i + 1, 'h', 'p', genesis.timestamp + (i + 1) * secondsBetweenBlocks, [], difficulty, 0)));

test('difficulty adjusts on the chain it is given (not the node\'s global chain)', () => {
    assert.equal(getDifficulty(fakeChain(5, 1)), 7);    // 10 blocks in 9 s: too fast -> harder
    assert.equal(getDifficulty(fakeChain(5, 10)), 5);   // on target
    assert.equal(getDifficulty(fakeChain(5, 100)), 3);  // too slow -> easier
});

// The interval measured is block 1 to block 10 (9 gaps, as upstream and as Bitcoin's off-by-one): 100 s expected.
const spanning = (seconds: number): Block[] => [genesis].concat(Array.from({ length: 10 }, (_, i) =>
    new Block(i + 1, 'h', 'p', genesis.timestamp + 1000 + Math.round(seconds * i / 9), [], 10, 0)));

test('the retarget is proportional to the timing error, in whole doublings, at most 4x either way', () => {
    const cases: [number, number][] = [
        [-5, 12], [0, 12], [12, 12], [24, 12], [25, 11], [49, 11], [50, 10], // too fast: +2, +1, then the dead band
        [100, 10], [200, 10], [201, 9], [400, 9], [401, 8], [5000, 8],        // too slow: -1, -2, never more
    ];
    for (const [seconds, expected] of cases) {
        assert.equal(getDifficulty(spanning(seconds)), expected, `10 blocks in ${seconds} s`);
    }
});

test('difficulty never drops below 0 (slow manual mining at difficulty 0)', () => {
    assert.equal(getDifficulty(fakeChain(0, 100)), 0);
});

// A real chain: genesis + n coinbase-only blocks, all at the same timestamp (i.e. "too fast").
const buildChain = (n: number, difficultyAt: (index: number) => number): Block[] => {
    const chain = [genesis], ts = now();
    for (let i = 1; i <= n; i++) {
        const prev = chain[i - 1], data = [getCoinbaseTransaction(addr, i)], d = difficultyAt(i);
        for (let nonce = 0; ; nonce++) {
            const hash = calculateHash(i, prev.hash, ts, data, d, nonce);
            if (hexToBinary(hash).startsWith('0'.repeat(d))) { chain.push(new Block(i, hash, prev.hash, ts, data, d, nonce)); break; }
        }
    }
    return chain;
};

test('every block must use the required difficulty, not a self-chosen one', () => {
    // 10 instant blocks -> block 11 must be mined at difficulty 2 (more than 4x too fast: the maximum step)
    assert.notEqual(isValidChain(buildChain(11, (i) => (i === 11 ? 2 : 0))), null);
    assert.equal(isValidChain(buildChain(11, () => 0)), null, 'under-claimed difficulty (free coinbase rewards)');
    assert.equal(isValidChain(buildChain(11, (i) => (i === 11 ? 1 : 0))), null, 'the old one-bit step');
    assert.equal(isValidChain(buildChain(2, (i) => (i === 2 ? 3 : 0))), null, 'claimed difficulty differs from required');
});

test('findBlock finds a block that passes validation', async () => {
    const block = await findBlock(1, genesis.hash, [getCoinbaseTransaction(addr, 1)], 6);
    assert.ok(block);
    assert.equal(isValidNewBlock(block, genesis), true);
});

test('mining yields to the event loop and gives up when the attempt goes stale', { timeout: 5000 }, async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    let stale = false;
    setTimeout(() => { stale = true; }, 150);
    const t0 = Date.now();
    const block = await findBlock(1, genesis.hash, [getCoinbaseTransaction(addr, 1)], 64, () => stale); // never found
    clearInterval(timer);
    assert.equal(block, null);
    assert.ok(Date.now() - t0 < 1000, 'stopped soon after the attempt went stale');
    assert.ok(ticks >= 3, `timers kept firing between 20 ms mining slices (${ticks}; a blocking loop gives 0)`);
});

test('undo data: applying a block and undoing it gives back the UTXO set from before', () => {
    const seedA = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(newSeed());
    const utxos1 = processTransactions([getCoinbaseTransaction(addrA, 1)], [], 1);
    const payment = createTransaction(addrB, 30, seedA, utxos1, []);
    const block2 = { data: [getCoinbaseTransaction(addrB, 2), payment] } as Block;
    const utxos2 = processTransactions(block2.data, utxos1, 2);
    assert.ok(utxos2);

    const spent = spentOutputs(block2, utxos1);
    assert.deepEqual(spent, utxos1, 'block 2 spends the coinbase of block 1');
    const key = (u: { txOutId: string, txOutIndex: number }) => `${u.txOutId}:${u.txOutIndex}`;
    const undone = undoBlock(block2, spent, utxos2);
    assert.deepEqual(undone.map(key).sort(), utxos1.map(key).sort());
    assert.deepEqual(undone.find((u) => u.address === addrA)?.amount, 50);
});

test('median time past: a block may not be older than the median of the last 11 blocks', () => {
    const chain = fakeChain(3, 10); // genesis + 10 blocks, 10 s apart
    const median = medianTimePast(chain);
    assert.equal(median, genesis.timestamp + 50, 'the 6th of 11 timestamps in order');
    const at = (timestamp: number) => new Block(11, 'h', 'p', timestamp, [], getDifficulty(chain), 0);
    assert.equal(followsChainRules(at(median - 1), chain), false, 'one second older than the median');
    assert.equal(followsChainRules(at(median), chain), true, 'at the median: allowed (one-second resolution)');
    assert.equal(followsChainRules(at(genesis.timestamp + 95), chain), true, 'older than its parent, newer than the median');
});

test('validating a whole chain gives the UTXO set that applying its blocks one by one gives, in the same order', () => {
    const seedA = newSeed(), seedB = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(seedB);
    const t0 = now() - 100;
    const chain: Block[] = [genesis];
    const next = (data: Transaction[]) => {
        const prev = chain.at(-1)!, index = prev.index + 1, ts = t0 + 10 * index, difficulty = getDifficulty(chain);
        let nonce = 0;
        while (!hexToBinary(calculateHash(index, prev.hash, ts, data, difficulty, nonce)).startsWith('0'.repeat(difficulty))) { nonce++; }
        chain.push(new Block(index, calculateHash(index, prev.hash, ts, data, difficulty, nonce), prev.hash, ts, data, difficulty, nonce));
    };
    let utxos = processTransactions(genesis.data, [], 0);
    const step = (data: Transaction[]) => { next(data); utxos = processTransactions(data, utxos, chain.length - 1); };
    step([getCoinbaseTransaction(addrA, 1)]);
    step([getCoinbaseTransaction(addrA, 2)]);
    step([getCoinbaseTransaction(addrB, 3), createTransaction(addrB, 70, seedA, utxos, [])]); // spends blocks 1 and 2
    step([getCoinbaseTransaction(addrA, 4), createTransaction(addrA, 100, seedB, utxos, [])]); // spends block 3's outputs
    assert.ok(utxos);
    assert.deepEqual(isValidChain(chain), utxos);

    // A block spending an output an earlier block already spent: the whole chain is invalid.
    const spent = chain[3].data[1].txIns[0];
    const replay = { ...chain[4].data[1], txIns: [spent] } as Transaction;
    next([getCoinbaseTransaction(addrB, 5), replay]);
    assert.equal(isValidChain(chain), null);
});

