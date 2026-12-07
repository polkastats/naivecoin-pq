// Naivecoin-PQ browser wallet. The seed, the keys and the signing stay in this page: it reads public data from the
// node's API and sends the node nothing but signed transactions. crypto.js is the node's own compiled src/crypto.ts,
// so addresses, transaction ids and signatures are computed by exactly the code the node verifies with. encoding.js
// (src/encoding.ts) measures a transaction the way the node does: in bytes of its binary encoding.
//
// Like the node's wallet (src/wallet.ts), it pays each address once: many addresses from one seed (childSeed), and every
// payment received and every change output goes to a fresh one, never paid before.
import { addressFromSeed, childSeed, coldAddressFromSeed, getTransactionId, newSeed, signCold, signHybrid } from './crypto.js';
import { encodeTransaction } from './encoding.js';

const STORAGE_KEY = 'naivecoin-pq-seed';
const MAX_TX_BYTES = 64 * 1024; // the node's limit in binary bytes (src/transaction.ts)
const MAX_INPUTS = { hot: 12, cold: 8 }; // as many as fit in MAX_TX_BYTES
const GAP = 5; // unpaid addresses in a row that end the search for more, as in src/wallet.ts
const $ = (id) => document.getElementById(id);

let seed = localStorage.getItem(STORAGE_KEY);
let derived = { hot: [], cold: [] }; // the open seed's addresses, by index
let wallet = null; // { hot, cold }: per address, in index order, { address, index, used, unspentTxOuts }

const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? undefined
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { throw Error(text || res.statusText); }
  return text ? JSON.parse(text) : null;
};

const setStatus = (message, kind = '') => { $('status').textContent = message; $('status').className = kind; };
const paint = () => new Promise((resolve) => setTimeout(resolve, 30)); // let the page update before slow crypto

const addressAt = async (kind, index) => {
  const list = derived[kind];
  while (list.length <= index) {
    if (kind === 'cold') { await paint(); } // SLH-DSA key generation: about 0.3 s per address
    // Another scan may have derived more while this one waited: number the next address only now, so no index is
    // derived twice.
    if (list.length > index) { break; }
    const child = childSeed(seed, list.length);
    list.push(kind === 'hot' ? addressFromSeed(child) : coldAddressFromSeed(child));
  }
  return list[index];
};

