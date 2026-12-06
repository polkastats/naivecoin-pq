// Naivecoin-PQ browser wallet. The seed, the keys and the signing stay in this page: it reads public data from the
// node's API and sends the node nothing but signed transactions. crypto.js is the node's own compiled src/crypto.ts,
// so addresses, transaction ids and signatures are computed by exactly the code the node verifies with. encoding.js
// (src/encoding.ts) measures a transaction the way the node does: in bytes of its binary encoding.
import { addressFromSeed, coldAddressFromSeed, getTransactionId, newSeed, signCold, signHybrid } from './crypto.js';
import { encodeTransaction } from './encoding.js';

const STORAGE_KEY = 'naivecoin-pq-seed';
const MAX_TX_BYTES = 64 * 1024; // the node's limit in binary bytes (src/transaction.ts)
const $ = (id) => document.getElementById(id);

let seed = localStorage.getItem(STORAGE_KEY);
let wallet = null; // { hot, cold } addresses of the open seed

const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? undefined
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { throw Error(text || res.statusText); }
  return text ? JSON.parse(text) : null;
};

const setStatus = (message, kind = '') => { $('status').textContent = message; $('status').className = kind; };
const paint = () => new Promise((resolve) => setTimeout(resolve, 30)); // let the page update before slow crypto

const unspentOf = async (address) => (await api(`/address/${address}`)).unspentTxOuts;

// Build and sign a payment entirely in the page. Coins already being spent by a pool transaction are skipped, and the
// change goes back to the address the coins came from.
const buildPayment = async (receiver, amount, fromCold, fee) => {
  const from = fromCold ? wallet.cold : wallet.hot;
  const [unspent, pool] = await Promise.all([unspentOf(from), api('/transactionPool')]);
  const pending = new Set(pool.flatMap((tx) => tx.txIns.map((txIn) => `${txIn.txOutId}:${txIn.txOutIndex}`)));
  const picked = [];
  let total = 0;
  for (const u of unspent) {
    if (total >= amount + fee) { break; }
    if (pending.has(`${u.txOutId}:${u.txOutIndex}`)) { continue; }
    picked.push(u);
    total += u.amount;
  }
  if (total < amount + fee) { throw Error(`not enough coins: ${total} available, ${amount + fee} needed with the fee`); }

  const tx = {
    txIns: picked.map((u) => ({ txOutId: u.txOutId, txOutIndex: u.txOutIndex, witness: null })),
    txOuts: [{ address: receiver, amount }],
  };
  // Whatever the inputs hold beyond the payment and the change is the fee, for the miner.
  if (total > amount + fee) { tx.txOuts.push({ address: from, amount: total - amount - fee }); }
  tx.id = getTransactionId(tx);
  // Every input spends the same address and signs the same id, so one signature serves them all.
  const witness = fromCold ? signCold(seed, tx.id) : signHybrid(seed, tx.id);
  for (const txIn of tx.txIns) { txIn.witness = witness; }

  const bytes = encodeTransaction(tx).length;
  if (bytes > MAX_TX_BYTES) {
    throw Error(`this payment needs ${picked.length} inputs (${bytes} bytes), over the node's 64 KiB limit: ` +
      'send yourself smaller amounts first to consolidate');
  }
  return { tx, bytes };
};

const refreshBalances = async () => {
  const sum = (utxos) => utxos.reduce((s, u) => s + u.amount, 0);
  const [hot, cold] = await Promise.all([unspentOf(wallet.hot), unspentOf(wallet.cold)]);
  $('hot-balance').textContent = String(sum(hot));
  $('cold-balance').textContent = String(sum(cold));
};

const render = async () => {
  const open = seed !== null;
  $('setup').hidden = open;
  for (const id of ['wallet', 'send-section', 'seed-section']) { $(id).hidden = !open; }
  if (!open) { wallet = null; return; }
  $('seed-value').hidden = true;
  $('seed-value').textContent = seed;
  $('hot-address').textContent = addressFromSeed(seed);
  $('cold-address').textContent = 'deriving…';
  await paint();
  wallet = { hot: addressFromSeed(seed), cold: coldAddressFromSeed(seed) }; // SLH-DSA key generation: ~0.2 s
  $('cold-address').textContent = wallet.cold;
  document.body.dataset.ready = 'true';
  await refreshBalances();
  // Default the fee to the smallest this node accepts.
  const fees = await api('/fees').catch(() => ({ minRelayFee: 0 }));
  $('fee').value = String(fees.minRelayFee);
  // Offer the faucet button if this node runs a faucet (GET /faucet answers 404 otherwise).
  const faucet = await api('/faucet').catch(() => null);
  $('faucet-row').hidden = faucet === null;
  if (faucet !== null) { $('faucet').textContent = `Get ${faucet.amount} test coins`; }
};

$('faucet').addEventListener('click', async () => {
  $('faucet').disabled = true;
  try {
    const { id, amount } = await api('/faucet', { address: wallet.hot });
    setStatus(`The faucet sent ${amount} coins in transaction ${id.slice(0, 16)}…. They count once a block includes them.`, 'good');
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
$('refresh').addEventListener('click', () => refreshBalances().catch((e) => setStatus(e.message, 'bad')));

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', () => navigator.clipboard.writeText($(button.dataset.copy).textContent));
}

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
    await refreshBalances();
  } catch (e) {
    setStatus(e.message, 'bad');
  } finally {
    $('send-button').disabled = false;
  }
});

render().catch((e) => setStatus(e.message, 'bad'));
