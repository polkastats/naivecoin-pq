// Naivecoin-PQ browser wallet. The keys, the recovery phrase and the signing stay in this page: it reads public data
// from the node's API and sends the node nothing but signed transactions. crypto.js is the node's own compiled
// src/crypto.ts, so addresses, transaction ids and signatures are computed by exactly the code the node verifies with;
// keystore.js (src/keystore.ts) is the encrypted wallet file; encoding.js (src/encoding.ts) measures a transaction the
// way the node does; explorer.js shows the chain, with this wallet's names for its own and its contacts' addresses.
//
// The wallet is stored encrypted (the wallet file, under WALLET_KEY): the seed exists in clear only in memory, while
// unlocked. Like the node's wallet (src/wallet.ts), it pays each address once: every payment received and every
// change output goes to a fresh one.
import {
  accountSeed, addressFromSeed, checksumAddress, childSeed, coldAddressFromSeed, getTransactionId, newSeed, parseAddress, signCold, signHybrid,
} from './crypto.js';
import { encodeTransaction } from './encoding.js';
import { chainInfo, EXPLORER_VIEWS, h, renderExplorer, searchTarget } from './explorer.js';
import { createWallet, openWallet, passwordProblem, phraseToSeed, sealWallet, seedToPhrase } from './keystore.js';

const WALLET_KEY = 'naivecoin-pq-wallet';  // the encrypted wallet file, as JSON
const LEGACY_KEY = 'naivecoin-pq-seed';    // a plaintext seed left by the old page: migrated, then deleted
const AUTO_LOCK_MS = 10 * 60 * 1000;       // lock after 10 minutes without activity
const MAX_TX_BYTES = 64 * 1024; // the node's limit in binary bytes (src/transaction.ts)
const MAX_INPUTS = { hot: 12, cold: 8 }; // as many as fit in MAX_TX_BYTES
const GAP = 5; // unpaid addresses in a row that end the search for more, as in src/wallet.ts
// More spendable hot coins than this, and the wallet merges: a payment also spends further coins (pickCoins), and the
// overview offers to combine them. Headroom below the 12 one payment can spend. As in src/wallet.ts.
const CONSOLIDATE_ABOVE = 8;
const $ = (id) => document.getElementById(id);

let unlocked = null;  // { data: {seed, accounts, contacts}, key, kdf } while unlocked; null when locked
let pending = null;   // a wallet being created or imported: { seed, phrase: whether to show and check the phrase, migrate, discover }
let current = 0;      // the account on screen
const derivedFor = new Map(); // per account: its addresses so far, { hot: [], cold: [] }, by index
let wallet = null;    // { hot, cold }: per address, in index order, { address, index, used, unspentTxOuts }
let plan = null;      // a payment chosen and on review, not signed yet
const payments = [];  // this session's payments: { id, amount, to, state: 'waiting' | 'confirmed' | 'dropped', block, combined }
let spentNow = new Set();     // outpoints ("txOutId:txOutIndex") a waiting transaction spends, as of the last refresh
const coinCounts = new Map(); // per account: how many hot coins it holds, for the Accounts view

const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? undefined
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { throw Error(text || res.statusText); }
  return text ? JSON.parse(text) : null;
};

// The status toast: errors stay until the next message (or a click), the rest fade after a few seconds.
let fadeTimer = null;
const setStatus = (message, kind = '') => {
  $('status').textContent = message;
  $('status').className = kind;
  $('toast').classList.toggle('faded', message === '');
  clearTimeout(fadeTimer);
  if (message !== '' && kind !== 'bad') { fadeTimer = setTimeout(() => $('toast').classList.add('faded'), 6000); }
};
$('toast').addEventListener('click', () => $('toast').classList.add('faded'));
const paint = () => new Promise((resolve) => setTimeout(resolve, 30)); // let the page update before slow crypto
const walletSeed = () => unlocked.data.seed;                 // what the recovery phrase spells
const seed = () => accountSeed(walletSeed(), current);       // the current account's: its addresses' parent

// ---- what is on screen: screens, the wallet's views, the explorer ---------------------------------------------------
// The URL's fragment names a view: a wallet view (#send, …) or an explorer view (#blocks, #tx/<id>, …), so links, back
// and forward work. The explorer is public: it works for anyone. While the wallet is locked, its views lead to the
// "gate": the screen of creating, importing or unlocking a wallet that is in progress.

const SCREENS = ['insecure', 'welcome', 'migrate', 'set-password', 'phrase', 'verify', 'import', 'unlock'];
const VIEWS = ['overview', 'send', 'receive', 'contacts', 'accounts', 'security'];
let gate = 'welcome';

const fragment = () => decodeURIComponent(location.hash.slice(1)).split('/');

// One thing in the main area: a screen, a wallet view, or 'explorer'.
const display = (id) => {
  for (const s of SCREENS) { $(s).hidden = s !== id; }
  $('wallet-ui').hidden = !VIEWS.includes(id);
  for (const v of VIEWS) { $(`view-${v}`).hidden = v !== id; }
  $('view-explorer').hidden = id !== 'explorer';
  setMenu(false);
  window.scrollTo(0, 0);
};
const markMenu = (item) => {
  for (const a of document.querySelectorAll('#sidebar a[data-view]')) {
    if (a.dataset.view === item) { a.setAttribute('aria-current', 'page'); } else { a.removeAttribute('aria-current'); }
  }
};

// A step of creating, importing or unlocking a wallet. It becomes the gate, and the URL stops naming an explorer view.
const show = (id) => {
  gate = id;
  if (EXPLORER_VIEWS.includes(fragment()[0])) { history.pushState(null, '', location.pathname); }
  display(id);
  markMenu(null);
  document.body.dataset.view = id;
};

const showView = (view, focus = false) => {
  display(view);
  markMenu(view);
  document.body.dataset.view = view;
  if (focus) { $(`view-${view}`).querySelector('h2').focus(); } // where a screen reader starts reading
};
const go = (view) => {
  if (location.hash !== `#${view}`) { history.pushState(null, '', `#${view}`); }
  showView(view);
};

