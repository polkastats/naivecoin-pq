// Integration: a node whose 32 inbound slots are all taken still lets a newcomer in. It drops the youngest connection
// of its largest address group, and never one of the oldest peers, nor one that recently brought a block it accepted.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Block, calculateHash, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import { announce, get, makeNode, RawPeer, rawPeer, startNode, stopNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-slots-'));
const A = makeNode('A', 3181, 6181, dir);

before(() => startNode(A));
after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

const greeted = (ws: RawPeer) => waitFor('greeted', async () => ws.messages.some((m) => m.type === 7));

// The next block on A's chain, mined properly: A accepts it, and the peer that brought it counts as useful.
const nextBlock = async (): Promise<Block> => {
    const chain: Block[] = await get(A, '/blocks');
    const prev = chain.at(-1)!, index = prev.index + 1, difficulty = getDifficulty(chain);
    const ts = Math.max(Math.round(Date.now() / 1000), prev.timestamp);
    const data = [getCoinbaseTransaction(addressFromSeed(newSeed()), index)];
    let nonce = 0;
    while (!hexToBinary(calculateHash(index, prev.hash, ts, data, difficulty, nonce)).startsWith('0'.repeat(difficulty))) { nonce++; }
    return new Block(index, calculateHash(index, prev.hash, ts, data, difficulty, nonce), prev.hash, ts, data, difficulty, nonce);
};

test('with every inbound slot taken, a newcomer gets in: the youngest unprotected peer makes room', async () => {
    const peers: RawPeer[] = [];
    for (let i = 0; i < 32; i++) {
        peers.push(await rawPeer(A));
        await greeted(peers[i]);
    }
    // The youngest peer brings a block A accepts: now it is protected.
    const block = await nextBlock();
    announce(peers[31], block);
    await waitFor('block imported', async () => (await get(A, '/blocks')).length === block.index + 1);

    const newcomer = await rawPeer(A);
    await greeted(newcomer);
    await waitFor('a peer dropped', async () => peers.some((p) => p.readyState === WebSocket.CLOSED));
    assert.deepEqual(peers.map((p, i) => [i, p.readyState]).filter(([, state]) => state !== WebSocket.OPEN),
        [[30, WebSocket.CLOSED]], 'only the youngest peer that brought nothing was dropped');
    await waitFor('eviction logged', async () => /Inbound slots full: dropped a peer to make room/.test(A.log));
    [...peers, newcomer].forEach((p) => p.close());
});
