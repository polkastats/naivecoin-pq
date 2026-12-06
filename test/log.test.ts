// The logger (src/log.ts): level specs, filtering per module, and the line format.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { configureLogging, formatLine, levelEnabled, parseLogLevel, short } from '../src/log.js';

after(() => configureLogging('info'));

test('a level spec is one level, optionally followed by per-module levels', () => {
    assert.deepEqual(parseLogLevel('debug'), { level: 3, modules: new Map() });
    assert.deepEqual(parseLogLevel('info,p2p=debug,sync=trace'), { level: 2, modules: new Map([['p2p', 3], ['sync', 4]]) });
    assert.deepEqual(parseLogLevel(' WARN , miner=Info '), { level: 1, modules: new Map([['miner', 2]]) });
    assert.deepEqual(parseLogLevel('p2p=debug'), { level: 2, modules: new Map([['p2p', 3]]) }, 'info for the rest');
    for (const bad of ['verbose', 'info,p2p=loud', 'info,nosuchmodule=debug', 'info,=debug']) {
        assert.equal(parseLogLevel(bad), null, bad);
    }
});

test('a module logs at its own level, or else at the global one', () => {
    configureLogging('warn,sync=trace');
    assert.equal(levelEnabled('chain', 'warn'), true);
    assert.equal(levelEnabled('chain', 'info'), false);
    assert.equal(levelEnabled('sync', 'trace'), true);
    configureLogging('nonsense'); // unknown: info, and a warning at startup
    assert.equal(levelEnabled('chain', 'info'), true);
    assert.equal(levelEnabled('chain', 'debug'), false);
});

test('a line is time, level, module, message, then key=value fields', () => {
    const at = new Date(2026, 11, 6, 9, 5, 7, 42);
    const line = formatLine(at, 'info', 'chain', 'Imported new block', { number: 215, hash: short('ab'.repeat(32)), txs: 1 });
    assert.match(line, /^2026-12-06 09:05:07\.042 {2}INFO chain {3}Imported new block {2,}number=215 hash=abababab…ababab txs=1$/);
    assert.equal(formatLine(at, 'warn', 'node', 'No fields'), '2026-12-06 09:05:07.042  WARN node    No fields');
});

test('field values stay one token each, and short', () => {
    const at = new Date(2026, 0, 1);
    const line = formatLine(at, 'debug', 'p2p', 'x', {
        reason: 'protocol version 2, we speak 3', err: new Error('boom'), obj: { a: 1 }, skip: undefined, long: 'y'.repeat(500),
    });
    assert.match(line, /reason="protocol version 2, we speak 3" err=boom obj="\{\\"a\\":1}" long=y{200}…$/);
    assert.doesNotMatch(line, /skip=/);
});