// The explorer's view, asked of the node each time: it keeps nothing. Only the latest request's answer is shown.
let explorerRun = 0;
const showExplorer = async (name, arg, focus) => {
  display('explorer');
  markMenu(name === 'blocks' ? 'blocks' : null);
  delete document.body.dataset.view;
  const run = ++explorerRun;
  $('explorer-error').textContent = '';
  $('explorer').replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try {
    const nodes = await renderExplorer(name, arg, labelFor);
    if (run !== explorerRun) { return; }
    $('explorer').replaceChildren(...[nodes].flat(2));
    document.body.dataset.view = name;
    if (focus) { $('explorer').querySelector('h2').focus(); }
  } catch (e) {
    if (run !== explorerRun) { return; }
    $('explorer').replaceChildren();
    $('explorer-error').textContent = e.message;
    document.body.dataset.view = 'error';
  }
  refreshChain();
};

const route = (focus = false) => {
  const [name, arg] = fragment();
  if (EXPLORER_VIEWS.includes(name)) {
    showExplorer(name, arg, focus);
  } else if (unlocked) {
    showView(VIEWS.includes(name) ? name : 'overview', focus);
  } else {
    display(gate);
    markMenu(null);
    document.body.dataset.view = gate;
  }
};
addEventListener('hashchange', () => route(true));

// The wallet's names for an address, for the explorer: one of this wallet's (as far as it has looked: the accounts
// opened this session) or a contact's. Null when locked.
const labelFor = (address) => {
  if (!unlocked) { return null; }
  for (const [account, d] of derivedFor) {
    if (d.hot.includes(address)) { return { mine: true, text: `${accountName(account)} · hot` }; }
    if (d.cold.includes(address)) { return { mine: true, text: `${accountName(account)} · cold` }; }
  }
  const contact = contactFor(address);
  return contact ? { mine: false, text: contact.name } : null;
};

$('search').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    location.hash = await searchTarget($('query').value);
    $('query').value = '';
  } catch (e) {
    setStatus(e.message, 'bad');
  }
});

// This node's view of the chain, in the menu: whether the balances on screen can be trusted to be current.
const refreshChain = async () => {
  let state = 'Node unreachable', kind = 'bad';
  try {
    const i = await chainInfo();
    $('chain-height').textContent = String(i.height);
    $('chain-peers').textContent = String(i.peers);
    $('chain-pool').textContent = `${i.poolSize} tx${i.poolSize === 1 ? '' : 's'}`;
    $('chain-difficulty').textContent = String(i.difficulty);
    [state, kind] = i.syncing ? ['Syncing…', 'warn'] : i.peers === 0 ? ['No peers: may be behind', 'warn'] : ['Connected', 'good'];
  } catch { /* shown as unreachable */ }
  $('chain-state').textContent = state;
  $('chain-dot').className = `dot ${kind}`;
};
setInterval(() => { if (document.visibilityState === 'visible') { refreshChain(); } }, 10 * 1000);

// ---- the menu --------------------------------------------------------------------------------------------------------
// On a narrow screen the menu is a drawer: it closes on a choice, on Escape and on the backdrop.

const setMenu = (open) => {
  document.body.classList.toggle('menu-open', open);
  $('menu').setAttribute('aria-expanded', String(open));
  $('backdrop').hidden = !open;
};
$('menu').addEventListener('click', () => {
  const open = !document.body.classList.contains('menu-open');
  setMenu(open);
  if (open) { ($('sidebar').querySelector('[aria-current="page"]') ?? $('sidebar').querySelector('nav a')).focus(); }
});
$('backdrop').addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.body.classList.contains('menu-open')) { setMenu(false); $('menu').focus(); }
});

// ---- storage ---------------------------------------------------------------------------------------------------------

const storedFile = () => { try { return JSON.parse(localStorage.getItem(WALLET_KEY)); } catch { return null; } };
const save = async () => localStorage.setItem(WALLET_KEY, JSON.stringify(await sealWallet(unlocked.data, unlocked.key, unlocked.kdf)));

// ---- creating, importing, migrating ------------------------------------------------------------------------------------

// A new or imported seed: choose a password, then (unless it came as a phrase) write down and check the phrase.
const startNew = (seedHex, { phrase = true, migrate = false, discover = false } = {}) => {
  pending = { seed: seedHex, phrase, migrate, discover };
  $('password-form').reset();
  passwordHint();
  show('set-password');
  $('new-password').focus();
};

const passwordHint = () => {
  const n = [...$('new-password').value].length;
  $('password-hint').textContent = n >= 12 ? `${n} characters: good.` : `${n} of at least 12 characters. A few unrelated words make a good password.`;
};

const wordList = (words) => words.map((w) => Object.assign(document.createElement('li'), { textContent: w }));

const showPhrase = () => {
  $('phrase-words').replaceChildren(...wordList(seedToPhrase(pending.seed).split(' ')));
  show('phrase');
};

// Three words, in random positions, typed back from the paper.
const showVerify = () => {
  const positions = [];
  while (positions.length < 3) {
    const p = crypto.getRandomValues(new Uint32Array(1))[0] % 24;
    if (!positions.includes(p)) { positions.push(p); }
  }
  pending.check = positions.sort((a, b) => a - b);
  $('verify-fields').replaceChildren(...pending.check.flatMap((p) => {
    const label = Object.assign(document.createElement('label'), { htmlFor: `verify-${p}`, textContent: `Word ${p + 1}` });
    const input = Object.assign(document.createElement('input'), { id: `verify-${p}`, autocomplete: 'off', spellcheck: false, required: true });
    return [label, input];
  }));
  show('verify');
  $(`verify-${pending.check[0]}`).focus();
};

// A restored seed may have used more accounts than the first: look at each next one until one was never paid, as BIP44
// wallets do. An account counts as used if any of its first GAP hot or cold addresses was ever paid.
const discoverAccounts = async (seedHex) => {
  const accounts = [{ index: 0, name: 'Account 1' }];
  for (let a = 1; ; a++) {
    setStatus(`Looking for your accounts… (account ${a + 1})`);
    await paint();
    const s = accountSeed(seedHex, a), batch = [];
    for (let i = 0; i < GAP; i++) { batch.push(addressFromSeed(childSeed(s, i))); }
    for (let i = 0; i < GAP; i++) { await paint(); batch.push(coldAddressFromSeed(childSeed(s, i))); }
    if (!(await api('/addresses', { addresses: batch })).addresses.some((x) => x.used)) { return accounts; }
    accounts.push({ index: a, name: `Account ${a + 1}` });
  }
};

