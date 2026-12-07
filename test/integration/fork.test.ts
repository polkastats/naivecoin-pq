// Integration: a peer that serves a fork near our tip is synced from the fork point, not from genesis.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Block, calculateHash, getChainWork, getDifficulty } from '../../src/blockchain.js';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getCoinbaseTransaction } from '../../src/transaction.js';
import { hexToBinary } from '../../src/util.js';
import {
    announce, get, makeNode, post, QUERY_BLOCKS, QUERY_HEADERS, rawPeer, serveChain, sleep, startNode, stopNode, waitFor,
} from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-fork-'));
const A = makeNode('A', 3601, 6601, dir);
const B = makeNode('B', 3602, 6602, dir);
const C = makeNode('C', 3603, 6603, dir);
const miner = addressFromSeed(newSeed());

after(async () => {
    await stopNode(A);
    await stopNode(B);
    await stopNode(C);
    rmSync(dir, { recursive: true, force: true });
});

// Mine the next block on `chain` the way a node would: coinbase only, at the difficulty the chain requires.
const mineOn = (chain: Block[], ts = Math.round(Date.now() / 1000)): Block => {
    const prev = chain[chain.length - 1], index = prev.index + 1, difficulty = getDifficulty(chain);
    const data = [getCoinbaseTransaction(miner, index)];
    for (let nonce = 0; ; nonce++) {
        const hash = calculateHash(index, prev.hash, ts, data, difficulty, nonce);
        if (hexToBinary(hash).startsWith('0'.repeat(difficulty))) {
            return new Block(index, hash, prev.hash, ts, data, difficulty, nonce);
        }
    }
};

