// Integration: the node's wallet pays each address once. Mined blocks, payments received and change each take a fresh
// address; one paid before is never handed out again, even once empty; the seed alone finds them all again.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { UnspentTxOut } from '../../src/transaction.js';
import { addressAt, get, makeNode, post, startNode, stopNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-addresses-'));
const A = makeNode('A', 3201, 6201, dir);
const B = makeNode('B', 3202, 6202, dir); // given A's seed later: the same wallet, restored on another node
const payee = addressFromSeed(newSeed());

after(async () => {
    await stopNode(A);
    await stopNode(B);
    rmSync(dir, { recursive: true, force: true });
});

const receive = async () => (await get(A, '/address')).address;

test('every mined block and every payment received takes a fresh address', async () => {
    await startNode(A);
    assert.equal(await receive(), A.address, 'address 0 is the seed\'s own');
    for (let i = 0; i < 3; i++) {
        assert.equal(await receive(), await receive(), 'the same address until it is paid');
        const block = (await post(A, '/mineBlock')).body;
        assert.equal(block.data[0].txOuts[0].address, addressAt(A, i));
    }
    assert.equal(await receive(), addressAt(A, 3));
    assert.deepEqual(await get(A, '/balance'), { balance: 150, coldBalance: 0 });

    // A payment spends the oldest address whole; the change takes the next fresh address, and so the block after
    // pays the one after that.
    const sent = (await post(A, '/sendTransaction', { address: payee, amount: 30 })).body;
    assert.deepEqual(sent.txOuts.map((o: { address: string }) => o.address), [payee, addressAt(A, 3)]);
    assert.equal(await receive(), addressAt(A, 4), 'the change in the pool took address 3');
    assert.equal((await post(A, '/mineBlock')).body.data[0].txOuts[0].address, addressAt(A, 4));
    const mine: UnspentTxOut[] = await get(A, '/myUnspentTransactionOutputs');
    assert.ok(!mine.some((u) => u.address === A.address), 'address 0 is empty now');
});

test('an address paid once is never handed out again, even empty, even after a restart', async () => {
    await stopNode(A);
    await startNode(A);
    assert.equal(await receive(), addressAt(A, 5));
    assert.deepEqual(await get(A, '/balance'), { balance: 170, coldBalance: 0 });
    assert.match(A.log, /Wallet ready +receive=\S+ cold=\S+ balance=170 coldBalance=0/);
});

test('derived addresses are cached next to the seed; a cache from another seed is replaced', async () => {
    const cache = A.seedFile + '.addresses';
    const lines = readFileSync(cache, 'utf8').trim().split('\n');
    assert.deepEqual(lines.filter((l) => l.startsWith('hot ')).slice(0, 6), [0, 1, 2, 3, 4, 5].map((i) => `hot ${addressAt(A, i)}`));
    assert.ok(lines.some((l) => /^cold 02[0-9a-f]{64}$/.test(l)));

    await stopNode(A);
    writeFileSync(cache, `hot ${addressFromSeed(newSeed())}\nhot ${payee}\n`);
    await startNode(A);
    assert.equal(await receive(), addressAt(A, 5));
    assert.deepEqual(await get(A, '/balance'), { balance: 170, coldBalance: 0 });
    assert.equal(readFileSync(cache, 'utf8').split('\n')[0], `hot ${A.address}`);
});

test('the seed alone finds the wallet again on another node', async () => {
    writeFileSync(B.seedFile, A.seed);
    await startNode(B);
    assert.equal((await post(B, '/addPeer', { peer: `ws://localhost:${A.p2p}` })).status, 200);
    await waitFor('B synced', async () => (await get(B, '/blocks')).length === (await get(A, '/blocks')).length);
    assert.deepEqual(await get(B, '/balance'), { balance: 170, coldBalance: 0 });
    assert.equal((await get(B, '/address')).address, addressAt(A, 5));
    await stopNode(B);
});

test('POST /addresses: whether each address was ever paid, and its unspent outputs', async () => {
    const res = await post(A, '/addresses', { addresses: [A.address, addressAt(A, 1), addressAt(A, 9)] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.addresses.map((a: any) => [a.address, a.used, a.unspentTxOuts.map((u: UnspentTxOut) => u.amount)]),
        [[A.address, true, []], [addressAt(A, 1), true, [50]], [addressAt(A, 9), false, []]]);
    for (const bad of [{}, { addresses: 'x' }, { addresses: ['nope'] }, { addresses: Array(101).fill(A.address) }]) {
        const r = await post(A, '/addresses', bad);
        assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 60));
        assert.match(String(r.body), /at most 100 valid addresses/);
    }
});
