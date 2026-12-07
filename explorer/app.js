// Naivecoin-PQ block explorer. It only reads the node's public API. Views are addressed by the URL hash, so they can be
// linked and bookmarked: # (latest blocks), #blocks/<from>, #block/<hash>, #tx/<id>, #address/<address>.
const PAGE = 20;
const $ = (id) => document.getElementById(id);

const api = async (path) => {
  const res = await fetch(path);
  const text = await res.text();
  if (!res.ok) { throw Error(text || res.statusText); }
  return JSON.parse(text);
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const short = (h) => (h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-6)}` : h);
const link = (type, value, label) => `<a href="#${type}/${esc(value)}"><code>${esc(label ?? short(value))}</code></a>`;
// Sizes in bytes of the binary encoding (src/encoding.ts), the ones the node's limits count. Every field has a fixed
// width, so the size follows from the JSON without encoding anything: a transaction is two counts (8), 37 per input
// (txOutId, txOutIndex, witness type) plus its keys and signatures (half their hex length), and 41 per output
// (address, amount); a block is 60 around its transactions.
const txBytes = (tx) => 8 + 41 * tx.txOuts.length
  + tx.txIns.reduce((n, i) => n + 37 + (i.witness === null ? 0 : Object.values(i.witness).join('').length / 2), 0);
const bytes = (x) => (x.data ? 60 + x.data.reduce((n, tx) => n + txBytes(tx), 0) : txBytes(x)).toLocaleString();
const time = (ts) => new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const kindOfAddress = (a) => (a.startsWith('02') ? '<span class="tag cold">cold</span>' : '<span class="tag hot">hot</span>');
const kindOfWitness = (w) => (w === null ? 'coinbase'
  : w.slhSig ? '<span class="tag cold">SLH-DSA</span>' : '<span class="tag hot">ECDSA + ML-DSA</span>');

const outputsTable = (tx) => `<table><thead><tr><th>#</th><th>Address</th><th class="num">Amount</th></tr></thead><tbody>${
  tx.txOuts.map((o, i) => `<tr><td>${i}</td><td>${kindOfAddress(o.address)} ${link('address', o.address)}</td><td class="num">${o.amount}</td></tr>`).join('')
}</tbody></table>`;

const inputsTable = (tx) => (tx.txIns[0]?.witness === null
  ? '<p class="muted">Coinbase: new coins (block reward plus fees), no inputs.</p>'
  : `<table><thead><tr><th>Spends</th><th>Signed with</th></tr></thead><tbody>${
    tx.txIns.map((i) => `<tr><td>${link('tx', i.txOutId)}:${i.txOutIndex}</td><td>${kindOfWitness(i.witness)}</td></tr>`).join('')
  }</tbody></table>`);

const views = {
  async blocks(fromText) {
    const info = await api('/info');
    const from = fromText === undefined ? Math.max(0, info.height - PAGE + 1) : Number(fromText);
    const blocks = await api(`/blocks?from=${from}&limit=${PAGE}&summary=1`); // no transactions: a few KB, not 40 MB
    const rows = blocks.slice().reverse().map((b) => `<tr><td class="num">${link('block', b.hash, String(b.index))}</td>
      <td>${time(b.timestamp)}</td><td class="num">${b.txs}</td><td class="num">${b.bytes.toLocaleString()}</td>
      <td class="num">${b.difficulty}</td><td>${link('block', b.hash)}</td></tr>`).join('');
    const newer = from + PAGE <= info.height ? `<a href="#blocks/${Math.min(from + PAGE, info.height - PAGE + 1)}">← Newer</a>` : '<span></span>';
    const older = from > 0 ? `<a href="#blocks/${Math.max(0, from - PAGE)}">Older →</a>` : '<span></span>';
    return `<section><h2>Blocks</h2><table id="blocks"><thead><tr><th class="num">Height</th><th>Time</th><th class="num">Txs</th>
      <th class="num">Bytes</th><th class="num">Difficulty</th><th>Hash</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="pager">${newer}${older}</div></section>`;
  },

  async block(hash) {
    const b = await api(`/block/${encodeURIComponent(hash)}`);
    const txs = b.data.map((tx, i) => `<section><h2>${i === 0 ? 'Coinbase' : `Transaction ${i}`}: ${link('tx', tx.id)}</h2>
      ${inputsTable(tx)}${outputsTable(tx)}<p class="muted">${bytes(tx)} bytes</p></section>`).join('');
    return `<section id="block"><h2>Block ${b.index}</h2><dl>
      <dt>Hash</dt><dd><code>${esc(b.hash)}</code></dd>
      <dt>Previous</dt><dd>${b.index === 0 ? '— (genesis)' : link('block', b.previousHash, b.previousHash)}</dd>
      <dt>Time</dt><dd>${time(b.timestamp)}</dd>
      <dt>Difficulty</dt><dd>${b.difficulty} leading zero bits (nonce ${b.nonce})</dd>
      <dt>Size</dt><dd>${bytes(b)} bytes, ${b.data.length} transactions</dd></dl></section>${txs}`;
  },

  async tx(id) {
    const tx = await api(`/transaction/${encodeURIComponent(id)}`);
    return `<section id="tx"><h2>Transaction <code>${esc(short(tx.id))}</code></h2><dl>
      <dt>Id</dt><dd><code>${esc(tx.id)}</code></dd><dt>Size</dt><dd>${bytes(tx)} bytes</dd></dl></section>
      <section><h2>Inputs</h2>${inputsTable(tx)}</section><section><h2>Outputs</h2>${outputsTable(tx)}</section>`;
  },

  async address(address) {
    const { unspentTxOuts } = await api(`/address/${encodeURIComponent(address)}`);
    const balance = unspentTxOuts.reduce((s, u) => s + u.amount, 0);
    const rows = unspentTxOuts.map((u) => `<tr><td>${link('tx', u.txOutId)}:${u.txOutIndex}</td><td class="num">${u.amount}</td></tr>`).join('');
    return `<section id="address"><h2>Address ${kindOfAddress(address)}</h2><dl>
      <dt>Address</dt><dd><code>${esc(address)}</code></dd><dt>Balance</dt><dd><b id="balance">${balance}</b> in ${unspentTxOuts.length} unspent outputs</dd>
      </dl></section><section><h2>Unspent outputs</h2><table><thead><tr><th>Output</th><th class="num">Amount</th></tr></thead>
      <tbody>${rows}</tbody></table></section>`;
  },
};

const renderSummary = async () => {
  const i = await api('/info');
  $('summary').innerHTML = `<span>Height <b id="height">${i.height}</b></span><span>Next difficulty <b>${i.difficulty}</b></span>
    <span>Pool <b>${i.poolSize}</b> transactions</span><span>Peers <b>${i.peers}</b></span>`;
};

const render = async () => {
  const [name, arg] = decodeURIComponent(location.hash.slice(1)).split('/');
  const view = { block: 'block', tx: 'tx', address: 'address', blocks: 'blocks' }[name] ?? 'blocks';
  $('error').textContent = '';
  delete document.body.dataset.view;
  try {
    await renderSummary();
    $('view').innerHTML = await views[view](arg);
    document.body.dataset.view = view;
  } catch (e) {
    $('view').innerHTML = '';
    $('error').textContent = e.message;
    document.body.dataset.view = 'error';
  }
};

// Search: a 66-character hex string is an address; a 64-character one is a block hash or else a transaction id.
$('search').addEventListener('submit', async (event) => {
  event.preventDefault();
  const q = $('query').value.trim().toLowerCase();
  if (/^0[12][0-9a-f]{64}$/.test(q)) { location.hash = `address/${q}`; return; }
  if (!/^[0-9a-f]{64}$/.test(q)) { $('error').textContent = 'Enter a block hash, a transaction id (64 hex characters) or an address (66).'; return; }
  const isBlock = await fetch(`/block/${q}`).then((r) => r.ok);
  location.hash = `${isBlock ? 'block' : 'tx'}/${q}`;
});

window.addEventListener('hashchange', render);
render();