// Encrypt and store the pending wallet, then open it.
const finishNew = async () => {
  const accounts = pending.discover ? await discoverAccounts(pending.seed) : [{ index: 0, name: 'Account 1' }];
  setStatus('Encrypting your wallet…');
  await paint();
  const { file, unlocked: u } = await createWallet({ seed: pending.seed, accounts, contacts: [] }, pending.password);
  localStorage.setItem(WALLET_KEY, JSON.stringify(file));
  if (pending.migrate) { localStorage.removeItem(LEGACY_KEY); }
  setStatus(pending.migrate ? 'Your wallet is encrypted now, and the plain copy is gone.' : 'Your wallet is ready.', 'good');
  pending = null;
  await openMain(u);
};

$('go-create').addEventListener('click', () => startNew(newSeed()));
$('go-import').addEventListener('click', () => { setStatus(''); show('import'); });
$('go-migrate').addEventListener('click', () => startNew(localStorage.getItem(LEGACY_KEY), { migrate: true, discover: true }));
for (const b of document.querySelectorAll('.back')) {
  b.addEventListener('click', () => { setStatus(''); show(localStorage.getItem(LEGACY_KEY) ? 'migrate' : 'welcome'); });
}
$('new-password').addEventListener('input', passwordHint);

$('password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('new-password').value;
  const problem = passwordProblem(password);
  if (problem) { setStatus(`Password: ${problem}.`, 'bad'); return; }
  if (password !== $('new-password-2').value) { setStatus('The two passwords differ.', 'bad'); return; }
  setStatus('');
  pending.password = password;
  $('password-form').reset();
  if (pending.phrase) { showPhrase(); } else { await finishNew(); }
});

$('phrase-done').addEventListener('click', showVerify);
$('verify-back').addEventListener('click', showPhrase);
$('verify-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const words = seedToPhrase(pending.seed).split(' ');
  const wrong = pending.check.filter((p) => $(`verify-${p}`).value.trim().toLowerCase() !== words[p]);
  if (wrong.length > 0) { setStatus(`Word ${wrong[0] + 1} doesn't match: check your paper.`, 'bad'); return; }
  $('phrase-words').replaceChildren();
  await finishNew();
});

$('import-file-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  let json;
  try { json = JSON.parse(await $('import-file').files[0].text()); } catch { setStatus('That isn\'t a wallet file (not JSON).', 'bad'); return; }
  setStatus('Opening…');
  await paint();
  const result = await openWallet(json, $('import-file-password').value);
  if (!result.ok) { setStatus(`Can't open it: ${result.error}.`, 'bad'); return; }
  localStorage.setItem(WALLET_KEY, JSON.stringify(json));
  localStorage.removeItem(LEGACY_KEY);
  $('import-file-form').reset();
  setStatus('Wallet imported.', 'good');
  await openMain(result.unlocked);
});

$('import-phrase-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const s = phraseToSeed($('import-phrase').value);
  if (s === null) { setStatus('That isn\'t a valid 24-word recovery phrase: check each word and the order.', 'bad'); return; }
  $('import-phrase-form').reset();
  setStatus('');
  startNew(s, { phrase: false, discover: true }); // they have the phrase already
});

$('import-seed-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const hex = $('import-seed').value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) { setStatus('A seed is exactly 64 hex characters.', 'bad'); return; }
  $('import-seed-form').reset();
  setStatus('');
  startNew(hex, { discover: true }); // and write down its recovery phrase
});

// ---- unlocking and locking -------------------------------------------------------------------------------------------

$('unlock-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  setStatus('Unlocking…');
  await paint();
  const result = await openWallet(storedFile(), $('password').value);
  $('password').value = '';
  if (!result.ok) {
    setStatus(result.error === 'wrong password, or the file was changed' ? 'Wrong password.' : `Can't open the wallet: ${result.error}.`, 'bad');
    return;
  }
  setStatus('');
  await openMain(result.unlocked);
});

// Forget everything held in memory and on screen; the encrypted file stays.
const lock = (message = '') => {
  unlocked = null;
  setUnlocked(false);
  plan = null;
  payments.length = 0;
  renderPayments();
  $('review').hidden = true;
  setSendForm(true);
  current = 0;
  derivedFor.clear();
  $('account').replaceChildren();
  $('account-list').replaceChildren();
  wallet = null;
  delete document.body.dataset.ready;
  for (const id of ['hot-address', 'cold-address', 'hot-balance', 'cold-balance']) { $(id).textContent = '–'; }
  setFromBalances(null);
  $('settings-words').replaceChildren();
  $('settings-words').hidden = true;
  $('contacts').replaceChildren();
  $('coins').replaceChildren();
  $('no-coins').hidden = false;
  $('combine-row').hidden = true;
  spentNow = new Set();
  coinCounts.clear();
  resetContactForm();
  $('reauth-form').hidden = true;
  $('send').reset();
  setStatus(message);
  show('unlock');
  $('password').focus();
};
$('lock').addEventListener('click', () => lock('Locked.'));

let lastActivity = Date.now();
for (const e of ['pointerdown', 'keydown']) { document.addEventListener(e, () => { lastActivity = Date.now(); }, true); }
setInterval(() => {
  if (unlocked && Date.now() - lastActivity > AUTO_LOCK_MS) { lock('Locked after 10 minutes without activity.'); }
}, 15 * 1000);

const forget = () => {
  if (!confirm('Remove this wallet from this browser? Without your recovery phrase or an exported wallet file, its coins are lost for good.')) { return; }
  localStorage.removeItem(WALLET_KEY);
  localStorage.removeItem(LEGACY_KEY);
  lock();
  setStatus('The wallet was removed from this browser.');
  show('welcome');
};
$('forget').addEventListener('click', forget);
$('forget-locked').addEventListener('click', forget);

// ---- settings: export, recovery phrase, password ----------------------------------------------------------------------

