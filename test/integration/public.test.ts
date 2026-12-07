// Integration: the optional public HTTP API serves reads, the wallet and transaction submission to anyone, and
// none of the routes that spend, mine or reconfigure the node.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressFromSeed, checksumAddress, newSeed } from '../../src/crypto.js';
import { UnspentTxOut } from '../../src/transaction.js';
import { createTransaction } from '../../src/wallet.js';
import { alive, bytes, get, getRaw, makeNode, post, startNode, stopNode, TestNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-public-'));
const A = makeNode('A', 3151, 6151, dir);
A.env = { PUBLIC_HTTP_PORT: '3152', TRUST_PROXY: 'loopback' }; // as if behind a reverse proxy on this machine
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
    assert.deepEqual((await get(P, `/address/${checksumAddress(mine)}`)).unspentTxOuts, utxos, 'checksummed, as a wallet shows it');
    assert.deepEqual(utxos.map((u) => u.amount), [20]);
    assert.deepEqual(await get(P, '/transactionPool'), []);

    const tx = createTransaction(addressFromSeed(newSeed()), 5, seed, utxos, []);
    const res = await post(P, '/transaction', tx);
    assert.equal(res.status, 200, String(res.body));
    const [waiting] = await get(P, '/transactionPool');
    assert.deepEqual(waiting.txIns, tx.txIns.map((i) => ({ txOutId: i.txOutId, txOutIndex: i.txOutIndex })), 'public: no witnesses');
    assert.ok((await get(A, '/transactionPool'))[0].txIns[0].witness, 'admin: the whole transaction');

    // A transaction says where it stands: waiting in the pool, then in a block, so many blocks deep.
    const pending = await get(P, `/transaction/${tx.id}`);
    assert.equal(pending.id, tx.id);
    assert.deepEqual([pending.block, pending.confirmations], [null, 0]);
    assert.ok(pending.txIns[0].witness, 'the whole transaction');
    assert.equal((await post(A, '/mineBlock')).status, 200);
    const tip = (await get(P, '/info')).tip;
    const mined = await get(P, `/transaction/${tx.id}`);
    assert.deepEqual([mined.block.hash, mined.confirmations], [tip, 1]);
    assert.equal(mined.block.index, (await get(P, `/block/${tip}`)).index);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await get(P, `/transaction/${tx.id}`)).confirmations, 2);
});

test('the public API refuses every route that spends, mines, lists everything or reconfigures', async () => {
    const gets = ['/unspentTransactionOutputs', '/myUnspentTransactionOutputs', '/balance', '/address', '/peers'];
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

// A DNS-rebinding page reaches 127.0.0.1 under its own hostname: the Host header gives it away.
const withHost = (port: number, host: string, method = 'GET', path = '/balance'): Promise<number> =>
    new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { Host: host } },
            (res) => { res.resume(); resolve(res.statusCode!); });
        req.on('error', reject);
        req.end();
    });

test('the admin API answers only for localhost names (no DNS rebinding); the public API for any', async () => {
    for (const host of ['localhost:3151', '127.0.0.1:3151', '[::1]:3151', 'LOCALHOST']) {
        assert.equal(await withHost(A.http, host), 200, host);
    }
    for (const host of ['evil.example:3151', 'localhost.evil.example', '127.0.0.1.evil.example']) {
        assert.equal(await withHost(A.http, host), 403, host);
    }
    assert.equal(await withHost(A.http, 'evil.example', 'POST', '/stop'), 403);
    assert.equal(await alive(A), true, 'a rebound POST /stop did nothing');
    assert.equal(await withHost(P.http, 'naivecoin.example', 'GET', '/transactionPool'), 200);
});

test('blocks come a page at a time, /info sums up the chain, and old explorer links lead to the wallet', async () => {
    for (let i = 0; i < 3; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const chain = await get(A, '/blocks'); // the admin API still has the whole chain
    const info = await get(P, '/info');
    assert.equal(info.height, chain.length - 1);
    assert.equal(info.tip, chain.at(-1).hash);
    assert.equal(info.genesis, chain[0].hash);
    assert.equal(typeof info.difficulty, 'number');
    assert.equal(info.syncing, false);

    assert.deepEqual((await get(P, '/blocks?from=0&limit=2')).map((b: { index: number }) => b.index), [0, 1]);
    assert.deepEqual((await get(A, '/blocks?from=1&limit=1')).map((b: { index: number }) => b.index), [1]);
    const latest = await get(P, '/blocks');
    assert.equal(latest.length, Math.min(20, chain.length), 'the public default is the latest 20');
    assert.equal(latest.at(-1).hash, info.tip);
    for (const bad of ['?from=-1', '?limit=0', '?limit=101', '?from=x', '?summary=yes']) {
        assert.equal((await getRaw(P, `/blocks${bad}`)).status, 400, bad);
    }
    // Summaries: the blocks without their transactions, with their count and size.
    const summaries = await get(P, '/blocks?from=0&limit=3&summary=1');
    assert.deepEqual(summaries, chain.slice(0, 3).map((b: any) => ({ index: b.index, hash: b.hash, previousHash: b.previousHash,
        timestamp: b.timestamp, difficulty: b.difficulty, nonce: b.nonce, txs: b.data.length, bytes: bytes(b) })));
    // The explorer is part of the wallet page: its old address, and a bare one, lead there (a browser keeps the
    // #fragment across the redirect, so /explorer/#tx/<id> still opens that transaction).
    for (const path of ['/', '/explorer/', '/explorer/app.js']) {
        const res = await getRaw(P, path);
        assert.equal(res.status, 302, path);
        assert.match(res.body, /\/wallet\//, path);
    }
    assert.equal((await getRaw(P, '/wallet/explorer.js')).status, 200);
});

// A request through a reverse proxy on this machine: from loopback, naming the client in X-Forwarded-For.
const viaProxy = (port: number, client: string, path = '/transactionPool'): Promise<number> =>
    new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, agent: false, headers: { 'X-Forwarded-For': client } },
            (res) => { res.resume(); resolve(res.statusCode!); });
        req.on('error', reject);
        req.end();
    });

test('behind a trusted proxy (TRUST_PROXY), each client is rate-limited by its own address, not the proxy\'s', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 70; i++) { codes.push(await viaProxy(P.http, '203.0.113.5')); }
    assert.ok(codes.slice(0, 60).every((c) => c === 200), 'the first 60 are served');
    assert.ok(codes.includes(429), 'one client over its limit is cut off, though it came from loopback');
    assert.equal(await viaProxy(P.http, '203.0.113.6'), 200, 'another client behind the same proxy is not');
    // The admin API trusts no proxy: the header changes nothing there.
    assert.equal(await viaProxy(A.http, '203.0.113.5'), 200);
    await waitFor('listening line names the trusted proxies', async () => /HTTP public API listening .*trustProxy=loopback/.test(A.log));
});

