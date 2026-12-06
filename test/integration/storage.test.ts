// Integration: the chain survives a restart; a damaged chain file is set aside or repaired, never trusted.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeBlock, encodeBlock } from '../../src/encoding.js';
import { get, makeNode, post, startNode, stopNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-storage-'));
const A = makeNode('A', 3101, 6101, dir);
const blocksFile = join(A.dataDir, 'blocks.bin');

// blocks.bin: per block, its length (u32, big-endian) and its binary encoding.
const readRecords = (): Buffer[] => {
    const file = readFileSync(blocksFile), records: Buffer[] = [];
    for (let at = 0; at < file.length; at += 4 + file.readUInt32BE(at)) {
        records.push(file.subarray(at + 4, at + 4 + file.readUInt32BE(at)));
    }
    return records;
};
const writeRecords = (records: Uint8Array[]) => writeFileSync(blocksFile, Buffer.concat(records.map((r) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(r.length);
    return Buffer.concat([length, r]);
})));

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
    assert.equal(readRecords().length, 4, 'genesis + 3 blocks on disk');

    await stopNode(A);
    await startNode(A);
    assert.deepEqual(await tip(), before);
    assert.equal((await get(A, '/balance')).balance, 150, 'the UTXO set is rebuilt from the stored chain');
    assert.match(A.log, /Loaded chain from disk +number=3\b/);
});

test('a torn last record (crash while appending) is dropped; the rest loads', async () => {
    const before = await tip();
    await stopNode(A);
    appendFileSync(blocksFile, Buffer.of(0, 0, 0x15, 0x13, 0, 0, 0, 4, 0xab)); // "5,395 bytes follow", then a few
    await startNode(A);
    assert.deepEqual(await tip(), before);
    assert.match(A.log, /Dropped an unreadable end of the chain file .*bytes=9 reason="incomplete record"/);
    assert.equal((await post(A, '/mineBlock')).status, 200, 'and the node keeps appending after it');
    assert.equal((await tip()).height, 4);
    const afterRepair = await tip();
    await stopNode(A);
    await startNode(A);
    assert.deepEqual(await tip(), afterRepair, 'the block mined after the repair survives the next restart');
});

test('a tampered chain file is set aside and the node starts from genesis', async () => {
    await stopNode(A);
    const records = readRecords();
    const block2 = decodeBlock(records[2]);
    block2.data[0].txOuts[0].amount = 5000; // a bigger reward, without redoing the proof of work
    records[2] = Buffer.from(encodeBlock(block2));
    writeRecords(records);

    await startNode(A);
    assert.equal((await tip()).height, 0);
    assert.match(A.log, /Stored chain is invalid: set aside/);
    assert.ok(readdirSync(A.dataDir).some((f) => f.startsWith('blocks.bin.invalid-')), 'the damaged file is kept');
    assert.ok(existsSync(blocksFile));
    assert.equal(readRecords().length, 1, 'a fresh file with genesis only');
});

test('a record that does not decode ends the readable chain: the rest is dropped, not a crash', async () => {
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await stopNode(A);
    const records = readRecords();
    records[1] = Buffer.from(records[1]);
    records[1][56 + 4 + 4 + 36] = 9; // block 1: header 56, tx count 4, then its coinbase: input count 4, outpoint 36
    writeRecords(records);

    await startNode(A);
    assert.match(A.log, /Dropped an unreadable end of the chain file .*reason="unknown witness type 9"/);
    assert.equal((await tip()).height, 0);
    assert.equal(A.proc?.exitCode, null, 'still running');
    assert.equal(readRecords().length, 1, 'rewritten without the unreadable part');
});