$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([localStorage.getItem(WALLET_KEY)], { type: 'application/json' }));
  Object.assign(document.createElement('a'), { href: url, download: 'naivecoin-pq-wallet.json' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus('Wallet file exported. It is encrypted with your password: keep both safe.', 'good');
});

// Showing the phrase or changing the password asks for the password again: an unlocked page left alone shouldn't give
// either away.
let afterReauth = null;
const reauth = (then) => {
  afterReauth = then;
  $('reauth-form').reset();
  $('reauth-form').hidden = false;
  window.scrollTo(0, 0);
  $('reauth-password').focus();
};
$('reauth-cancel').addEventListener('click', () => { $('reauth-form').hidden = true; setStatus(''); });
$('reauth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  setStatus('Checking…');
  await paint();
  const result = await openWallet(storedFile(), $('reauth-password').value);
  $('reauth-password').value = '';
  if (!result.ok) { setStatus('Wrong password.', 'bad'); return; }
  $('reauth-form').hidden = true;
  setStatus('');
  await afterReauth();
});

$('show-phrase').addEventListener('click', () => reauth(async () => {
  $('settings-words').replaceChildren(...wordList(seedToPhrase(walletSeed()).split(' ')));
  $('settings-words').hidden = false;
  setStatus('Your recovery phrase is on screen: make sure nobody else can see it. It hides when the wallet locks.');
}));

$('change-password').addEventListener('click', () => reauth(async () => {
  const password = prompt('New password (at least 12 characters):') ?? '';
  const problem = passwordProblem(password);
  if (problem) { setStatus(`Password not changed: ${problem}.`, 'bad'); return; }
  if (prompt('The same password again:') !== password) { setStatus('Password not changed: the two differ.', 'bad'); return; }
  setStatus('Encrypting with the new password…');
  await paint();
  const { file, unlocked: u } = await createWallet(unlocked.data, password);
  localStorage.setItem(WALLET_KEY, JSON.stringify(file));
  unlocked = u;
  setStatus('Password changed. Wallet files exported before still open with the old one.', 'good');
}));

// ---- accounts --------------------------------------------------------------------------------------------------------

const accountName = (index) => unlocked.data.accounts.find((a) => a.index === index)?.name ?? `Account ${index + 1}`;

// The switcher at the top of the menu, the list in the Accounts view, and the overview's title.
const renderAccounts = () => {
  const accounts = unlocked.data.accounts.slice().sort((a, b) => a.index - b.index);
  $('account').replaceChildren(...accounts
    .map((a) => Object.assign(document.createElement('option'), { value: String(a.index), textContent: a.name, selected: a.index === current })));
  $('account-list').replaceChildren(...accounts.map((a) => {
    const li = document.createElement('li');
    const coins = coinCounts.get(a.index) ?? 0;
    li.append(h('span', { class: 'who' }, a.name,
      coins > CONSOLIDATE_ABOVE ? [' ', h('span', { class: 'badge warn' }, `${coins} coins: combine them`)] : null));
    if (a.index === current) {
      li.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: 'On screen' }));
    } else {
      const open = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Open' });
      open.addEventListener('click', () => { go('overview'); useAccount(a.index).catch((e) => setStatus(e.message, 'bad')); });
      li.append(open);
    }
    return li;
  }));
  $('overview-account').textContent = accountName(current);
};

const useAccount = async (index) => {
  current = index;
  wallet = null;
  renderAccounts();
  renderPicker();
  for (const id of ['hot-address', 'cold-address']) { $(id).textContent = 'finding…'; }
  for (const id of ['hot-balance', 'cold-balance']) { $(id).textContent = '–'; }
  await paint();
  await refresh();
};

// A name for an account: what the person typed, trimmed and at most 40 characters, or null.
const askName = (question, initial) => {
  const name = (prompt(question, initial) ?? '').trim().slice(0, 40);
  return name === '' ? null : name;
};

$('account').addEventListener('change', () => useAccount(Number($('account').value)).catch((e) => setStatus(e.message, 'bad')));

$('add-account').addEventListener('click', async () => {
  const index = Math.max(...unlocked.data.accounts.map((a) => a.index)) + 1;
  const name = askName('Name for the new account:', `Account ${index + 1}`);
  if (name === null) { return; }
  unlocked.data.accounts.push({ index, name });
  await save();
  setStatus(`Account "${name}" created.`, 'good');
  go('overview');
  await useAccount(index);
});

$('rename-account').addEventListener('click', async () => {
  const name = askName('New name for this account:', accountName(current));
  if (name === null) { return; }
  unlocked.data.accounts.find((a) => a.index === current).name = name;
  await save();
  renderAccounts();
  renderPicker();
});

// ---- the unlocked wallet ---------------------------------------------------------------------------------------------

const addressAt = async (kind, index, account = current) => {
  if (!derivedFor.has(account)) { derivedFor.set(account, { hot: [], cold: [] }); }
  const list = derivedFor.get(account)[kind];
  while (list.length <= index) {
    if (kind === 'cold') { await paint(); } // SLH-DSA key generation: about 0.3 s per address
    // Another scan may have derived more while this one waited: number the next address only now, so no index is
    // derived twice.
    if (list.length > index) { break; }
    const child = childSeed(accountSeed(walletSeed(), account), list.length);
    list.push(kind === 'hot' ? addressFromSeed(child) : coldAddressFromSeed(child));
  }
  return list[index];
};

// Ask the node about this wallet's addresses until GAP in a row were never paid. Each round derives only as many as
// could still complete that run: cold addresses are slow to derive.
const scan = async (kind, account = current) => {
  const found = [];
  for (let unpaid = 0; unpaid < GAP;) {
    const batch = [];
    for (let i = 0; i < GAP - unpaid; i++) { batch.push(await addressAt(kind, found.length + i, account)); }
    for (const a of (await api('/addresses', { addresses: batch })).addresses) {
      found.push({ ...a, index: found.length });
      unpaid = a.used ? 0 : unpaid + 1;
    }
  }
  return found;
};

// The first address of this kind that was never paid (and isn't in `avoid`): where the next payment goes.
const fresh = (kind, avoid = []) => wallet[kind].find((a) => !a.used && !avoid.includes(a.address)).address;

