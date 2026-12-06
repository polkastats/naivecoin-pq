// Integration: the log level is chosen when the node starts, with LOG_LEVEL or --log-level, globally or per module.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeNode, post, startNode, stopNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-logging-'));
const A = makeNode('A', 3191, 6191, dir);

after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

// Start A with this configuration, mine a block, and return what it logged.
const run = async (env: Record<string, string>, args: string[] = [], logsBlocks = true): Promise<string> => {
    await stopNode(A);
    A.log = '';
    A.env = env;
    A.args = args;
    await startNode(A);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    if (logsBlocks) {
        await waitFor('block logged', async () => /Mined new block/.test(A.log));
    }
    await stopNode(A);
    return A.log;
};
const levels = (log: string) => new Set([...log.matchAll(/^\S+ \S+ +(ERROR|WARN|INFO|DEBUG|TRACE) /gm)].map((m) => m[1]));

test('info, the default, tells an operator what happens, without the why', async () => {
    const log = await run({ LOG_LEVEL: '' });
    assert.match(log, /INFO node {4}Starting Naivecoin-PQ node/);
    assert.match(log, /INFO miner {3}Mined new block {2,}number=1 hash=\S+ txs=1 bytes=146 difficulty=0/);
    assert.deepEqual(levels(log), new Set(['INFO']));
});

test('--log-level on the command line wins over LOG_LEVEL', async () => {
    const log = await run({ LOG_LEVEL: 'debug' }, ['--log-level', 'warn'], false);
    assert.deepEqual(levels(log), new Set(), 'nothing worth a warning happened');
});

test('per-module levels', async () => {
    const log = await run({ LOG_LEVEL: 'warn,miner=info' });
    assert.match(log, /Mined new block/);
    assert.doesNotMatch(log, /HTTP admin API listening/, 'http stays at warn');
});

test('an unknown level falls back to info, and says so', async () => {
    const log = await run({ LOG_LEVEL: 'loud' });
    assert.match(log, /WARN node {4}Unknown log level, using info {2,}value=loud/);
    assert.match(log, /Mined new block/);
});