test('a fork near the tip is downloaded from the fork point, not from genesis', async () => {
    await startNode(A);
    for (let i = 0; i < 10; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    // Block 11 (soon abandoned) carries a payment, so undoing it must give A back the coins it spent.
    const payee = addressFromSeed(newSeed());
    assert.equal((await post(A, '/sendTransaction', { address: payee, amount: 7 })).status, 200);
    for (let i = 0; i < 2; i++) { assert.equal((await post(A, '/mineBlock')).status, 200); }
    const chainA: Block[] = await get(A, '/blocks'); // blocks 0..12
    assert.equal(chainA[11].data.length, 2);

    // The peer's chain shares blocks 0..10 with A, then has 4 blocks of its own (A has 2): heavier.
    const fork = 10;
    const alt: Block[] = chainA.slice(0, fork + 1);
    while (alt.length < chainA.length + 2) { alt.push(mineOn(alt)); }

    const ws = await rawPeer(A);
    const queries = serveChain(ws, () => alt);
    announce(ws, alt[alt.length - 1], getChainWork(alt)); // announce the tip, and the chain's true work

    await waitFor('A switched to the heavier fork', async () => (await get(A, '/blocks')).length === alt.length);
    assert.deepEqual((await get(A, '/blocks')).map((b: Block) => b.hash), alt.map((b) => b.hash));

    const locator = queries[0].locator;
    assert.ok(Array.isArray(locator), 'the first query carries a locator');
    assert.deepEqual(locator[0], { index: 12, hash: chainA[12].hash }, 'locator starts at our tip');
    assert.equal(locator[locator.length - 1].index, 0, 'locator ends at genesis');
    assert.ok(locator.some((e: any) => e.index === fork), 'recent blocks are listed one by one');
    assert.deepEqual(queries.map((q) => q.type), [QUERY_HEADERS, QUERY_BLOCKS], 'headers, then one batch of blocks');
    assert.equal(queries[1].from, fork + 1, 'only the blocks after the fork point were requested');
    assert.match(A.log, /Found the last block in common with the peer .*fork=10\b/);
    assert.match(A.log, /Switched to a heavier chain .*fork=10 .*validated=4\b/, 'only the blocks after the fork were validated');
    ws.close();

    // Rewinding with undo data must end where a full validation ends: a restart re-validates the stored chain from
    // genesis, so the UTXO set must come back identical.
    const key = (u: { txOutId: string, txOutIndex: number, address: string, amount: number }) =>
        `${u.txOutId}:${u.txOutIndex}:${u.address}:${u.amount}`;
    assert.equal((await get(A, `/address/${payee}`)).unspentTxOuts.length, 0, 'the abandoned payment is undone');
    // ... but not lost: it's back in the pool, and the next block confirms it on the new chain.
    const payment = chainA[11].data[1];
    assert.deepEqual((await get(A, '/transactionPool')).map((t: { id: string }) => t.id), [payment.id]);
    assert.match(A.log, /Returned transactions from abandoned blocks to the pool +count=1\b/);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.deepEqual((await get(A, `/address/${payee}`)).unspentTxOuts.map((u: { amount: number }) => u.amount), [7]);

    const before = (await get(A, '/unspentTransactionOutputs')).map(key).sort();
    await stopNode(A);
    await startNode(A);
    assert.deepEqual((await get(A, '/unspentTransactionOutputs')).map(key).sort(), before);
});

test('the chain with the most work wins, not the one with the most blocks', async () => {
    await startNode(B);
    const genesis: Block = (await get(B, '/blocks'))[0];
    const t0 = Math.round(Date.now() / 1000) - 300;
    // Longer: 14 blocks 20 s apart, slow enough that the retarget at block 10 keeps difficulty 0. Work 14.
    const longer: Block[] = [genesis];
    while (longer.length < 15) { longer.push(mineOn(longer, t0 + 20 * longer.length)); }
    // Heavier: 12 blocks, the first 10 in the same second, so the retarget doubles difficulty twice. Work 10 + 4 + 4.
    const heavier: Block[] = [genesis];
    while (heavier.length < 13) { heavier.push(mineOn(heavier, t0)); }
    assert.deepEqual(heavier.slice(11).map((b) => b.difficulty), [2, 2]);
    assert.ok(getChainWork(heavier) > getChainWork(longer) && heavier.length < longer.length);

    // A raw peer serving whichever chain `serving` is, like a node would.
    let serving = longer;
    const ws = await rawPeer(B);
    const queries = serveChain(ws, () => serving);
    const tipOfB = async () => (await get(B, '/blocks')).at(-1).hash;

    announce(ws, longer.at(-1), getChainWork(longer));
    await waitFor('B on the longer chain', async () => (await tipOfB()) === longer.at(-1)!.hash);

    // Fewer blocks, more work: B asks for it (upstream compared block numbers and never would) and switches.
    serving = heavier;
    announce(ws, heavier.at(-1), getChainWork(heavier));
    await waitFor('B on the heavier chain', async () => (await tipOfB()) === heavier.at(-1)!.hash);
    assert.equal((await get(B, '/blocks')).length, 13);
    await waitFor('switch logged', async () => /Switched to a heavier chain +fork=0 abandoned=14 validated=12 /.test(B.log));

    // More blocks, less work: not even asked for.
    serving = longer;
    const asked = queries.length;
    announce(ws, longer.at(-1), getChainWork(longer));
    await sleep(500);
    assert.equal(queries.length, asked);

    // Claiming more work than it has: B checks the headers, finds the chain lighter, and the peer pays for the lie.
    const before = queries.length;
    announce(ws, longer.at(-1), getChainWork(heavier) + 1n);
    await waitFor('liar penalized', async () => /Peer misbehaved .*reason="served less work than it claimed" points=50/.test(B.log));
    assert.equal(await tipOfB(), heavier.at(-1)!.hash);
    assert.deepEqual(queries.slice(before).map((q) => q.type), [QUERY_HEADERS], 'headers only: no block was requested');
    ws.close();
});

test('a cheap fork from genesis claiming more work: its headers are checked as they stream, and no block is requested', async () => {
    await startNode(C);
    for (let i = 0; i < 50; i++) { assert.equal((await post(C, '/mineBlock')).status, 200); } // difficulty climbs to 8
    const chainC: Block[] = await get(C, '/blocks');
    // 2,100 blocks at difficulty 0 (20 s apart: the retarget never raises it), work 2,101: more headers than one
    // RESPONSE_HEADERS holds, and less work than C's 50 blocks.
    const t0 = Math.round(Date.now() / 1000) - 2100 * 20 - 60;
    const cheap: Block[] = [chainC[0]];
    while (cheap.length <= 2100) { cheap.push(mineOn(cheap, t0 + 20 * cheap.length)); }
    assert.ok(getChainWork(cheap) < getChainWork(chainC), `${getChainWork(cheap)} vs ${getChainWork(chainC)}`);

    const ws = await rawPeer(C);
    const queries = serveChain(ws, () => cheap);
    announce(ws, cheap.at(-1)); // claims far more work than it has
    await waitFor('liar penalized', async () => /Peer misbehaved .*reason="served less work than it claimed" points=50/.test(C.log), 30000);
    assert.deepEqual(queries.map((q) => [q.type, q.from]), [[QUERY_HEADERS, undefined], [QUERY_HEADERS, 2001]]);
    assert.deepEqual((await get(C, '/blocks')).map((b: Block) => b.hash), chainC.map((b) => b.hash));
    ws.close();
});