const refresh = async () => {
  if (!unlocked) { return; }
  const account = current;
  const scanned = { hot: await scan('hot'), cold: await scan('cold') };
  const spent = await spentByPool().catch(() => new Set());
  if (!unlocked || account !== current) { return; } // locked, or another account chosen, meanwhile
  wallet = scanned;
  spentNow = spent;
  const sum = (kind) => wallet[kind].flatMap((a) => a.unspentTxOuts).reduce((s, u) => s + u.amount, 0);
  $('hot-address').textContent = checksumAddress(fresh('hot')); // as people should copy it: with its checksum
  $('cold-address').textContent = checksumAddress(fresh('cold'));
  $('hot-address-link').href = `#address/${fresh('hot')}`;
  $('cold-address-link').href = `#address/${fresh('cold')}`;
  renderCoins();
  $('hot-balance').textContent = String(sum('hot'));
  $('cold-balance').textContent = String(sum('cold'));
  setFromBalances({ hot: sum('hot'), cold: sum('cold') });
};

// The overview's coins: each unspent output of this account, newest address first, with the transaction that paid it.
// With the offer to combine them, when the account holds more spendable hot coins than CONSOLIDATE_ABOVE.
const outpoint = (u) => `${u.txOutId}:${u.txOutIndex}`;
const renderCoins = () => {
  const coins = ['hot', 'cold'].flatMap((kind) => wallet[kind].flatMap((a) => a.unspentTxOuts.map((u) => ({ ...u, kind, index: a.index }))));
  $('no-coins').hidden = coins.length > 0;
  $('coins').replaceChildren(...coins.reverse().map((c) => h('li', {},
    h('span', {}, h('b', {}, c.amount), ` ${c.kind}, address #${c.index}`,
      spentNow.has(outpoint(c)) ? h('span', { class: 'muted' }, ' (being spent)') : null),
    h('a', { href: `#tx/${c.txOutId}` }, h('code', {}, `${c.txOutId.slice(0, 12)}…:${c.txOutIndex}`)))));
  const spendable = coins.filter((c) => c.kind === 'hot' && !spentNow.has(outpoint(c))).length;
  $('combine-row').hidden = spendable <= CONSOLIDATE_ABOVE;
  $('combine-text').textContent = `This account holds ${spendable} hot coins, and one payment can spend at most `
    + `${MAX_INPUTS.hot}. Combine up to ${MAX_INPUTS.hot} of them into one, so that a payment never needs more.`;
  const hot = coins.filter((c) => c.kind === 'hot').length;
  if (coinCounts.get(current) !== hot) { coinCounts.set(current, hot); renderAccounts(); }
};

// After unlocking: how many hot coins each other account holds, so the Accounts view can say which to combine.
const countCoins = async () => {
  for (const a of unlocked.data.accounts.filter((x) => x.index !== current)) {
    const found = await scan('hot', a.index);
    if (!unlocked) { return; }
    coinCounts.set(a.index, found.reduce((n, x) => n + x.unspentTxOuts.length, 0));
  }
  renderAccounts();
};

// The send form's "From" choice, with each kind's balance when known.
const setFromBalances = (balances) => {
  for (const o of $('from').options) {
    const name = o.value === 'hot' ? 'Hot' : 'Cold';
    o.textContent = balances ? `${name}: ${balances[o.value]}` : name;
  }
};

// The menu's wallet parts: the account picker and Lock.
const setUnlocked = (open) => {
  document.body.classList.toggle('unlocked', open);
  $('account-pick').hidden = !open;
  $('sidebar-foot').hidden = !open;
};

const openMain = async (u) => {
  unlocked = u;
  derivedFor.clear();
  lastActivity = Date.now();
  setUnlocked(true);
  route(); // the view the URL names: the overview, unless it names another
  await useAccount(0);
  await renderContacts();
  countCoins().catch(() => { /* locked meanwhile, or the node unreachable: no marks */ });
  if (!$('view-explorer').hidden) { route(); } // again, now that the wallet knows its addresses: with its names for them
  document.body.dataset.ready = 'true';
  // Default the fee to what testnet miners ask (1), or more if this node asks more. A node that relays fee-0
  // payments may still find no miner that takes them; such a payment waits an hour in the pools, then is dropped.
  const fees = await api('/fees').catch(() => ({ minRelayFee: 0 }));
  $('fee').value = String(Math.max(1, fees.minRelayFee));
  // Offer the faucet button if this node runs a faucet (GET /faucet answers 404 otherwise).
  const faucet = await api('/faucet').catch(() => null);
  $('faucet-row').hidden = faucet === null;
  if (faucet !== null) { $('faucet').textContent = `Get ${faucet.amount} test coins`; }
};

// A payment is chosen, reviewed, then signed: nothing is signed before the person has seen what will happen.
//
// Choosing: coins from the oldest addresses first, skipping coins a waiting transaction already spends. As in the
// node's wallet, all of an address's coins go together when they fit in one transaction (spending reveals its public
// keys: nothing should stay behind them), and the change goes to a fresh address.
const spentByPool = async () => new Set((await api('/transactionPool')).flatMap((tx) => tx.txIns.map((i) => `${i.txOutId}:${i.txOutIndex}`)));

// Coins for `need`, as src/wallet.ts picks them. With more spendable hot coins than CONSOLIDATE_ABOVE, further whole
// addresses follow while they fit, oldest first: merged into the change (`extra` of them).
const pickCoins = (kind, need, spent) => {
  const limit = MAX_INPUTS[kind];
  const addresses = wallet[kind].map((a) => ({ index: a.index, coins: a.unspentTxOuts.filter((u) => !spent.has(outpoint(u))) }))
    .filter((a) => a.coins.length > 0);
  const picked = [];
  let total = 0, next = 0;
  for (; next < addresses.length && total < need; next++) {
    const { index, coins } = addresses[next];
    const whole = picked.length + coins.length <= limit;
    for (const u of coins) {
      if (picked.length === limit || (!whole && total >= need)) { break; }
      picked.push({ ...u, index });
      total += u.amount;
    }
  }
  const needed = picked.length;
  const sweep = kind === 'hot' && addresses.reduce((n, a) => n + a.coins.length, 0) > CONSOLIDATE_ABOVE;
  for (; sweep && total >= need && next < addresses.length; next++) {
    const { index, coins } = addresses[next];
    if (picked.length + coins.length <= limit) {
      for (const u of coins) { picked.push({ ...u, index }); total += u.amount; }
    }
  }
  const available = addresses.flatMap((a) => a.coins).reduce((s, u) => s + u.amount, 0);
  return { picked, total, extra: picked.length - needed, limit, available };
};

