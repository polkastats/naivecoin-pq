// Integration: MINE=1 mines continuously without freezing the node, and peers follow its chain.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, makeNode, post, startNode, stopNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-miner-'));
const A = makeNode('A', 3121, 6121, dir);
const B = makeNode('B', 3122, 6122, dir);
A.env = { MINE: '1' };

after(async () => {
    await stopNode(A);
    await stopNode(B);
    rmSync(dir, { recursive: true, force: true });
});

const height = async (n: typeof A) => (await get(n, '/blocks')).length - 1;

test('a continuously mining node keeps answering, and a peer follows its chain', { timeout: 3 * 60 * 1000 }, async () => {
    await startNode(A);
    await waitFor('A mines on its own', async () => (await height(A)) >= 12, 60000, 300);
    assert.match(A.log, /mining continuously/);

    // The miner yields every ~20 ms, so requests are answered while it searches.
    let slowest = 0;
    for (let i = 0; i < 20; i++) {
        const t0 = Date.now();
        await get(A, '/balance');
        slowest = Math.max(slowest, Date.now() - t0);
    }
    assert.ok(slowest < 1000, `slowest HTTP answer while mining: ${slowest} ms`);

    // A peer joins and follows the growing chain; A's attempts restart on every new tip.
    await startNode(B);
    assert.equal((await post(B, '/addPeer', { peer: `ws://localhost:${A.p2p}` })).status, 200);
    await waitFor('B follows A', async () => {
        const [a, b] = await Promise.all([get(A, '/blocks'), get(B, '/blocks')]);
        return b.length > 12 && a.slice(0, b.length).every((block: { hash: string }, i: number) => block.hash === b[i].hash);
    }, 60000, 500);
    assert.ok((await get(A, '/balance')).balance >= 600, 'A earns the coinbase of every block it mines');
});
