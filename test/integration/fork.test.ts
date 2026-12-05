// Integration: a peer that serves a fork near our tip is synced from the fork point, not from genesis.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Block, calculateHash, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import { get, makeNode, post, startNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-fork-'));
const A = makeNode('A', 3601, 6601, dir);
const miner = addressFromSeed(newSeed());

after(() => {
    A.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

// Mine the next block on `chain` the way a node would: coinbase only, at the difficulty the chain requires.
const mineOn = (chain: Block[]): Block => {
    const prev = chain[chain.length - 1], index = prev.index + 1, difficulty = getDifficulty(chain);
    const ts = Math.round(Date.now() / 1000), data = [getCoinbaseTransaction(miner, index)];
    for (let nonce = 0; ; nonce++) {
        const hash = calculateHash(index, prev.hash, ts, data, difficulty, nonce);
        if (hexToBinary(hash).startsWith('0'.repeat(difficulty))) {
            return new Block(index, hash, prev.hash, ts, data, difficulty, nonce);
        }
    }
};

test('a fork near the tip is downloaded from the fork point, not from genesis', async () => {
    await startNode(A);
    for (let i = 0; i < 12; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const chainA: Block[] = await get(A, '/blocks'); // blocks 0..12

    // The peer's chain shares blocks 0..10 with A, then has 4 blocks of its own (A has 2): heavier.
    const fork = 10;
    const alt: Block[] = chainA.slice(0, fork + 1);
    while (alt.length < chainA.length + 2) { alt.push(mineOn(alt)); }

    // The peer answers QUERY_BLOCKS like a node: from the block after the first locator entry it holds.
    const ws = new WebSocket(`ws://localhost:${A.p2p}`);
    const queries: any[] = [];
    ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type !== 5) { return; }
        const q = JSON.parse(m.data);
        queries.push(q);
        const hit = q.locator?.find((e: any) => alt[e.index]?.hash === e.hash);
        const from = q.locator ? (hit ? hit.index + 1 : alt.length) : q.from;
        ws.send(JSON.stringify({ type: 6, data: JSON.stringify(alt.slice(from)) }));
    });
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 2, data: JSON.stringify([alt[alt.length - 1]]) })); // announce the tip

    await waitFor('A switched to the heavier fork', async () => (await get(A, '/blocks')).length === alt.length);
    assert.deepEqual((await get(A, '/blocks')).map((b: Block) => b.hash), alt.map((b) => b.hash));

    const locator = queries[0].locator;
    assert.ok(Array.isArray(locator), 'the first query carries a locator');
    assert.deepEqual(locator[0], { index: 12, hash: chainA[12].hash }, 'locator starts at our tip');
    assert.equal(locator[locator.length - 1].index, 0, 'locator ends at genesis');
    assert.ok(locator.some((e: any) => e.index === fork), 'recent blocks are listed one by one');
    assert.equal(queries.length, 1, 'one batch: only the blocks after the fork point were requested');
    assert.match(A.log, /fork point with peer at block 10/);
    ws.close();
});