const planPayment = async (receiver, amount, fromCold, fee) => {
  await refresh(); // the latest coins, and which addresses are still fresh
  const kind = fromCold ? 'cold' : 'hot';
  const need = amount + fee;
  const { picked, total, extra, limit, available } = pickCoins(kind, need, await spentByPool());
  if (total < need) {
    throw Error(available >= need
      ? `this payment needs more than ${limit} coins, the most one transaction can spend: combine your coins first `
        + '(on the overview), then pay once that is in a block'
      : `not enough coins: ${available} available, ${need} needed with the fee`);
  }
  const balance = wallet[kind].flatMap((a) => a.unspentTxOuts).reduce((s, u) => s + u.amount, 0);
  return { account: current, kind, receiver, amount, fee, picked, extra, change: total - need, changeTo: fresh(kind, [receiver]), balance };
};

// Combining: up to 12 of the account's hot coins (oldest first, whole addresses) into one at a fresh address of the
// same account, less the fee. A payment to yourself, reviewed and signed like any other.
const planCombine = async () => {
  await refresh();
  const fee = Number($('fee').value) || 0;
  const { picked, total } = pickCoins('hot', 0, await spentByPool());
  if (picked.length < 2 || total <= fee) { throw Error('Nothing to combine: this account holds few spendable hot coins.'); }
  const balance = wallet.hot.flatMap((a) => a.unspentTxOuts).reduce((s, u) => s + u.amount, 0);
  return { account: current, kind: 'hot', receiver: fresh('hot'), amount: total - fee, fee, picked, extra: 0, change: 0,
    changeTo: null, balance, combine: true };
};
$('combine').addEventListener('click', async () => {
  try {
    const p = await planCombine();
    go('send');
    await showReview(p);
  } catch (e) {
    setStatus(e.message, 'bad');
  }
});

// Signing what was reviewed. The fee is whatever the inputs hold beyond the payment and the change.
const signPayment = async (p) => {
  const tx = {
    txIns: p.picked.map((u) => ({ txOutId: u.txOutId, txOutIndex: u.txOutIndex, witness: null })),
    txOuts: [{ address: p.receiver, amount: p.amount }],
  };
  if (p.change > 0) { tx.txOuts.push({ address: p.changeTo, amount: p.change }); }
  tx.id = getTransactionId(tx);
  // Each address signs with its own keys. Its inputs all sign the same id, so one signature serves them all.
  const witnesses = new Map();
  for (const [i, u] of p.picked.entries()) {
    if (!witnesses.has(u.index)) {
      await paint();
      const child = childSeed(accountSeed(walletSeed(), p.account), u.index);
      witnesses.set(u.index, p.kind === 'cold' ? signCold(child, tx.id) : signHybrid(child, tx.id));
    }
    tx.txIns[i].witness = witnesses.get(u.index);
  }
  const bytes = encodeTransaction(tx).length;
  if (bytes > MAX_TX_BYTES) {
    throw Error(`this payment needs ${p.picked.length} inputs (${bytes} bytes), over the node's 64 KiB limit: ` +
      'combine your coins first (on the overview)');
  }
  return { tx, bytes };
};

// Which of this wallet's accounts an address belongs to, as far as they have been looked at.
const whose = (address) => {
  for (const [account, d] of derivedFor) {
    if (d.hot.includes(address) || d.cold.includes(address)) { return account; }
  }
  return null;
};

const setSendForm = (enabled) => {
  for (const el of $('send').elements) { el.disabled = !enabled; }
};

// The review: what leaves which account, where it goes, what is left, and anything that looks wrong.
const showReview = async (p) => {
  const [info] = (await api('/addresses', { addresses: [p.receiver] })).addresses;
  const mine = whose(p.receiver);
  const rows = p.combine ? [
    ['From', `${accountName(p.account)}, hot`],
    ['Combine', `${p.picked.length} coins into one, at a fresh address of this account`],
    ['Fee', String(p.fee)],
    ['Hot balance after', String(p.balance - p.fee)],
  ] : [
    ['From', `${accountName(p.account)}, ${p.kind}`],
    ['To', (contactFor(p.receiver) ? `${contactFor(p.receiver).name}: ` : '') + checksumAddress(p.receiver)
      + (mine === null ? '' : ` (your account "${accountName(mine)}")`)],
    ['Amount', String(p.amount)],
    ['Fee', String(p.fee)],
    ['Total', String(p.amount + p.fee)],
    [`${p.kind === 'hot' ? 'Hot' : 'Cold'} balance after`, String(p.balance - p.amount - p.fee)],
    ...(p.extra > 0 ? [['Coins spent', `${p.picked.length}: ${p.extra} more than the payment needs, merged into your change `
      + '(this account holds many coins)']] : []),
  ];
  $('review-details').replaceChildren(...rows.flatMap(([k, v]) => [h('dt', {}, k),
    h('dd', {}, v, k === 'To' ? [' ', h('a', { href: `#address/${p.receiver}` }, 'on the chain')] : null)]));
  const warnings = [];
  if (p.combine) {
    warnings.push('Combining shows on the chain that these addresses belong to one wallet (spending them later would show it too).');
  } else if (info.used && mine === null) {
    const contact = contactFor(p.receiver);
    warnings.push('This address was already paid. Wallets hand out a new address for every payment: ask ' +
      (contact ? `${contact.name} for a fresh one, and update the contact` : 'the receiver for a fresh one') +
      '. Paying an address again links your payments, and if its owner has spent from it, its keys are already public.');
  }
  if (mine === p.account && !p.combine) { warnings.push('This address belongs to this same account: you would pay yourself, and only the fee would leave.'); }
  if (p.fee > p.amount) { warnings.push('The fee is more than the amount.'); }
  if (p.fee === 0) { warnings.push('With no fee, miners may never include this payment; it would be dropped after an hour.'); }
  $('review-warnings').replaceChildren(...warnings.map((w) => Object.assign(document.createElement('li'), { textContent: w })));
  plan = p;
  setSendForm(false);
  $('review').hidden = false;
  $('confirm-send').focus();
};

