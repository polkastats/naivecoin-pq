// Integration: the chain survives a restart; a damaged chain file is set aside or repaired, never trusted.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, makeNode, post, startNode, stopNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-storage-'));
const A = makeNode('A', 3101, 6101, dir);
const blocksFile = join(A.dataDir, 'blocks.jsonl');

after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

const tip = async () => {
    const chain = await get(A, '/blocks');
    return { height: chain.length - 1, hash: chain[chain.length - 1].hash };
};

test('the chain survives a restart', async () => {
    await startNode(A);
    for (let i = 0; i < 3; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const before = await tip();
    assert.equal(before.height, 3);
    assert.equal(readFileSync(blocksFile, 'utf8').trim().split('\n').length, 4, 'genesis + 3 blocks on disk');

    await stopNode(A);
    await startNode(A);
    assert.deepEqual(await tip(), before);
    assert.equal((await get(A, '/balance')).balance, 150, 'the UTXO set is rebuilt from the stored chain');
    assert.match(A.log, /loaded 4 blocks from/);
});

test('a torn last line (crash while appending) is dropped; the rest loads', async () => {
    const before = await tip();
    await stopNode(A);
    appendFileSync(blocksFile, '{"index":4,"hash":"ab');
    await startNode(A);
    assert.deepEqual(await tip(), before);
    assert.match(A.log, /dropping incomplete last line/);
    assert.equal((await post(A, '/mineBlock')).status, 200, 'and the node keeps appending after it');
    assert.equal((await tip()).height, 4);
    const afterRepair = await tip();
    await stopNode(A);
    await startNode(A);
    assert.deepEqual(await tip(), afterRepair, 'the block mined after the repair survives the next restart');
});

test('a tampered chain file is set aside and the node starts from genesis', async () => {
    await stopNode(A);
    const lines = readFileSync(blocksFile, 'utf8').trim().split('\n');
    const block2 = JSON.parse(lines[2]);
    block2.data[0].txOuts[0].amount = 5000; // a bigger reward, without redoing the proof of work
    lines[2] = JSON.stringify(block2);
    writeFileSync(blocksFile, lines.join('\n') + '\n');

    await startNode(A);
    assert.equal((await tip()).height, 0);
    assert.match(A.log, /stored chain is invalid, moved to/);
    assert.ok(readdirSync(A.dataDir).some((f) => f.startsWith('blocks.jsonl.invalid-')), 'the damaged file is kept');
    assert.ok(existsSync(blocksFile));
    assert.equal(readFileSync(blocksFile, 'utf8').trim().split('\n').length, 1, 'a fresh file with genesis only');
});

test('garbage instead of a transaction in the stored chain is refused, not a crash', async () => {
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await stopNode(A);
    const lines = readFileSync(blocksFile, 'utf8').trim().split('\n');
    const block1 = JSON.parse(lines[1]);
    block1.data = [null];
    lines[1] = JSON.stringify(block1);
    writeFileSync(blocksFile, lines.join('\n') + '\n');

    await startNode(A);
    assert.equal((await tip()).height, 0);
    assert.equal(A.proc?.exitCode, null, 'still running');
});
