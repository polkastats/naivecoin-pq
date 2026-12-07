// Browser test: a headless Chrome or Edge drives the real wallet page (wallet/) over the DevTools protocol.
// Run with `npm run test:browser`. Set CHROME_PATH to pick the browser; REQUIRE_BROWSER=1 fails instead of skipping
// when none is found (CI).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { addressFromSeed, childSeed, coldAddressFromSeed, newSeed } from '../../src/crypto.js';
import { Transaction, UnspentTxOut } from '../../src/transaction.js';
import { get, makeNode, post, sleep, startNode, waitFor } from '../integration/helpers.js';

const browserPath = [
    process.env.CHROME_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-browser-'));
const A = makeNode('A', 3901, 6901, dir);
A.env = { FAUCET_AMOUNT: '10' };
let browser: ChildProcess | undefined;
let cdp: WebSocket | undefined;

after(async () => {
    cdp?.close();
    browser?.kill();
    A.proc?.kill();
    await sleep(500); // let the browser release its profile directory
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// A minimal DevTools protocol client: one page, evaluate JavaScript in it, collect page errors.
const pageErrors: string[] = [];
const openPage = async (url: string) => {
    const profile = join(dir, 'profile');
    browser = spawn(browserPath!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let browserErr = '';
    browser.stderr!.on('data', (d) => { browserErr = (browserErr + d).slice(-2000); });
    const portFile = join(profile, 'DevToolsActivePort');
    try {
        // A cold start on a CI runner can take well over 10 s.
        await waitFor('browser DevTools port', async () => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n'), 30000);
    } catch (e) {
        throw Error(`${e.message}; browser exit code ${browser.exitCode}; stderr: ${browserErr || '(empty)'}`);
    }
    const [port, path] = readFileSync(portFile, 'utf8').split('\n');
    cdp = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise((resolve, reject) => { cdp!.once('open', resolve); cdp!.once('error', reject); });

    let nextId = 0;
    const pending = new Map<number, (m: any) => void>();
    cdp.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id !== undefined) { pending.get(m.id)?.(m); pending.delete(m.id); }
        if (m.method === 'Runtime.exceptionThrown') { pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text); }
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') { pageErrors.push(JSON.stringify(m.params.args)); }
    });
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (m) => (m.error ? reject(Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
        cdp!.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    return async (expression: string): Promise<any> => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) { throw Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); }
        return r.result.value;
    };
};

const amounts = async (address: string) =>
    ((await get(A, `/address/${address}`)).unspentTxOuts as UnspentTxOut[]).map((u) => u.amount).sort((a, b) => a - b);

