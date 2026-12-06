// Integration: a node moves coins to its SLH-DSA cold address (version 02) and spends them from there.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressFromSeed, childSeed, coldAddressFromSeed, newSeed } from '../../src/crypto.js';
import { UnspentTxOut } from '../../src/transaction.js';
import { get, makeNode, post, startNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-cold-'));
const A = makeNode('A', 3701, 6701, dir);
const payee = addressFromSeed(newSeed());

after(() => {
    A.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

test('coins move to the cold address and are spent from it with an SLH-DSA signature', async () => {
    await startNode(A);
    const { address, coldAddress } = await get(A, '/address');
    assert.equal(address, A.address);
    assert.equal(coldAddress, coldAddressFromSeed(A.seed));
    assert.match(coldAddress, /^02[0-9a-f]{64}$/);

    // Hot -> cold.
    assert.equal((await post(A, '/mineBlock')).status, 200);
    const toCold = await post(A, '/sendTransaction', { address: coldAddress, amount: 20 });
    assert.equal(toCold.status, 200, String(toCold.body));
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.deepEqual(await get(A, '/balance'), { balance: 50 - 20 + 50, coldBalance: 20 });

    // Cold -> payee, change to a fresh cold address.
    const fromCold = await post(A, '/sendTransaction', { address: payee, amount: 5, from: 'cold' });
    assert.equal(fromCold.status, 200, String(fromCold.body));
    assert.equal(fromCold.body.txIns[0].witness.slhSig.length, 7856 * 2);
    assert.equal(fromCold.body.txIns[0].witness.ecSig, undefined, 'no ECDSA or ML-DSA in a cold witness');
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.deepEqual(await get(A, '/balance'), { balance: 80 + 50, coldBalance: 15 });
    const payeeUtxos: UnspentTxOut[] = (await get(A, `/address/${payee}`)).unspentTxOuts;
    assert.deepEqual(payeeUtxos.map((u) => u.amount), [5]);

    const mine: UnspentTxOut[] = await get(A, '/myUnspentTransactionOutputs');
    const coldAt = (i: number) => coldAddressFromSeed(childSeed(A.seed, i));
    assert.ok(mine.some((u) => u.address === coldAt(1) && u.amount === 15), 'cold outputs are listed too');
    assert.ok(!mine.some((u) => u.address === coldAddress), 'nothing is left at the spent cold address');
    assert.equal((await get(A, '/address')).coldAddress, coldAt(2), 'cold addresses 0 and 1 are paid: the next is fresh');
    const bad = await post(A, '/sendTransaction', { address: payee, amount: 1, from: 'warm' });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body), /from must be "hot" or "cold"/);
});