// Ask the node about this wallet's addresses until GAP in a row were never paid. Each round derives only as many as
// could still complete that run: cold addresses are slow to derive.
const scan = async (kind) => {
  const found = [];
  for (let unpaid = 0; unpaid < GAP;) {
    const batch = [];
    for (let i = 0; i < GAP - unpaid; i++) { batch.push(await addressAt(kind, found.length + i)); }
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
  wallet = { hot: await scan('hot'), cold: await scan('cold') };
  const sum = (kind) => wallet[kind].flatMap((a) => a.unspentTxOuts).reduce((s, u) => s + u.amount, 0);
  $('hot-address').textContent = fresh('hot');
  $('cold-address').textContent = fresh('cold');
  $('hot-balance').textContent = String(sum('hot'));
  $('cold-balance').textContent = String(sum('cold'));
};

// Build and sign a payment entirely in the page, from the oldest addresses first. Coins already being spent by a pool
// transaction are skipped. As in the node's wallet, all of an address's coins go together when they fit in one
// transaction (spending reveals its public keys: nothing should stay behind them), and the change goes to a fresh
// address.
const buildPayment = async (receiver, amount, fromCold, fee) => {
  await refresh(); // the latest coins, and which addresses are still fresh
  const kind = fromCold ? 'cold' : 'hot';
  const pool = await api('/transactionPool');
  const pending = new Set(pool.flatMap((tx) => tx.txIns.map((txIn) => `${txIn.txOutId}:${txIn.txOutIndex}`)));
  const need = amount + fee, limit = MAX_INPUTS[kind];
  const picked = [];
  let total = 0;
  for (const a of wallet[kind]) {
    if (total >= need) { break; }
    const coins = a.unspentTxOuts.filter((u) => !pending.has(`${u.txOutId}:${u.txOutIndex}`));
    const whole = picked.length + coins.length <= limit;
    for (const u of coins) {
      if (picked.length === limit || (!whole && total >= need)) { break; }
      picked.push({ ...u, index: a.index });
      total += u.amount;
    }
  }
  if (total < need) { throw Error(`not enough coins: ${total} available in at most ${limit} inputs, ${need} needed with the fee`); }

  const tx = {
    txIns: picked.map((u) => ({ txOutId: u.txOutId, txOutIndex: u.txOutIndex, witness: null })),
    txOuts: [{ address: receiver, amount }],
  };
  // Whatever the inputs hold beyond the payment and the change is the fee, for the miner.
  if (total > need) { tx.txOuts.push({ address: fresh(kind, [receiver]), amount: total - need }); }
  tx.id = getTransactionId(tx);
  // Each address signs with its own keys. Its inputs all sign the same id, so one signature serves them all.
  const witnesses = new Map();
  for (const [i, u] of picked.entries()) {
    if (!witnesses.has(u.index)) {
      await paint();
      const child = childSeed(seed, u.index);
      witnesses.set(u.index, fromCold ? signCold(child, tx.id) : signHybrid(child, tx.id));
    }
    tx.txIns[i].witness = witnesses.get(u.index);
  }

  const bytes = encodeTransaction(tx).length;
  if (bytes > MAX_TX_BYTES) {
    throw Error(`this payment needs ${picked.length} inputs (${bytes} bytes), over the node's 64 KiB limit: ` +
      'send yourself smaller amounts first to consolidate');
  }
  return { tx, bytes };
};

const render = async () => {
  const open = seed !== null;
  $('setup').hidden = open;
  for (const id of ['wallet', 'send-section', 'seed-section']) { $(id).hidden = !open; }
  if (!open) { wallet = null; return; }
  derived = { hot: [], cold: [] };
  $('seed-value').hidden = true;
  $('seed-value').textContent = seed;
  $('hot-address').textContent = 'finding…';
  $('cold-address').textContent = 'deriving…';
  await paint();
  await refresh();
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

const openSeed = (hex) => {
  seed = hex;
  localStorage.setItem(STORAGE_KEY, seed);
  return render();
};

$('create').addEventListener('click', () => openSeed(newSeed()));

$('import').addEventListener('click', () => {
  const hex = $('import-seed').value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) { alert('A seed is exactly 64 hex characters.'); return; }
  $('import-seed').value = '';
  openSeed(hex);
});

$('forget').addEventListener('click', () => {
  if (!confirm('Forget this wallet? Without the seed, its coins are lost for good.')) { return; }
  localStorage.removeItem(STORAGE_KEY);
  seed = null;
  delete document.body.dataset.ready;
  render();
});

$('reveal').addEventListener('click', () => { $('seed-value').hidden = !$('seed-value').hidden; });
$('refresh').addEventListener('click', () => refresh().catch((e) => setStatus(e.message, 'bad')));

// Copy to the clipboard. Browsers offer navigator.clipboard only on HTTPS or localhost; elsewhere, select the text so
// a Ctrl+C copies it.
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

// Plain HTTP from another machine: anyone on the way can change this page, and with it read the seed. Say so.
$('insecure').hidden = window.isSecureContext;
$('origin').textContent = location.origin;

$('send').addEventListener('submit', async (event) => {
  event.preventDefault();
  const receiver = $('receiver').value.trim();
  const amount = Number($('amount').value);
  const fee = Number($('fee').value);
  const fromCold = $('from').value === 'cold';
  if (!Number.isSafeInteger(fee) || fee < 0) { setStatus('The fee must be a whole number, 0 or more.', 'bad'); return; }
  if (!/^0[12][0-9a-f]{64}$/.test(receiver)) { setStatus('The receiver must be a 01… or 02… address (66 hex characters).', 'bad'); return; }
  if (!Number.isSafeInteger(amount) || amount <= 0) { setStatus('The amount must be a positive whole number.', 'bad'); return; }

  $('send-button').disabled = true;
  setStatus(fromCold ? 'Signing with SLH-DSA: this takes a few seconds…' : 'Signing…');
  await paint();
  try {
    const { tx, bytes } = await buildPayment(receiver, amount, fromCold, fee);
    await api('/transaction', tx);
    setStatus(`Sent ${amount} in transaction ${tx.id.slice(0, 16)}… (${bytes.toLocaleString()} bytes). ` +
      'It counts once a block includes it.', 'good');
    $('receiver').value = ''; $('amount').value = ''; // keep the fee and the source for the next payment
    await refresh();
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    $('send-button').disabled = false;
  }
});

render().catch((e) => setStatus(e.message, 'bad'));
