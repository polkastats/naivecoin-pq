// The explorer, inside the wallet page: the latest blocks, a block, a transaction, an address. Like the rest of the page
// it only reads this node's public API, and keeps nothing: every view is asked for again when shown. Views are named
// in the URL's fragment, so they can be linked and bookmarked: #blocks, #blocks/<from>, #block/<hash>, #tx/<id>,
// #address/<address>.
//
// The views are built as DOM nodes with their text set as text, never as HTML: this page holds keys, and the chain's
// contents come from anyone. The wallet adds context through `label`: which addresses are its own or a contact's.
import { addressOfWitness, checksumAddress } from './crypto.js';

export const EXPLORER_VIEWS = ['blocks', 'block', 'tx', 'address'];
const PAGE = 20;

const api = async (path, body) => {
  const res = await fetch(path, body === undefined ? undefined
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { throw Error(text || res.statusText); }
  return JSON.parse(text);
};

// An element: h('a', { href: '#x', class: 'tag' }, 'text', child, …). Strings become text nodes, never HTML.
export const h = (tag, props = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') { el.className = v; } else if (k.startsWith('data-')) { el.setAttribute(k, v); } else { el[k] = v; }
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (typeof c === 'number' ? String(c) : c)));
  return el;
};

const short = (s) => (s.length > 20 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s);
const time = (ts) => new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const link = (type, value, label) => h('a', { href: `#${type}/${value}` }, h('code', {}, label ?? short(value)));
// Sizes in bytes of the binary encoding (src/encoding.ts), the ones the node's limits count. Every field has a fixed
// width, so the size follows from the JSON without encoding anything: a transaction is two counts (8), 37 per input
// (txOutId, txOutIndex, witness type) plus its keys and signatures (half their hex length), and 41 per output
// (address, amount); a block is 60 around its transactions.
const txBytes = (tx) => 8 + 41 * tx.txOuts.length
  + tx.txIns.reduce((n, i) => n + 37 + (i.witness ? Object.values(i.witness).join('').length / 2 : 0), 0);
const blockBytes = (b) => 60 + b.data.reduce((n, tx) => n + txBytes(tx), 0);

const kindTag = (address) => (address.startsWith('02') ? h('span', { class: 'tag cold' }, 'cold') : h('span', { class: 'tag hot' }, 'hot'));
const witnessTag = (w) => (w === null ? 'coinbase'
  : w.slhPub ? h('span', { class: 'tag cold' }, 'SLH-DSA') : h('span', { class: 'tag hot' }, 'ECDSA + ML-DSA'));

// An address as people copy it (checksummed), linked, with the wallet's name for it if it has one.
const addressCell = (address, label) => {
  const known = label(address);
  return [kindTag(address), ' ', link('address', address, short(checksumAddress(address))),
    known ? [' ', h('span', { class: known.mine ? 'badge mine' : 'badge' }, known.text)] : null];
};

const table = (headers, rows, props = {}) => h('table', props,
  h('thead', {}, h('tr', {}, headers.map(([text, cls]) => h('th', cls ? { class: cls } : {}, text)))),
  h('tbody', {}, rows));