test('the browser wallet creates keys, receives at fresh addresses, and pays from hot and cold ones', { timeout: 5 * 60 * 1000 }, async (t) => {
    if (!browserPath) {
        if (process.env.REQUIRE_BROWSER) { assert.fail('no Chrome or Edge found; set CHROME_PATH'); }
        t.skip('no Chrome or Edge found; set CHROME_PATH');
        return;
    }
    await startNode(A);
    const page = await openPage(`http://127.0.0.1:${A.http}/wallet/`);
    const text = (id: string) => page(`document.getElementById('${id}').textContent`);
    const send = async (receiver: string, amount: number, from: 'hot' | 'cold', fee = 0) => {
        await page(`(() => {
            const $ = (id) => document.getElementById(id);
            $('receiver').value = '${receiver}'; $('amount').value = '${amount}'; $('from').value = '${from}';
            $('fee').value = '${fee}';
            $('send-button').click();
        })()`);
        await waitFor(`payment of ${amount} from ${from}`, async () => (await page(`document.getElementById('status').className`)) !== '', 60000);
        assert.equal(await page(`document.getElementById('status').className`), 'good', await text('status'));
    };
    const refresh = async (hot: string, cold: string) => {
        await page(`document.getElementById('refresh').click()`);
        // Cold addresses take a while to derive in the page, longer on a CI runner.
        await waitFor(`balances ${hot}/${cold}`, async () => (await text('hot-balance')) === hot && (await text('cold-balance')) === cold, 30000);
    };

    // 1. Create a wallet: the page derives the same addresses the node's code would.
    await waitFor('setup shown', async () => (await page(`document.getElementById('setup')?.hidden === false`)) === true, 20000);
    await page(`document.getElementById('create').click()`);
    await waitFor('wallet ready', async () => (await page(`document.body.dataset.ready`)) === 'true', 30000);
    const seed: string = await page(`localStorage.getItem('naivecoin-pq-seed')`);
    const hot: string = await text('hot-address'), cold: string = await text('cold-address');
    assert.equal(hot, addressFromSeed(seed));
    assert.equal(cold, coldAddressFromSeed(seed));
    const hotAt = (i: number) => addressFromSeed(childSeed(seed, i));
    assert.equal(await page(`document.getElementById('insecure').hidden`), true, 'http://127.0.0.1 is a secure context');
    assert.equal(await text('origin'), `http://127.0.0.1:${A.http}`);
    // Copy: to the clipboard, or (where the page may not use it) selected for Ctrl+C.
    await page(`document.querySelector('[data-copy="hot-address"]').click()`);
    await waitFor('copied', async () => (await text('status')) !== '');
    assert.ok((await text('status')) === 'Copied.' || (await page('getSelection().toString()')) === hot, await text('status'));

    // 2. Receive 30 from the node.
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await post(A, '/sendTransaction', { address: hot, amount: 30 })).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('30', '0');
    assert.equal(await text('hot-address'), hotAt(1), 'paid once: the wallet offers its next address');

    // 3. Pay 7 from hot with a fee of 1; the node gets only the signed transaction.
    const payee = addressFromSeed(newSeed());
    await send(payee, 7, 'hot', 1);
    const pool: Transaction[] = await get(A, '/transactionPool');
    assert.equal(pool.length, 1);
    assert.equal(typeof (pool[0].txIns[0].witness as any).pqSig, 'string');
    assert.deepEqual(pool[0].txOuts.map((o) => [o.address, o.amount]), [[payee, 7], [hotAt(1), 22]], 'change to a fresh address');
    await waitFor('the change took address 1', async () => (await text('hot-address')) === hotAt(2));
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('22', '0');

    // 4. Move 10 to cold, then pay 4 from cold with an SLH-DSA signature made in the browser.
    await send(cold, 10, 'hot');
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('12', '10');
    await send(payee, 4, 'cold');
    const coldTx: Transaction = (await get(A, '/transactionPool'))[0];
    assert.equal((coldTx.txIns[0].witness as any).slhSig.length, 7856 * 2);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('12', '6');
    assert.deepEqual(await amounts(payee), [4, 7]);
    assert.deepEqual(await amounts(coldAddressFromSeed(childSeed(seed, 1))), [6], 'cold change to a fresh cold address');
    assert.equal(await text('cold-address'), coldAddressFromSeed(childSeed(seed, 2)));

    // 5. Bad input is caught in the page, before anything is signed.
    await page(`(() => { document.getElementById('receiver').value = 'nope'; document.getElementById('amount').value = '1';
        document.getElementById('send-button').click(); })()`);
    await waitFor('validation message', async () => /must be a 01/.test(await text('status')));

    // 6. The node runs a faucet, so the page offers it; the payout arrives once mined.
    assert.equal(await page(`document.getElementById('faucet-row').hidden`), false);
    assert.equal(await text('faucet'), 'Get 10 test coins');
    await page(`document.getElementById('faucet').click()`);
    await waitFor('faucet payout', async () => /The faucet sent 10 coins/.test(await text('status')));
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('22', '6');
    assert.deepEqual(await amounts(hotAt(3)), [10], 'the faucet paid the fresh address');

    // 7. The explorer: latest blocks, a block's transactions, an address found by search.
    await page(`location.href = '/explorer/'`);
    await waitFor('explorer shows the latest blocks', async () => (await page('document.body.dataset.view').catch(() => null)) === 'blocks', 20000);
    const chain = await get(A, '/blocks');
    assert.equal(await text('height'), String(chain.length - 1));
    assert.equal(await page(`document.querySelectorAll('#blocks tbody tr').length`), Math.min(20, chain.length));
    await page(`document.querySelector('#blocks tbody tr a').click()`); // the newest block
    await waitFor('block view', async () => (await page('document.body.dataset.view')) === 'block');
    assert.match(await text('block'), new RegExp(`Block ${chain.length - 1}`));
    await page(`(() => { document.getElementById('query').value = '${payee}';
        document.querySelector('#search button').click(); })()`);
    await waitFor('address view', async () => (await page('document.body.dataset.view')) === 'address');
    assert.equal(await text('balance'), '11', 'the payee received 7 and 4');

    assert.deepEqual(pageErrors, [], 'no errors in the pages');
    assert.doesNotMatch(A.log, new RegExp(seed), 'the seed never reached the node');
});
