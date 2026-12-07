import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newSeed } from '../src/crypto.js';
import { Block, calculateHash, getLatestBlock, isValidNewBlock, MAX_BLOCK_BYTES } from '../src/blockchain.js';
import { encodeBlock } from '../src/encoding.js';
import {
    getAddressFromSeed, getCoinbaseTransaction, getTransactionId, getTxSize, MAX_TX_BYTES, processTransactions, signTxIn,
    Transaction, TxIn, TxOut, UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { addToTransactionPool, getTransactionPool } from '../src/transactionPool.js';
import { inlineScriptHash, ipGroup, isPrivateHost, sendWithin, takeWithinBudget } from '../src/util.js';
import { createTransaction } from '../src/wallet.js';

const seedA = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(newSeed());
let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 14; h++) { utxos = processTransactions([getCoinbaseTransaction(addrA, h)], utxos, h); }

test('a 12-input tx fits MAX_TX_BYTES and enters the pool', () => {
    const tx = createTransaction(addrB, 12 * 50 - 1, seedA, utxos, []);
    assert.equal(tx.txIns.length, 12);
    assert.equal(getTxSize(tx), 8 + 12 * 5395 + 2 * 41, 'two counts, 12 hybrid inputs, 2 outputs');
    assert.ok(getTxSize(tx) <= MAX_TX_BYTES, `size ${getTxSize(tx)}`);
    addToTransactionPool(tx, utxos);
    assert.equal(getTransactionPool().length, 1);
});

test('the wallet makes no tx over 12 inputs; a 13-input tx is rejected by the pool and by validation', () => {
    assert.throws(() => createTransaction(addrB, 13 * 50 - 1, seedA, utxos, []), /not enough coins in 12 inputs/);
    const tx = new Transaction();
    tx.txIns = utxos.slice(0, 13).map((u) => Object.assign(new TxIn(), { txOutId: u.txOutId, txOutIndex: u.txOutIndex }));
    tx.txOuts = [new TxOut(addrB, 13 * 50)];
    tx.id = getTransactionId(tx);
    tx.txIns.forEach((txIn, i) => { txIn.witness = signTxIn(tx, i, seedA, utxos); });
    assert.ok(getTxSize(tx) > MAX_TX_BYTES);
    assert.equal(validateTransaction(tx, utxos), false); // also applies to txs mined directly into blocks
    assert.throws(() => addToTransactionPool(tx, utxos));
    assert.equal(getTransactionPool().length, 1);
});

const blockWith = (data: Transaction[]): Block => {
    const prev = getLatestBlock(), ts = Math.round(Date.now() / 1000);
    return new Block(1, calculateHash(1, prev.hash, ts, data, 0, 0), prev.hash, ts, data, 0, 0);
};

test('a normal-size block passes the block checks', () => {
    assert.equal(isValidNewBlock(blockWith([getCoinbaseTransaction(addrA, 1)]), getLatestBlock()), true);
});

test('oversized block is rejected by validation', () => {
    const tx = createTransaction(addrB, 49, seedA, utxos, []);
    const data = [getCoinbaseTransaction(addrA, 1)];
    while (60 + 4 + data.reduce((n, t) => n + getTxSize(t), 0) <= MAX_BLOCK_BYTES) { data.push(tx); }
    const block = blockWith(data);
    assert.ok(encodeBlock(block).length > MAX_BLOCK_BYTES);
    assert.equal(isValidNewBlock(block, getLatestBlock()), false);
    data.pop();
    assert.ok(encodeBlock(blockWith(data)).length <= MAX_BLOCK_BYTES, 'one tx less fits');
});

test('malformed blocks are rejected without throwing', () => {
    for (const b of [null, undefined, {}, { index: 1, hash: 'x', previousHash: 'y', timestamp: 1, data: null }]) {
        assert.doesNotThrow(() => isValidNewBlock(b as any, getLatestBlock()));
        assert.equal(isValidNewBlock(b as any, getLatestBlock()), false);
    }
});

test('the pool refuses input-less txs', () => {
    const empty = { txIns: [], txOuts: [] } as unknown as Transaction;
    empty.id = getTransactionId(empty);
    assert.throws(() => addToTransactionPool(empty, utxos));
});

test('takeWithinBudget takes the longest prefix that fits, and never nothing', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: i, size: 100 }));
    const sizeOf = (item: { size: number }) => item.size;
    assert.deepEqual(takeWithinBudget(items, 300, sizeOf), items.slice(0, 3));
    assert.deepEqual(takeWithinBudget(items, 299, sizeOf), items.slice(0, 2));
    assert.deepEqual(takeWithinBudget(items, 1, sizeOf), items.slice(0, 1)); // a block always gets its coinbase
    assert.deepEqual(takeWithinBudget([], 100, sizeOf), []);
});

test('sendWithin sends while the peer reads, and drops a peer with too much waiting', () => {
    const peer = { bufferedAmount: 0, sent: 0, terminated: false,
        send(data: string | Uint8Array) { this.sent++; this.bufferedAmount += data.length; },
        terminate() { this.terminated = true; } };
    const chunk = new Uint8Array(400);
    assert.equal(sendWithin(peer, chunk, 1000), true);
    assert.equal(sendWithin(peer, chunk, 1000), true);
    assert.equal(sendWithin(peer, chunk, 1000), true); // 800 waiting: still within the limit
    assert.equal(peer.terminated, false);
    assert.equal(sendWithin(peer, chunk, 1000), false); // 1200 waiting: it isn't reading
    assert.deepEqual([peer.sent, peer.terminated], [3, true]);
});

test('ipGroup: an IPv4 address is its own group; an IPv6 address counts by its /64', () => {
    assert.equal(ipGroup('203.0.113.7'), '203.0.113.7');
    assert.equal(ipGroup('2001:db8:0:1::5'), '2001:db8:0:1::/64');
    assert.equal(ipGroup('2001:DB8:0:1:aaaa:bbbb:cccc:dddd'), '2001:db8:0:1::/64', 'same /64, other address');
    assert.equal(ipGroup('2001:db8:0:0001:ffff::1%eth0'), '2001:db8:0:1::/64', 'leading zeros and zone ids');
    assert.notEqual(ipGroup('2001:db8:0:2::5'), ipGroup('2001:db8:0:1::5'), 'the next /64 is another group');
    assert.equal(ipGroup('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(ipGroup('::1'), '0:0:0:0::/64');
});

test('isPrivateHost: private, loopback and local hosts are; public addresses and names are not', () => {
    for (const host of ['localhost', 'node1', 'nas.local', 'db.internal', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255',
        '192.168.1.5', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '[::1]', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1', '']) {
        assert.equal(isPrivateHost(host), true, host);
    }
    for (const host of ['203.0.113.9', '172.32.0.1', '8.8.8.8', 'seed.example.com', '2001:db8::1', '[2001:db8::1]']) {
        assert.equal(isPrivateHost(host), false, host);
    }
});

test('an inline script\'s CSP hash is of its text as a browser sees it: line endings as LF', () => {
    const lf = '{\n  "imports": {}\n}\n';
    assert.equal(inlineScriptHash(lf), `'sha256-${createHash('sha256').update(lf).digest('base64')}'`);
    assert.equal(inlineScriptHash(lf.replace(/\n/g, '\r\n')), inlineScriptHash(lf), 'a Windows checkout (CRLF)');
    assert.equal(inlineScriptHash(lf.replace(/\n/g, '\r')), inlineScriptHash(lf), 'lone CR');
});

