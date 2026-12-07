// Integration: what the browser wallet needs from the node. Its pages and every module they import load over HTTP,
// and POST /transaction accepts transactions signed with a seed the node has never seen.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import _ from 'lodash';
import { addressFromSeed, childSeed, newSeed } from '../../src/crypto.js';
import { Transaction, UnspentTxOut } from '../../src/transaction.js';
import { createTransaction } from '../../src/wallet.js';
import { get, getRaw, makeNode, post, startNode } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-wallet-'));
const A = makeNode('A', 3801, 6801, dir);
const base = `http://localhost:${A.http}`;

before(() => startNode(A));
after(() => {
    A.proc?.kill();
    rmSync(dir, { recursive: true, force: true });
});

test('the wallet page and its whole module graph load over HTTP, through the import map', async () => {
    const page = await getRaw(A, '/wallet/');
    assert.equal(page.status, 200);
    assert.match(page.body, /Naivecoin-PQ wallet/);
    const importMap: Record<string, string> = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(page.body)![1]).imports;

    // Follow every static import the way a browser would, from app.js down to the last noble file.
    const resolve = (spec: string, from: string): string => {
        if (spec.startsWith('.') || spec.startsWith('/')) { return new URL(spec, base + from).pathname; }
        // As browsers do: an exact entry for the exact specifier, else the longest entry ending in "/" it starts with.
        if (importMap[spec] !== undefined) { return importMap[spec]; }
        const prefix = Object.keys(importMap).filter((p) => p.endsWith('/') && spec.startsWith(p)).sort((a, b) => b.length - a.length)[0];
        assert.ok(prefix, `bare import ${spec} (in ${from}) is not in the import map`);
        return importMap[prefix!] + spec.slice(prefix!.length);
    };
    const seen = new Set<string>(), queue = ['/wallet/app.js'];
    while (queue.length > 0) {
        const path = queue.shift()!;
        if (seen.has(path)) { continue; }
        seen.add(path);
        const res = await fetch(base + path);
        assert.equal(res.status, 200, path);
        assert.match(res.headers.get('content-type') ?? '', /javascript/, `${path} must be served as JavaScript`);
        const code = (await res.text()).replace(/\/\*[\s\S]*?\*\//g, ''); // examples in doc comments aren't imports
        for (const m of code.matchAll(/(?:^|[;\s])(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]|(?:^|[;\s])import\s*['"]([^'"]+)['"]/g)) {
            queue.push(resolve(m[1] ?? m[2], path));
        }
    }
    assert.ok(seen.has('/wallet/crypto.js'), 'the page uses the node\'s own crypto.js');
    assert.ok(seen.has('/wallet/keystore.js'), 'and its own wallet file code');
    assert.ok(seen.has('/vendor/@scure/bip39/wordlists/english.js'), 'the recovery phrase word list');
    assert.ok([...seen].some((p) => p.endsWith('/post-quantum/slh-dsa.js')), 'SLH-DSA is loaded for cold addresses');
    assert.ok(seen.size > 10, `module graph has ${seen.size} files`);
});

test('nothing outside the wallet and the noble packages is served', async () => {
    for (const path of ['/vendor/@noble/..%2f..%2fpackage.json', '/vendor/@noble/%2e%2e/%2e%2e/src/main.ts', '/wallet/..%2fsrc%2fmain.ts']) {
        const res = await getRaw(A, path);
        assert.notEqual(res.status, 200, path);
        assert.doesNotMatch(res.body, /naivecoin-pq|initHttpServer/, path);
    }
});

test('POST /transaction accepts a transaction signed elsewhere, and rejects tampered ones', async () => {
    const seed = newSeed(), mine = addressFromSeed(seed), payee = addressFromSeed(newSeed());
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await post(A, '/sendTransaction', { address: mine, amount: 20 })).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);

    // Signed with a seed the node doesn't have, like the browser wallet does.
    const utxos: UnspentTxOut[] = await get(A, '/unspentTransactionOutputs');
    const tx: Transaction = createTransaction(payee, 5, seed, utxos, []);
    const tampered = _.cloneDeep(tx);
    tampered.txOuts[0].amount = 6; // the id no longer matches the contents
    for (const bad of [tampered, {}, { id: 'x', txIns: [], txOuts: [] }]) {
        const res = await post(A, '/transaction', bad);
        assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 80));
    }
    // Fields the binary encoding doesn't have never reach the pool: it holds what every peer will see.
    const res = await post(A, '/transaction', { ...tx, memo: 'x'.repeat(1000) });
    assert.equal(res.status, 200, String(res.body));
    assert.deepEqual(res.body, { id: tx.id });
    assert.deepEqual(await get(A, '/transactionPool'), [JSON.parse(JSON.stringify(tx))]);

    assert.equal((await post(A, '/mineBlock')).status, 200);
    const amounts = async (a: string) => ((await get(A, `/address/${a}`)).unspentTxOuts as UnspentTxOut[]).map((u) => u.amount);
    assert.deepEqual(await amounts(payee), [5]);
    assert.deepEqual(await amounts(mine), [], 'nothing is left at the spent address');
    assert.deepEqual(await amounts(addressFromSeed(childSeed(seed, 1))), [15], 'the change is at the next address');
    assert.doesNotMatch(A.log, new RegExp(seed), 'the node never saw the seed');
});