$('send').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('receiver').value.trim();
  const receiver = parseAddress(input);
  const amount = Number($('amount').value);
  const fee = Number($('fee').value);
  if (receiver === null) {
    setStatus(/^0[12][0-9a-fA-F]{64}$/.test(input)
      ? 'This address has a typo: the case of its letters doesn\'t match its checksum. Copy it again from the receiver.'
      : 'The receiver must be a 01… or 02… address (66 hex characters).', 'bad');
    return;
  }
  if (!Number.isSafeInteger(fee) || fee < 0) { setStatus('The fee must be a whole number, 0 or more.', 'bad'); return; }
  if (!Number.isSafeInteger(amount) || amount <= 0) { setStatus('The amount must be a positive whole number.', 'bad'); return; }
  setStatus('');
  try {
    await showReview(await planPayment(receiver, amount, $('from').value === 'cold', fee));
  } catch (e) {
    setStatus(e.message, 'bad');
  }
});

// ---- contacts -----------------------------------------------------------------------------------------------------------
// Kept in the wallet file, encrypted (they say who you pay). A contact's address is the last one that person gave: the
// list marks those already paid, so the next payment asks them for a fresh one.

const contactFor = (address) => unlocked?.data.contacts.find((c) => c.address === address) ?? null;
let editing = null; // the contact being edited, or null when adding

const renderContacts = async () => {
  const contacts = unlocked.data.contacts.slice().sort((a, b) => a.name.localeCompare(b.name));
  $('no-contacts').hidden = contacts.length > 0;
  const paid = contacts.length === 0 ? new Set()
    : new Set((await api('/addresses', { addresses: contacts.map((c) => c.address) })).addresses.filter((a) => a.used).map((a) => a.address));
  if (!unlocked) { return; }
  $('contacts').replaceChildren(...contacts.map((c) => {
    const li = document.createElement('li');
    li.dataset.name = c.name;
    const left = document.createElement('div');
    left.append(Object.assign(document.createElement('div'), { className: 'who', textContent: c.name }),
      h('a', { href: `#address/${c.address}` }, h('code', {}, checksumAddress(c.address))));
    if (c.note) { left.append(Object.assign(document.createElement('div'), { className: 'muted', textContent: c.note })); }
    if (paid.has(c.address)) {
      left.append(Object.assign(document.createElement('div'), { className: 'stale', textContent: 'Already paid: ask for a fresh address' }));
    }
    const buttons = document.createElement('div');
    buttons.className = 'row';
    const button = (label, action) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
      b.addEventListener('click', action);
      return b;
    };
    buttons.append(button('Pay', () => payTo(c.address)), button('Edit', () => editContact(c)), button('Remove', () => removeContact(c)));
    li.append(left, buttons);
    return li;
  }));
  renderPicker();
};

// The "To" picker: contacts, then this wallet's other accounts.
const renderPicker = () => {
  const keep = $('to-pick').value;
  const first = $('to-pick').options[0];
  const group = (label, options) => {
    const g = Object.assign(document.createElement('optgroup'), { label });
    g.append(...options);
    return g;
  };
  const contacts = unlocked.data.contacts.slice().sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => Object.assign(document.createElement('option'), { value: `contact:${c.address}`, textContent: c.name }));
  const accounts = unlocked.data.accounts.filter((a) => a.index !== current).sort((a, b) => a.index - b.index)
    .map((a) => Object.assign(document.createElement('option'), { value: `account:${a.index}`, textContent: a.name }));
  $('to-pick').replaceChildren(first, ...(contacts.length ? [group('Contacts', contacts)] : []),
    ...(accounts.length ? [group('My accounts', accounts)] : []));
  $('to-pick').value = [...$('to-pick').querySelectorAll('option')].some((o) => o.value === keep) ? keep : '';
};

const payTo = (address) => {
  go('send');
  $('receiver').value = checksumAddress(address);
  $('to-pick').value = `contact:${address}`;
  $('amount').focus();
};

$('to-pick').addEventListener('change', async () => {
  const [kind, value] = $('to-pick').value.split(':');
  if (kind === 'contact') { $('receiver').value = checksumAddress(value); }
  if (kind === 'account') {
    // Another account of this wallet: its next fresh hot address.
    setStatus(`Finding a fresh address of "${accountName(Number(value))}"…`);
    const found = await scan('hot', Number(value));
    $('receiver').value = checksumAddress(found.find((a) => !a.used).address);
    setStatus('');
  }
  $('amount').focus();
});
$('receiver').addEventListener('input', () => { $('to-pick').value = ''; });

const editContact = (c) => {
  editing = c;
  $('contact-form-title').textContent = `Edit ${c.name}`;
  $('contact-name').value = c.name;
  $('contact-address').value = checksumAddress(c.address);
  $('contact-note').value = c.note;
  $('contact-cancel').hidden = false;
  $('contact-address').focus();
};

const resetContactForm = () => {
  editing = null;
  $('contact-form').reset();
  $('contact-form-title').textContent = 'Add a contact';
  $('contact-cancel').hidden = true;
};
$('contact-cancel').addEventListener('click', resetContactForm);

$('contact-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('contact-name').value.trim().slice(0, 40);
  const input = $('contact-address').value.trim();
  const address = parseAddress(input);
  const note = $('contact-note').value.trim().slice(0, 200);
  const others = unlocked.data.contacts.filter((c) => c !== editing);
  if (name === '') { setStatus('A contact needs a name.', 'bad'); return; }
  if (others.some((c) => c.name.toLowerCase() === name.toLowerCase())) { setStatus(`There is already a contact called ${name}.`, 'bad'); return; }
  if (address === null) {
    setStatus(/^0[12][0-9a-fA-F]{64}$/.test(input) ? 'This address has a typo: the case of its letters doesn\'t match its checksum.'
      : 'The address must be a 01… or 02… address (66 hex characters).', 'bad');
    return;
  }
  if (whose(address) !== null) { setStatus('That address is in this wallet: your accounts are listed already.', 'bad'); return; }
  const contact = { name, address, note };
  unlocked.data.contacts = editing ? unlocked.data.contacts.map((c) => (c === editing ? contact : c)) : [...unlocked.data.contacts, contact];
  await save();
  setStatus(editing ? `Contact ${name} updated.` : `Contact ${name} saved.`, 'good');
  resetContactForm();
  await renderContacts();
});

