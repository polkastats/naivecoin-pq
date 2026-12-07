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
import { accountSeed, addressFromSeed, checksumAddress, childSeed, coldAddressFromSeed, newSeed } from '../../src/crypto.js';
import { seedToPhrase } from '../../src/keystore.js';
import { Transaction, TxOut, UnspentTxOut } from '../../src/transaction.js';
import { get, makeNode, post, sleep, startNode, txFrom, waitFor } from '../integration/helpers.js';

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

// A minimal DevTools protocol client: one page, evaluate JavaScript in it (and send it other DevTools commands, such as
// a phone-sized viewport), collect page errors.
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
        // Content-Security-Policy violations are reported here, as browser log entries.
        if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') { pageErrors.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`); }
    });
    const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (m) => (m.error ? reject(Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
        cdp!.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    await send('Log.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    const evaluate = async (expression: string): Promise<any> => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) { throw Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); }
        return r.result.value;
    };
    return Object.assign(evaluate, { command: (method: string, params: object = {}) => send(method, params, sessionId) });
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
    const addr = async (id: string): Promise<string> => (await text(id)).toLowerCase(); // shown with a checksum in its case
    const send = async (receiver: string, amount: number, from: 'hot' | 'cold', fee = 0, warning?: RegExp) => {
        await page(`(() => {
            const $ = (id) => document.getElementById(id);
            $('receiver').value = '${receiver}'; $('amount').value = '${amount}'; $('from').value = '${from}';
            $('fee').value = '${fee}';
            $('send-button').click();
        })()`);
        // Nothing is signed before the review.
        await waitFor(`review of ${amount} from ${from}`, async () => (await page(`document.getElementById('review').hidden`)) === false, 30000);
        if (warning) { assert.match(await text('review-warnings'), warning); }
        await page(`document.getElementById('confirm-send').click()`);
        await waitFor(`payment of ${amount} from ${from}`, async () => (await page(`document.getElementById('review').hidden`)) === true
            || (await page(`document.getElementById('status').className`)) === 'bad', 60000);
        assert.equal(await page(`document.getElementById('status').className`), 'good', await text('status'));
    };
    const refresh = async (hot: string, cold: string) => {
        await page(`document.getElementById('refresh').click()`);
        // Cold addresses take a while to derive in the page, longer on a CI runner.
        await waitFor(`balances ${hot}/${cold}`, async () => (await text('hot-balance')) === hot && (await text('cold-balance')) === cold, 30000);
    };

    const shown = (id: string) => page(`document.getElementById('${id}').hidden === false`);
    const status = () => text('status');
    const ready = () => waitFor('wallet ready', async () => (await page(`document.body.dataset.ready`)) === 'true', 30000);
    const fill = (values: Record<string, string>) => page(`(() => { for (const [id, v] of Object.entries(${JSON.stringify(values)})) {
        document.getElementById(id).value = v; } })()`);
    const submit = (form: string) => page(`document.getElementById('${form}').requestSubmit()`);
    const PASSWORD = 'correct horse battery staple';
    const choosePassword = async (password: string, again = password) => {
        await waitFor('password screen', () => shown('set-password'));
        await fill({ 'new-password': password, 'new-password-2': again });
        await submit('password-form');
    };
    const words = async (): Promise<string[]> => page(`[...document.querySelectorAll('#phrase-words li')].map((li) => li.textContent)`);
    const checkPhrase = async (phrase: string[], wrongFirst = false) => {
        await page(`document.getElementById('phrase-done').click()`);
        await waitFor('verify screen', () => shown('verify'));
        const asked: number[] = await page(`[...document.querySelectorAll('#verify-fields input')].map((i) => Number(i.id.slice(7)))`);
        assert.equal(asked.length, 3);
        if (wrongFirst) {
            await fill(Object.fromEntries(asked.map((p) => [`verify-${p}`, 'wrong'])));
            await submit('verify-form');
            await waitFor('mismatch', async () => /doesn't match/.test(await status()));
        }
        await fill(Object.fromEntries(asked.map((p) => [`verify-${p}`, ` ${phrase[p].toUpperCase()} `])));
        await submit('verify-form');
    };

    // 0. No wallet yet: the explorer works anyway (it's public), and the wallet's menu items lead to the welcome screen.
    const view = (): Promise<string> => page('document.body.dataset.view');
    await waitFor('welcome shown first', () => shown('welcome'), 20000);
    await page(`location.hash = '#blocks'`);
    await waitFor('the explorer, without a wallet', async () => (await view()) === 'blocks', 20000);
    assert.equal(await page(`document.querySelectorAll('#blocks tbody tr').length`), 1, 'the genesis block');
    await waitFor('chain status', async () => (await text('chain-height')) === '0' && (await text('chain-state')) !== 'Connecting…');
    assert.equal(await shown('welcome'), false);
    await page(`document.querySelector('#sidebar a[data-view="overview"]').click()`);
    await waitFor('a wallet view leads to the welcome screen', () => shown('welcome'));
    assert.equal(await shown('account-pick'), false, 'no account picker while locked');

    // 1. An old wallet: its plaintext seed is in local storage. The page asks for a password, shows the recovery
    // phrase, checks it, encrypts the wallet and deletes the plain copy. Same seed, same addresses.
    assert.equal(await shown('insecure'), false, 'http://127.0.0.1 is a secure context');
    const seed = newSeed();
    await page(`localStorage.setItem('naivecoin-pq-seed', '${seed}'); location.reload()`);
    await waitFor('migration offered', () => shown('migrate'), 20000);
    await page(`document.getElementById('go-migrate').click()`);
    await choosePassword('too short');
    await waitFor('too short refused', async () => /at least 12/.test(await status()));
    await choosePassword(PASSWORD, PASSWORD + '!');
    await waitFor('mismatch refused', async () => /differ/.test(await status()));
    await choosePassword(PASSWORD);
    await waitFor('phrase shown', () => shown('phrase'));
    const phrase = await words();
    assert.deepEqual(phrase, seedToPhrase(seed).split(' '), '24 words that spell the seed');
    await checkPhrase(phrase, true);
    await ready();
    assert.equal(await page(`localStorage.getItem('naivecoin-pq-seed')`), null, 'the plain copy is gone');
    const stored: string = await page(`localStorage.getItem('naivecoin-pq-wallet')`);
    assert.equal(JSON.parse(stored).type, 'naivecoin-pq-wallet');
    assert.ok(!stored.includes(seed) && !stored.includes(phrase[0] + ' ' + phrase[1]), 'nothing in the clear');
    const hot: string = await addr('hot-address'), cold: string = await addr('cold-address');
    assert.equal(await text('hot-address'), checksumAddress(hot), 'shown with its checksum');
    assert.match(await text('hot-address'), /[A-F]/);
    assert.equal(hot, addressFromSeed(seed));
    assert.equal(cold, coldAddressFromSeed(seed));
    const hotAt = (i: number) => addressFromSeed(childSeed(seed, i));
    assert.equal(await page(`document.getElementById('insecure').hidden`), true, 'http://127.0.0.1 is a secure context');
    assert.equal(await text('origin'), `http://127.0.0.1:${A.http}`);

    // The menu: one view at a time, named in the URL's fragment; the overview comes first. On a wide screen it sits beside
    // the page. (Headless, the window is 800 px wide: the narrow layout. Set the width each way.)
    const viewport = (width: number, mobile = false) =>
        page.command('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: mobile ? 2 : 1, mobile });
    const style = (id: string, property: string) => page(`getComputedStyle(document.getElementById('${id}')).${property}`);
    const wide = async () => (await style('menu', 'display')) === 'none' && (await style('sidebar', 'visibility')) === 'visible';
    await viewport(1280);
    await waitFor('wide layout', wide);
    const visibleViews = (): Promise<string[]> => page(`[...document.querySelectorAll('.view')].filter((v) => !v.hidden).map((v) => v.id)`);
    const menuItem = (name: string) => page(`document.querySelector('#sidebar a[data-view="${name}"]').click()`);
    const current = (): Promise<string> => page(`document.querySelector('#sidebar [aria-current="page"]').dataset.view`);
    assert.equal(await view(), 'overview');
    assert.deepEqual(await visibleViews(), ['view-overview']);
    assert.equal(await shown('sidebar'), true);
    await menuItem('send');
    await waitFor('send view', async () => (await view()) === 'send');
    assert.deepEqual(await visibleViews(), ['view-send']);
    assert.equal(await current(), 'send');
    assert.equal(await page('location.hash'), '#send');
    await page('history.back()');
    await waitFor('back to the overview', async () => (await view()) === 'overview' && (await current()) === 'overview');

    // On a phone the menu is a drawer: out of sight (and of the tab order) until the menu button opens it.
    await viewport(390, true);
    const expanded = () => page(`document.getElementById('menu').getAttribute('aria-expanded')`);
    await waitFor('narrow layout', async () => (await style('menu', 'display')) !== 'none');
    await waitFor('drawer closed', async () => (await style('sidebar', 'visibility')) === 'hidden');
    await page(`document.getElementById('menu').click()`);
    assert.equal(await expanded(), 'true');
    assert.equal(await style('sidebar', 'visibility'), 'visible');
    assert.equal(await shown('backdrop'), true);
    await page(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    assert.equal(await expanded(), 'false', 'Escape closes it');
    await page(`document.getElementById('menu').click()`);
    await menuItem('receive');
    await waitFor('receive view', async () => (await view()) === 'receive');
    assert.equal(await expanded(), 'false', 'a choice closes it');
    assert.equal(await shown('backdrop'), false);
    await waitFor('drawer gone', async () => (await style('sidebar', 'visibility')) === 'hidden');
    await viewport(1280);
    await waitFor('wide again', wide);

    // Copy, from the Receive view: to the clipboard, or (where the page may not use it) selected for Ctrl+C.
    await page(`document.querySelector('[data-copy="hot-address"]').click()`);
    await waitFor('copied', async () => (await text('status')) !== '');
    assert.ok((await text('status')) === 'Copied.' || (await page('getSelection().toString()')) === checksumAddress(hot), await text('status'));

    // 2. Receive 30 from the node.
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal((await post(A, '/sendTransaction', { address: hot, amount: 30 })).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('30', '0');
    assert.equal(await addr('hot-address'), hotAt(1), 'paid once: the wallet offers its next address');

    // 3. Pay 7 from hot with a fee of 1; the node gets only the signed transaction.
    const payee = addressFromSeed(newSeed());
    await send(payee, 7, 'hot', 1);
    const paymentState = () => page(`document.querySelector('#payments li')?.dataset.state`);
    assert.equal(await paymentState(), 'waiting');
    const pool: Transaction[] = await get(A, '/transactionPool');
    assert.equal(pool.length, 1);
    const firstPayment = pool[0].id;
    assert.equal(typeof (pool[0].txIns[0].witness as any).pqSig, 'string');
    assert.deepEqual(pool[0].txOuts.map((o) => [o.address, o.amount]), [[payee, 7], [hotAt(1), 22]], 'change to a fresh address');
    await waitFor('the change took address 1', async () => (await addr('hot-address')) === hotAt(2));
    assert.equal((await post(A, '/mineBlock')).status, 200);
    assert.equal(await view(), 'overview', 'sent: the overview shows its progress');
    await waitFor('the page sees it confirmed', async () => (await paymentState()) === 'confirmed', 20000);
    await refresh('22', '0');

    // 4. Move 10 to cold, then pay 4 from cold with an SLH-DSA signature made in the browser.
    await send(cold, 10, 'hot');
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('12', '10');
    await send(payee, 4, 'cold', 0, /already paid.*no fee/s);
    const coldTx: Transaction = (await get(A, '/transactionPool'))[0];
    assert.equal((coldTx.txIns[0].witness as any).slhSig.length, 7856 * 2);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('12', '6');
    assert.deepEqual(await amounts(payee), [4, 7]);
    assert.deepEqual(await amounts(coldAddressFromSeed(childSeed(seed, 1))), [6], 'cold change to a fresh cold address');
    assert.equal(await addr('cold-address'), coldAddressFromSeed(childSeed(seed, 2)));

    // 5. Bad input is caught in the page, before anything is signed.
    await page(`(() => { document.getElementById('receiver').value = 'nope'; document.getElementById('amount').value = '1';
        document.getElementById('send-button').click(); })()`);
    await waitFor('validation message', async () => /must be a 01/.test(await text('status')));

    // A mistyped character in a checksummed address: its case no longer matches, and it is refused before anything else.
    const typed = checksumAddress(payee);
    const at = [...typed].findIndex((c, i) => i > 1 && /[a-fA-F]/.test(c));
    const typo = typed.slice(0, at) + (typed[at] === typed[at].toUpperCase() ? typed[at].toLowerCase() : typed[at].toUpperCase()) + typed.slice(at + 1);
    await page(`(() => { document.getElementById('receiver').value = '${typo}'; document.getElementById('amount').value = '1';
        document.getElementById('send-button').click(); })()`);
    await waitFor('typo caught', async () => /has a typo/.test(await text('status')));

    // 6. The node runs a faucet, so the page offers it; the payout arrives once mined.
    assert.equal(await page(`document.getElementById('faucet-row').hidden`), false);
    assert.equal(await text('faucet'), 'Get 10 test coins');
    await page(`document.getElementById('faucet').click()`);
    await waitFor('faucet payout', async () => /The faucet sent 10 coins/.test(await text('status')));
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('22', '6');
    assert.deepEqual(await amounts(hotAt(3)), [10], 'the faucet paid the fresh address');

    // 7. A second account: its own addresses, from the same phrase. Pay it from the first.
    const answer = (...answers: string[]) => page(`(() => { const a = ${JSON.stringify(answers)}; window.prompt = () => a.shift(); })()`);
    const useAccount = (index: number) => page(`(() => { const s = document.getElementById('account'); s.value = '${index}';
        s.dispatchEvent(new Event('change')); })()`);
    const accountNames = (): Promise<string[]> => page(`[...document.getElementById('account').options].map((o) => o.textContent)`);
    await answer('Savings');
    await page(`document.getElementById('add-account').click()`);
    const savings = addressFromSeed(childSeed(accountSeed(seed, 1), 0));
    await waitFor('the new account on screen', async () => (await addr('hot-address')) === savings, 30000);
    assert.deepEqual(await accountNames(), ['Account 1', 'Savings']);
    assert.equal(await text('hot-balance'), '0');
    await useAccount(0);
    await waitFor('back on the first account', async () => (await text('hot-balance')) === '22', 30000);
    await send(savings, 5, 'hot', 1);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('16', '6');
    await useAccount(1);
    await waitFor('the payment arrived', async () => (await text('hot-balance')) === '5', 30000);
    await page(`(() => { document.getElementById('from').value = 'hot'; document.getElementById('fee').value = '1';
        document.getElementById('max').click(); })()`);
    await waitFor('max', async () => (await page(`document.getElementById('amount').value`)) === '4');
    await page(`document.getElementById('amount').value = ''`);
    await answer('Rainy day');
    await page(`document.getElementById('rename-account').click()`);
    await waitFor('renamed', async () => (await accountNames())[1] === 'Rainy day');
    await useAccount(0);
    await waitFor('first account again', async () => (await text('hot-balance')) === '16', 30000);

    // 7b. Contacts: kept encrypted in the wallet file, picked when paying. One whose address was already paid is marked.
    const contactNames = (): Promise<string[]> => page(`[...document.querySelectorAll('#contacts li')].map((li) => li.dataset.name)`);
    const contactText = (name: string) => page(`document.querySelector('#contacts li[data-name="${name}"]')?.textContent ?? ''`);
    const contactButton = (name: string, label: string) =>
        page(`[...document.querySelectorAll('#contacts li[data-name="${name}"] button')].find((b) => b.textContent === '${label}').click()`);
    const addContact = async (name: string, address: string, note = '') => {
        await fill({ 'contact-name': name, 'contact-address': address, 'contact-note': note });
        await submit('contact-form');
    };
    const receiverValue = async (): Promise<string> => (await page(`document.getElementById('receiver').value`)).toLowerCase();
    await addContact('Shop', checksumAddress(payee), 'coffee');
    await waitFor('contact saved', async () => /Contact Shop saved/.test(await text('status')));
    await waitFor('marked: already paid', async () => /coffee.*Already paid/.test(await contactText('Shop')));
    await addContact('shop', addressFromSeed(newSeed()));
    await waitFor('same name refused', async () => /already a contact called/.test(await text('status')));
    await addContact('Typo', typo);
    await waitFor('typo refused', async () => /has a typo/.test(await text('status')));
    await addContact('Me', checksumAddress(hot));
    await waitFor('own address refused', async () => /in this wallet/.test(await text('status')));
    assert.deepEqual(await contactNames(), ['Shop']);

    // Pay opens Send and fills in the form; the review names the contact and says to ask Shop for a fresh address.
    await contactButton('Shop', 'Pay');
    assert.equal(await view(), 'send');
    assert.equal(await receiverValue(), payee);
    await fill({ amount: '1' });
    await submit('send');
    await waitFor('review', async () => (await page(`document.getElementById('review').hidden`)) === false, 30000);
    assert.match(await text('review-details'), /Shop: /);
    assert.match(await text('review-warnings'), /ask Shop for a fresh one, and update the contact/);
    await page(`document.getElementById('review-back').click()`);

    // Shop gives a fresh address: update the contact, and the mark goes.
    await contactButton('Shop', 'Edit');
    await fill({ 'contact-address': checksumAddress(addressFromSeed(newSeed())) });
    await submit('contact-form');
    await waitFor('contact updated', async () => /Contact Shop updated/.test(await text('status')));
    await waitFor('no longer marked', async () => !/Already paid/.test(await contactText('Shop')) && /coffee/.test(await contactText('Shop')));

    // The picker also lists this wallet's other accounts: their next fresh address.
    await page(`(() => { const s = document.getElementById('to-pick'); s.value = 'account:1'; s.dispatchEvent(new Event('change')); })()`);
    await waitFor('a fresh address of the other account', async () =>
        (await receiverValue()) === addressFromSeed(childSeed(accountSeed(seed, 1), 1)), 30000);
    await fill({ receiver: '', amount: '' });

    // Removing asks first.
    await addContact('Temp', checksumAddress(addressFromSeed(newSeed())));
    await waitFor('temp saved', async () => (await contactNames()).includes('Temp'));
    await page(`window.confirm = () => true`);
    await contactButton('Temp', 'Remove');
    await waitFor('temp removed', async () => !(await contactNames()).includes('Temp'));

    // 8. Lock and unlock: a wrong password is refused, the right one opens the same wallet.
    await page(`document.getElementById('lock').click()`);
    await waitFor('locked', () => shown('unlock'));
    assert.equal(await text('hot-balance'), '–', 'nothing left on screen');
    await fill({ password: 'not the password' });
    await submit('unlock-form');
    await waitFor('wrong password', async () => (await status()) === 'Wrong password.');
    await fill({ password: PASSWORD });
    await submit('unlock-form');
    await ready();
    assert.equal(await text('hot-balance'), '16');
    assert.deepEqual(await accountNames(), ['Account 1', 'Rainy day'], 'accounts are in the wallet file');
    assert.deepEqual(await contactNames(), ['Shop'], 'and contacts');

    // 9. Showing the recovery phrase, and changing the password, ask for the password again.
    await page(`document.getElementById('show-phrase').click()`);
    await fill({ 'reauth-password': PASSWORD });
    await submit('reauth-form');
    await waitFor('phrase in settings', async () => (await page(`document.getElementById('settings-words').hidden`)) === false);
    assert.deepEqual(await page(`[...document.querySelectorAll('#settings-words li')].map((li) => li.textContent)`), phrase);
    const NEW_PASSWORD = 'another long passphrase here';
    await page(`(() => { const answers = ['${NEW_PASSWORD}', '${NEW_PASSWORD}']; window.prompt = () => answers.shift(); })()`);
    await page(`document.getElementById('change-password').click()`);
    await fill({ 'reauth-password': PASSWORD });
    await submit('reauth-form');
    await waitFor('password changed', async () => /Password changed/.test(await status()), 20000);

    // 10. Export, remove, and import the file again; then remove, and import from the recovery phrase.
    const exported: string = await page(`localStorage.getItem('naivecoin-pq-wallet')`);
    await page(`window.confirm = () => true; document.getElementById('forget').click()`);
    await waitFor('removed', () => shown('welcome'));
    assert.equal(await page(`localStorage.getItem('naivecoin-pq-wallet')`), null);
    await page(`document.getElementById('go-import').click()`);
    await page(`(() => { const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(exported)}], 'naivecoin-pq-wallet.json'));
        document.getElementById('import-file').files = dt.files; })()`);
    await fill({ 'import-file-password': PASSWORD });
    await submit('import-file-form');
    await waitFor('old password refused', async () => /Can't open it: wrong password/.test(await status()), 20000);
    await fill({ 'import-file-password': NEW_PASSWORD });
    await submit('import-file-form');
    await ready();
    assert.equal(await text('hot-balance'), '16');
    assert.deepEqual(await accountNames(), ['Account 1', 'Rainy day']);
    assert.deepEqual(await contactNames(), ['Shop'], 'contacts come with the file');

    await page(`window.confirm = () => true; document.getElementById('forget').click()`);
    await waitFor('removed again', () => shown('welcome'));
    await page(`document.getElementById('go-import').click()`);
    await fill({ 'import-phrase': phrase.join('  ') });
    await submit('import-phrase-form');
    await choosePassword(PASSWORD);
    await ready(); // no phrase step: it came as one
    assert.equal(await text('hot-balance'), '16');
    assert.equal(await addr('hot-address'), hotAt(5), 'the same wallet, found again from its phrase alone');
    assert.deepEqual(await accountNames(), ['Account 1', 'Account 2'], 'the used second account is found too (its name was only in the file)');
    assert.deepEqual(await contactNames(), [], 'contacts are in the file, not the phrase');

    // 11. The page's headers: the strictest policy, and the page above ran without a single violation of it.
    const headers = (await fetch(`http://127.0.0.1:${A.http}/wallet/`)).headers;
    const csp = headers.get('content-security-policy') ?? '';
    for (const rule of ["default-src 'none'", "frame-ancestors 'none'", "connect-src 'self'", "style-src 'self'"]) {
        assert.ok(csp.includes(rule), `${rule} in ${csp}`);
    }
    assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/]+=*'/, 'only this node\'s scripts, and the import map by hash');
    assert.equal(headers.get('referrer-policy'), 'no-referrer');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(pageErrors, [], 'no errors and no policy violations in the wallet');

    // 12. The explorer, inside the wallet: the latest blocks, a block's transactions, an address found by search.
    await page(`location.hash = '#blocks'`);
    await waitFor('the latest blocks', async () => (await view()) === 'blocks', 20000);
    const chain = await get(A, '/blocks');
    await waitFor('chain status', async () => (await text('chain-height')) === String(chain.length - 1));
    assert.equal(await text('chain-state'), 'No peers: may be behind', 'a lone node');
    assert.equal(await page(`document.querySelectorAll('#blocks tbody tr').length`), Math.min(20, chain.length));
    const heading = () => page(`document.querySelector('#explorer h2').textContent`);
    await page(`document.querySelector('#blocks tbody tr a').click()`); // the newest block
    await waitFor('block view', async () => (await view()) === 'block');
    assert.equal(await heading(), `Block ${chain.length - 1}`);
    await page(`(() => { document.getElementById('query').value = '${checksumAddress(payee)}';
        document.querySelector('#search button').click(); })()`);
    await waitFor('address view', async () => (await view()) === 'address');
    assert.equal(await text('balance'), '11', 'the payee received 7 and 4');

    // With the wallet's context: the first payment is confirmed, sent from this wallet, its change back to it.
    await page(`location.hash = '#tx/${firstPayment}'`);
    await waitFor('transaction view', async () => (await view()) === 'tx');
    assert.equal(await page(`document.getElementById('tx-status').dataset.state`), 'confirmed');
    assert.match(await text('tx-status'), /In block \d+, \d+ confirmations/);
    const mineBadges = () => page(`[...document.querySelectorAll('#explorer .badge.mine')].map((b) => b.textContent)`);
    assert.deepEqual(await mineBadges(), ['Account 1 · hot', 'Account 1 · hot'], 'the input it spent and its change');
    await page(`location.hash = '#address/${hotAt(0)}'`);
    await waitFor('own address', async () => (await view()) === 'address');
    assert.match(await text('address'), /Yours.*Account 1 · hot.*all spent/s);
    assert.deepEqual(pageErrors, [], 'no errors in the explorer');

    // 12b. Many coins: nine payments of 1 to fresh addresses of this account. The overview offers to combine them, and
    // the review says what that shows on the chain. Afterwards one coin holds them, less the fee.
    await page(`location.hash = '#overview'`);
    const [source] = (await get(A, '/myUnspentTransactionOutputs')).filter((u: UnspentTxOut) => u.amount >= 9);
    const ninePayments = txFrom(A.seed, source, [...Array(9).keys()].map((i) => new TxOut(hotAt(5 + i), 1)));
    assert.equal((await post(A, '/transaction', ninePayments)).status, 200);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await page(`document.getElementById('refresh').click()`);
    await waitFor('the offer to combine', () => shown('combine-row'), 30000);
    assert.equal(await text('hot-balance'), '25');
    const held = Number((await text('combine-text')).match(/holds (\d+) hot coins/)![1]);
    assert.ok(held > 8, `${held} coins`);
    await page(`document.getElementById('combine').click()`);
    await waitFor('the combine review', async () => (await view()) === 'send' && (await page(`document.getElementById('review').hidden`)) === false, 30000);
    assert.match(await text('review-details'), new RegExp(`Combine${Math.min(held, 12)} coins into one`));
    assert.match(await text('review-warnings'), /belong to one wallet/);
    await page(`document.getElementById('confirm-send').click()`);
    await waitFor('combined', async () => /^Combined \d+ coins into \d+/.test(await status()), 30000);
    assert.equal(await view(), 'overview');
    await waitFor('no more offer', async () => !(await shown('combine-row')), 30000);
    assert.equal((await post(A, '/mineBlock')).status, 200);
    await refresh('24', await text('cold-balance'));
    assert.deepEqual(pageErrors, [], 'no errors while combining');

    // 13. An old explorer link opens the same view in the wallet page: locked now (a new page), so without the names.
    await page(`location.href = '/explorer/#tx/${firstPayment}'`);
    await waitFor('redirected', async () => (await page('document.body.dataset.view').catch(() => null)) === 'tx', 20000);
    assert.equal(await page('location.pathname'), '/wallet/');
    assert.deepEqual(await mineBadges(), []);
    assert.equal(await shown('account-pick'), false);
    assert.deepEqual(pageErrors, [], 'no errors in the pages');
    assert.doesNotMatch(A.log, new RegExp(seed), 'the seed never reached the node');
});
