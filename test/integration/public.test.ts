// Integration: the optional public HTTP API serves reads, the wallet and transaction submission to anyone, and
// none of the routes that spend, mine or reconfigure the node.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { UnspentTxOut } from '../../src/transaction.js';
import { createTransaction } from '../../src/wallet.js';
import { alive, get, getRaw, makeNode, post, startNode, stopNode, TestNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-public-'));
const A = makeNode('A', 3151, 6151, dir);
A.env = { PUBLIC_HTTP_PORT: '3152' };
const P: TestNode = { ...A, name: 'A (public)', http: 3152 }; // the same node, through its public port

before(() => startNode(A));
after(async () => {
    await stopNode(A);
    rmSync(dir, { recursive: true, force: true });
});

test('the public API serves chain reads, the wallet and transaction submission', async () => {
    assert.equal((await post(A, '/mineBlock')).status, 200);
    const seed = newSeed(), mine = addressFromSeed(seed);
    assert.equal((await post(A, '/sendTransaction', { address: mine, amount: 20 })).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    const genesis = (await get(A, '/blocks'))[0].hash;

    assert.equal((await getRaw(P, '/wallet/')).status, 200);
    assert.equal((await getRaw(P, '/wallet/crypto.js')).status, 200);
    assert.equal((await get(P, `/block/${genesis}`)).index, 0);
    const utxos: UnspentTxOut[] = (await get(P, `/address/${mine}`)).unspentTxOuts;
    assert.deepEqual(utxos.map((u) => u.amount), [20]);
    assert.deepEqual(await get(P, '/transactionPool'), []);

    const tx = createTransaction(addressFromSeed(newSeed()), 5, seed, utxos, []);
    const res = await post(P, '/transaction', tx);
    assert.equal(res.status, 200, String(res.body));
    assert.equal((await get(P, '/transactionPool')).length, 1);
});

test('the public API refuses every route that spends, mines, lists everything or reconfigures', async () => {
    const gets = ['/blocks', '/unspentTransactionOutputs', '/myUnspentTransactionOutputs', '/balance', '/address', '/peers'];
    for (const path of gets) {
        assert.equal((await getRaw(P, path)).status, 404, `GET ${path}`);
        assert.equal((await getRaw(A, path)).status, 200, `GET ${path} still works on the admin API`);
    }
    const posts: [string, unknown][] = [
        ['/mineBlock', {}], ['/mineRawBlock', { data: [] }], ['/mineTransaction', { address: 'x', amount: 1 }],
        ['/sendTransaction', { address: 'x', amount: 1 }], ['/addPeer', { peer: 'ws://localhost:1' }], ['/stop', {}],
    ];
    for (const [path, body] of posts) {
        const res = await post(P, path, body);
        assert.equal(res.status, 404, `POST ${path}`);
        assert.equal(res.body, 'not found');
    }
    assert.equal(await alive(A), true, 'POST /stop on the public API did nothing');
});

test('a public request carries at most one transaction: bigger bodies are refused', async () => {
    const res = await post(P, '/transaction', { pad: 'x'.repeat(200 * 1024) });
    assert.equal(res.status, 413);
});

test('the public API listens on every interface, the admin API on loopback only', async (t) => {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i!.family === 'IPv4' && !i!.internal);
    if (!lan) { t.skip('no non-loopback IPv4 interface on this machine'); return; }
    const publicRes = await fetch(`http://${lan.address}:${P.http}/transactionPool`);
    assert.equal(publicRes.status, 200);
    await assert.rejects(fetch(`http://${lan.address}:${A.http}/transactionPool`));
});