const removeContact = async (c) => {
  if (!confirm(`Remove ${c.name} from your contacts?`)) { return; }
  unlocked.data.contacts = unlocked.data.contacts.filter((x) => x !== c);
  await save();
  setStatus(`Contact ${c.name} removed.`);
  await renderContacts();
};

$('review-back').addEventListener('click', () => {
  plan = null;
  $('review').hidden = true;
  setSendForm(true);
});

$('confirm-send').addEventListener('click', async () => {
  const p = plan;
  $('confirm-send').disabled = true;
  setStatus(p.kind === 'cold' ? 'Signing with SLH-DSA: this takes a few seconds…' : 'Signing…');
  await paint();
  try {
    const { tx, bytes } = await signPayment(p);
    await api('/transaction', tx);
    payments.unshift({ id: tx.id, amount: p.amount, to: p.receiver, state: 'waiting', combined: p.combine ? p.picked.length : 0 });
    renderPayments();
    setStatus(`${p.combine ? `Combined ${p.picked.length} coins into ${p.amount}` : `Sent ${p.amount}`} in transaction `
      + `${tx.id.slice(0, 16)}… (${bytes.toLocaleString()} bytes). It counts once a block includes it.`, 'good');
    $('receiver').value = ''; $('amount').value = ''; // keep the fee and the source for the next payment
    plan = null;
    $('review').hidden = true;
    setSendForm(true);
    go('overview'); // where the payment's progress shows
    await refresh();
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    $('confirm-send').disabled = false;
  }
});

// Max: everything this kind can spend in one payment (its first coins, up to the inputs that fit), less the fee.
$('max').addEventListener('click', async () => {
  try {
    await refresh();
    const kind = $('from').value, spent = await spentByPool(), fee = Number($('fee').value) || 0;
    const coins = wallet[kind].flatMap((a) => a.unspentTxOuts).filter((u) => !spent.has(`${u.txOutId}:${u.txOutIndex}`));
    const max = coins.slice(0, MAX_INPUTS[kind]).reduce((s, u) => s + u.amount, 0) - fee;
    if (max <= 0) { setStatus('Nothing to send: no coins beyond the fee.', 'bad'); return; }
    $('amount').value = String(max);
    setStatus(coins.length > MAX_INPUTS[kind] ? `The most one payment can carry (${MAX_INPUTS[kind]} coins).` : '');
  } catch (e) {
    setStatus(e.message, 'bad');
  }
});

// Each payment until a block includes it: waiting in the pool, then confirmed (or dropped: not mined within the
// hour a pool keeps it, or replaced; its coins are then free again). The node answers both in one question.
const STATE_TEXT = { waiting: 'waiting to be mined…', confirmed: 'confirmed', dropped: 'dropped, not mined: its coins are free again' };
const stateText = (p) => (p.state === 'confirmed' ? `confirmed in block ${p.block}` : STATE_TEXT[p.state]);
const renderPayments = () => {
  $('no-payments').hidden = payments.length > 0;
  $('payments').replaceChildren(...payments.map((p) => {
    const li = document.createElement('li');
    const link = Object.assign(document.createElement('a'), { href: `#tx/${p.id}`, textContent: p.id.slice(0, 12) + '…' });
    const to = contactFor(p.to)?.name ?? `${checksumAddress(p.to).slice(0, 12)}…`;
    li.append(p.combined ? `${p.combined} coins combined into ${p.amount}: ${stateText(p)} ` : `${p.amount} to ${to}: ${stateText(p)} `, link);
    li.dataset.state = p.state;
    return li;
  }));
};
const trackPayments = async () => {
  let changed = false;
  for (const p of payments.filter((x) => x.state === 'waiting')) {
    const res = await fetch(`/transaction/${p.id}`); // where it stands: in the pool, in a block, or neither
    if (res.status === 404) {
      p.state = 'dropped';
      changed = true;
    } else if (res.ok) {
      const tx = await res.json();
      if (tx.block !== null) { Object.assign(p, { state: 'confirmed', block: tx.block.index }); changed = true; }
    }
  }
  if (changed) {
    renderPayments();
    await refresh();
  }
};
setInterval(() => { if (unlocked) { trackPayments().catch(() => { /* the next round asks again */ }); } }, 5000);

$('faucet').addEventListener('click', async () => {
  $('faucet').disabled = true;
  try {
    const { id, amount } = await api('/faucet', { address: fresh('hot') });
    setStatus(`The faucet sent ${amount} coins in transaction ${id.slice(0, 16)}…. They count once a block includes them.`, 'good');
    await refresh(); // that address is paid now: show the next one
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    $('faucet').disabled = false;
  }
});

$('refresh').addEventListener('click', () => refresh().catch((e) => setStatus(e.message, 'bad')));

// Copy to the clipboard, or (where the page may not use it) select the text so a Ctrl+C copies it.
const copy = async (id) => {
  try {
    await navigator.clipboard.writeText($(id).textContent);
    setStatus('Copied.', 'good');
  } catch {
    const range = document.createRange();
    range.selectNodeContents($(id));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    setStatus('Selected: press Ctrl+C (⌘C on a Mac) to copy.');
  }
};
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => copy(button.dataset.copy));
}

// ---- start -------------------------------------------------------------------------------------------------------------

$('origin').textContent = location.origin;
// Creating or unlocking a wallet over an insecure page would hand it to anyone on the network path; the explorer, public,
// works anyway.
gate = !window.isSecureContext ? 'insecure'
  : localStorage.getItem(WALLET_KEY) ? 'unlock' : localStorage.getItem(LEGACY_KEY) ? 'migrate' : 'welcome';
route();
refreshChain();