const dl = (pairs) => h('dl', {}, pairs.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

const outputsTable = (tx, label) => table([['#'], ['To'], ['Amount', 'num']],
  tx.txOuts.map((o, i) => h('tr', {}, h('td', {}, i), h('td', {}, addressCell(o.address, label)), h('td', { class: 'num' }, o.amount))));

// Inputs: the coins spent, and who spent them, as the public keys in each witness spell it.
const inputsTable = (tx, label) => (tx.txIns[0]?.witness === null
  ? h('p', { class: 'muted' }, 'Coinbase: new coins (block reward plus fees), no inputs.')
  : table([['Spends'], ['From'], ['Signed with']], tx.txIns.map((i) => {
    const from = addressOfWitness(i.witness);
    return h('tr', {}, h('td', {}, link('tx', i.txOutId), `:${i.txOutIndex}`),
      h('td', {}, from ? addressCell(from, label) : '?'), h('td', {}, witnessTag(i.witness)));
  })));

const views = {
  async blocks(fromText) {
    const info = await api('/info');
    const from = fromText === undefined ? Math.max(0, info.height - PAGE + 1) : Number(fromText);
    const blocks = await api(`/blocks?from=${from}&limit=${PAGE}&summary=1`); // no transactions: a few KB, not 40 MB
    const rows = blocks.slice().reverse().map((b) => h('tr', {},
      h('td', { class: 'num' }, link('block', b.hash, String(b.index))), h('td', {}, time(b.timestamp)),
      h('td', { class: 'num' }, b.txs), h('td', { class: 'num' }, b.bytes.toLocaleString()),
      h('td', { class: 'num' }, b.difficulty), h('td', {}, link('block', b.hash))));
    const newer = from + PAGE <= info.height ? h('a', { href: `#blocks/${Math.min(from + PAGE, info.height - PAGE + 1)}` }, '← Newer') : h('span');
    const older = from > 0 ? h('a', { href: `#blocks/${Math.max(0, from - PAGE)}` }, 'Older →') : h('span');
    return [h('h2', { tabIndex: -1 }, 'Blocks'),
      h('div', { class: 'card scroll' }, table([['Height', 'num'], ['Time'], ['Txs', 'num'], ['Bytes', 'num'], ['Difficulty', 'num'], ['Hash']],
        rows, { id: 'blocks' }), h('div', { class: 'pager' }, newer, older))];
  },

  async block(hash, label) {
    const b = await api(`/block/${encodeURIComponent(hash)}`);
    return [h('h2', { tabIndex: -1 }, `Block ${b.index}`),
      h('div', { class: 'card', id: 'block' }, dl([
        ['Hash', h('code', {}, b.hash)],
        ['Previous', b.index === 0 ? '— (genesis)' : link('block', b.previousHash, b.previousHash)],
        ['Time', time(b.timestamp)],
        ['Difficulty', `${b.difficulty} leading zero bits (nonce ${b.nonce})`],
        ['Size', `${blockBytes(b).toLocaleString()} bytes, ${b.data.length} transactions`],
      ])),
      b.data.map((tx, i) => h('div', { class: 'card scroll' },
        h('h3', {}, i === 0 ? 'Coinbase: ' : `Transaction ${i}: `, link('tx', tx.id)),
        inputsTable(tx, label), outputsTable(tx, label), h('p', { class: 'muted' }, `${txBytes(tx).toLocaleString()} bytes`)))];
  },

  async tx(id, label) {
    const tx = await api(`/transaction/${encodeURIComponent(id)}`);
    const status = tx.block === null
      ? h('span', { id: 'tx-status', 'data-state': 'waiting' }, 'Waiting in the pool, not in a block yet')
      : h('span', { id: 'tx-status', 'data-state': 'confirmed' }, 'In block ', link('block', tx.block.hash, String(tx.block.index)),
        `, ${tx.confirmations} confirmation${tx.confirmations === 1 ? '' : 's'} (${time(tx.block.timestamp)})`);
    return [h('h2', { tabIndex: -1 }, 'Transaction'),
      h('div', { class: 'card', id: 'tx' }, dl([['Id', h('code', {}, tx.id)], ['Status', status], ['Size', `${txBytes(tx).toLocaleString()} bytes`]])),
      h('div', { class: 'card scroll' }, h('h3', {}, 'Inputs'), inputsTable(tx, label)),
      h('div', { class: 'card scroll' }, h('h3', {}, 'Outputs'), outputsTable(tx, label))];
  },

  async address(address, label) {
    const [a] = (await api('/addresses', { addresses: [address] })).addresses;
    const balance = a.unspentTxOuts.reduce((s, u) => s + u.amount, 0);
    const known = label(address);
    const history = !a.used ? 'Never paid: a fresh address.'
      : a.unspentTxOuts.length === 0 ? 'Paid before, and all spent: its public keys are on the chain.'
        : 'Paid before. Give out a fresh address for the next payment.';
    return [h('h2', { tabIndex: -1 }, 'Address ', kindTag(address)),
      h('div', { class: 'card', id: 'address' }, dl([
        ['Address', h('code', {}, checksumAddress(address))],
        known ? [known.mine ? 'Yours' : 'Contact', known.text] : null,
        ['Balance', [h('b', { id: 'balance' }, balance), ` in ${a.unspentTxOuts.length} unspent outputs`]],
        ['History', history],
      ].filter(Boolean))),
      h('div', { class: 'card scroll' }, h('h3', {}, 'Unspent outputs'), a.unspentTxOuts.length === 0 ? h('p', { class: 'muted' }, 'None.')
        : table([['Output'], ['Amount', 'num']], a.unspentTxOuts.map((u) =>
          h('tr', {}, h('td', {}, link('tx', u.txOutId), `:${u.txOutIndex}`), h('td', { class: 'num' }, u.amount)))))];
  },
};

// A view's content, as nodes. `label(address)` is the wallet's name for an address ({ text, mine }), or null.
export const renderExplorer = async (name, arg, label = () => null) => views[name](arg, label);

// Search: a 66-character hex string is an address; a 64-character one is a block hash or else a transaction id.
// Returns the fragment to go to, or throws with what was wrong.
export const searchTarget = async (input) => {
  const q = input.trim().toLowerCase();
  if (/^0[12][0-9a-f]{64}$/.test(q)) { return `#address/${q}`; }
  if (!/^[0-9a-f]{64}$/.test(q)) { throw Error('Search for a block hash, a transaction id (64 hex characters) or an address (66).'); }
  return `#${(await fetch(`/block/${q}`)).ok ? 'block' : 'tx'}/${q}`;
};

export const chainInfo = () => api('/info');
