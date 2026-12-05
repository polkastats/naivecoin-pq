// Integration: the testnet faucet pays newcomers, at most once per address and per client per interval, and says so
// when it has no free coins.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { UnspentTxOut } from '../../src/transaction.js';
import { createTransaction } from '../../src/wallet.js';
import { get, getRaw, makeNode, post, sleep, startNode, stopNode, TestNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-faucet-'));
const A = makeNode('A', 3161, 6161, dir);
const B = makeNode('B', 3163, 6163, dir);
A.env = { PUBLIC_HTTP_PORT: '3162', FAUCET_AMOUNT: '10', FAUCET_INTERVAL: '2', MIN_RELAY_FEE: '1' };
const P: TestNode = { ...A, name: 'A (public)', http: 3162 };
const newcomer = () => addressFromSeed(newSeed());
const coins = async (address: string) =>
    ((await get(A, `/address/${address}`)).unspentTxOuts as UnspentTxOut[]).map((u) => u.amount);

before(async () => { await startNode(A); await startNode(B); });
after(async () => {
    await stopNode(A);
    await stopNode(B);
    rmSync(dir, { recursive: true, force: true });
});

test('a node without FAUCET_AMOUNT has no faucet; one with it says how much it pays', async () => {
    assert.equal((await getRaw(B, '/faucet')).status, 404);
    assert.equal((await post(B, '/faucet', { address: newcomer() })).status, 404);
    assert.deepEqual(await get(P, '/faucet'), { amount: 10, intervalSeconds: 2 });
});

test('no coins yet: 503; then a payout, mined', async () => {
    const x = newcomer();
    const empty = await post(P, '/faucet', { address: x });
    assert.equal(empty.status, 503);
    assert.match(String(empty.body), /no free coins/);
    assert.equal((await post(P, '/faucet', { address: 'nope' })).status, 400);

    for (let i = 0; i < 2; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const paid = await post(P, '/faucet', { address: x });
    assert.equal(paid.status, 200, String(paid.body));
    assert.equal(paid.body.amount, 10);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.deepEqual(await coins(x), [10]);
});

test('at most one payout per address and per client per interval', async () => {
    await sleep(2100);
    const x = newcomer(), y = newcomer();
    assert.equal((await post(P, '/faucet', { address: x })).status, 200);
    const again = await post(P, '/faucet', { address: x });
    assert.equal(again.status, 429);
    assert.match(String(again.body), /this address got faucet coins recently/);
    const otherAddress = await post(P, '/faucet', { address: y });
    assert.equal(otherAddress.status, 429, 'same client, new address');
    assert.match(String(otherAddress.body), /you got faucet coins recently/);
    await sleep(2100);
    assert.equal((await post(P, '/faucet', { address: y })).status, 200, 'after the interval');
});

test('when every confirmed coin is already spent by a waiting payout, the faucet says so', async () => {
    // A holds 3 confirmed coinbases plus change; payouts waiting in the pool lock the outputs they spend.
    let status = 200;
    for (let i = 0; i < 8 && status === 200; i++) {
        await sleep(2100);
        status = (await post(P, '/faucet', { address: newcomer() })).status;
    }
    assert.equal(status, 503);
    assert.equal((await post(A, '/mineBlock')).status, 200, 'mining confirms the payouts');
    await sleep(2100);
    assert.equal((await post(P, '/faucet', { address: newcomer() })).status, 200, 'and frees coins again');
});

test('MIN_RELAY_FEE: fee-free transactions are refused, and the node pays the fee on its own payouts', async () => {
    assert.deepEqual(await get(P, '/fees'), { minRelayFee: 1 });
    const seed = newSeed(), mine = addressFromSeed(seed);
    await sleep(2100);
    assert.equal((await post(P, '/faucet', { address: mine })).status, 200, 'the faucet pays its fee itself');
    assert.equal((await post(A, '/mineBlock')).status, 200);
    const utxos: UnspentTxOut[] = (await get(A, `/address/${mine}`)).unspentTxOuts;

    const free = await post(P, '/transaction', createTransaction(newcomer(), 5, seed, utxos, [], false, 0));
    assert.equal(free.status, 400);
    assert.match(String(free.body), /fee 0 is below this node's minimum of 1/);
    const paying = await post(P, '/transaction', createTransaction(newcomer(), 5, seed, utxos, [], false, 1));
    assert.equal(paying.status, 200, String(paying.body));
});
