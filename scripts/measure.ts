// Measurements for docs/results.md:  npx tsx scripts/measure.ts
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
    addressFromSeed, coldAddressFromSeed, keysFromSeed, newSeed, signCold, signHybrid, verifyCold, verifyHybrid,
} from '../src/crypto.js';
import { MAX_BLOCK_BYTES } from '../src/blockchain.js';
import { decodeTransaction, encodeTransaction } from '../src/encoding.js';
import {
    getAddressFromSeed, getCoinbaseTransaction, getTxSize, MAX_TX_BYTES, processTransactions, Transaction,
    UnspentTxOut, validateTransaction,
} from '../src/transaction.js';
import { createTransaction } from '../src/wallet.js';

const out = console.log;
console.log = () => { /* silence node chatter */ };

const bench = (fn: () => unknown, reps: number): number => {
    for (let i = 0; i < Math.min(5, reps); i++) { fn(); } // warm-up
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) { fn(); }
    return (performance.now() - t0) / reps;
};

// --- primitives -------------------------------------------------------------------------
const seed = newSeed(), k = keysFromSeed(seed), addr = addressFromSeed(seed);
const txId = 'ab'.repeat(32), m = hexToBytes(txId);
const w = signHybrid(seed, txId);
const ecSig = secp256k1.sign(m, k.ecSk), pqSig = ml_dsa65.sign(m, k.pqSk);
out('## Primitives (ms per op, mean)');
out('| operation | ms |\n|---|---|');
out(`| keys + address from seed (ML-DSA keygen + secp256k1) | ${bench(() => addressFromSeed(seed), 200).toFixed(3)} |`);
out(`| ECDSA sign | ${bench(() => secp256k1.sign(m, k.ecSk), 500).toFixed(3)} |`);
out(`| ML-DSA-65 sign | ${bench(() => ml_dsa65.sign(m, k.pqSk), 200).toFixed(3)} |`);
out(`| hybrid sign (signHybrid, includes key derivation) | ${bench(() => signHybrid(seed, txId), 200).toFixed(3)} |`);
out(`| ECDSA verify | ${bench(() => secp256k1.verify(ecSig, m, k.ecPub), 500).toFixed(3)} |`);
out(`| ML-DSA-65 verify | ${bench(() => ml_dsa65.verify(pqSig, m, k.pqPub), 500).toFixed(3)} |`);
out(`| hybrid verify (verifyHybrid: decode + SHA3 address + both) | ${bench(() => verifyHybrid(addr, txId, w), 500).toFixed(3)} |`);

// --- transaction sizes ----------------------------------------------------------------
const seedA = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(newSeed());
let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 200; h++) { utxos = processTransactions([getCoinbaseTransaction(addrA, h)], utxos, h); }

// Old format, same shape: DER signature ~71 B (142 hex), address = 130-hex uncompressed key.
const oldTx = (nIn: number) => ({
    id: 'f'.repeat(64),
    txIns: Array.from({ length: nIn }, (_, i) => ({ signature: '3'.repeat(142), txOutId: 'e'.repeat(64), txOutIndex: i })),
    txOuts: [{ address: '04' + 'a'.repeat(128), amount: 30 }, { address: '04' + 'b'.repeat(128), amount: 20 }],
});
const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), 'utf8'); // JSON with hex, as v1 sent and limited

out('\n## Transaction size and validation (2 outputs)');
out(`MAX_TX_BYTES = ${MAX_TX_BYTES} (binary)`);
out('| inputs | old JSON bytes | hex JSON bytes (v1) | binary bytes (v2) | growth vs old | fits MAX_TX_BYTES | validateTransaction ms |\n|---|---|---|---|---|---|---|');
for (const nIn of [1, 2, 4, 6, 7, 10, 12, 13]) {
    const tx: Transaction = createTransaction(addrB, 50 * nIn - 1, seedA, utxos, []);
    const ok = getTxSize(tx) <= MAX_TX_BYTES;
    const ms = bench(() => {
        // bypass the size gate to time signature checks on every row
        if (ok && !validateTransaction(tx, utxos)) { throw Error('invalid'); }
        if (!ok) { tx.txIns.forEach((i) => verifyHybrid(addrA, tx.id, i.witness)); }
    }, 30);
    out(`| ${nIn} | ${bytes(oldTx(nIn))} | ${bytes(tx)} | ${getTxSize(tx)} | ${(getTxSize(tx) / bytes(oldTx(nIn))).toFixed(1)}x | ${ok ? 'yes' : 'no'} | ${ms.toFixed(2)} |`);
}
out(`coinbase tx: ${getTxSize(getCoinbaseTransaction(addrA, 1))} bytes binary, ${bytes(getCoinbaseTransaction(addrA, 1))} hex JSON`);

// --- encoding cost ----------------------------------------------------------------------
const oneIn = createTransaction(addrB, 49, seedA, [utxos[0]], []);
const encoded = encodeTransaction(oneIn);
out('\n## Encoding cost, 1-in/2-out tx (microseconds per op, mean)');
out('| operation | us |\n|---|---|');
out(`| encodeTransaction | ${(bench(() => encodeTransaction(oneIn), 2000) * 1000).toFixed(1)} |`);
out(`| decodeTransaction (recomputes the id) | ${(bench(() => decodeTransaction(encoded), 2000) * 1000).toFixed(1)} |`);
out(`| JSON.stringify (v1 size measurement) | ${(bench(() => bytes(oneIn), 2000) * 1000).toFixed(1)} |`);

// --- a full block -----------------------------------------------------------------------
const coinbase = getCoinbaseTransaction(addrA, 201);
const blockTxs: Transaction[] = [coinbase];
const blockHeader = 60; // index, previousHash, timestamp, difficulty, nonce, tx count
const blockJsonOverhead = 200; // the same fields in JSON
const binarySize = (txs: Transaction[]) => blockHeader + txs.reduce((n, t) => n + getTxSize(t), 0);
for (const u of utxos) {
    const tx = createTransaction(addrB, 49, seedA, [u], []); // 1 input, 2 outputs: a typical payment
    if (binarySize([...blockTxs, tx]) > MAX_BLOCK_BYTES) { break; }
    blockTxs.push(tx);
}
const nTx = blockTxs.length - 1;
const blockMs = bench(() => { if (!processTransactions(blockTxs, utxos, 201)) { throw Error('bad block'); } }, 5);
out('\n## Full block');
out(`MAX_BLOCK_BYTES = ${MAX_BLOCK_BYTES} (binary)`);
out(`1-in/2-out txs per block: ${nTx} (hex JSON, v1: ~${Math.floor((MAX_BLOCK_BYTES - blockJsonOverhead) / (bytes(blockTxs[1]) + 1))}; old format: ~${Math.floor((MAX_BLOCK_BYTES - blockJsonOverhead) / (bytes(oldTx(1)) + 1))})`);
out(`block bytes: ${binarySize(blockTxs)} binary, ${bytes(blockTxs) + blockJsonOverhead} as hex JSON`);
out(`validate full block (processTransactions): ${blockMs.toFixed(0)} ms  (${(blockMs / nTx).toFixed(2)} ms per tx)`);

// --- cold addresses (version 02, SLH-DSA-SHA2-128s) ------------------------------------------
const coldAddr = coldAddressFromSeed(seed), cw = signCold(seed, txId);
out('\n## Cold addresses: SLH-DSA-SHA2-128s (ms per op, mean)');
out('| operation | ms |\n|---|---|');
out(`| SLH-DSA keygen (cold address from seed, uncached) | ${bench(() => slh_dsa_sha2_128s.keygen(new Uint8Array(48).fill(1)), 5).toFixed(1)} |`);
out(`| cold sign (signCold, includes keygen) | ${bench(() => signCold(seed, txId), 3).toFixed(0)} |`);
out(`| cold verify (verifyCold: decode + SHA3 address + SLH-DSA) | ${bench(() => verifyCold(coldAddr, txId, cw), 50).toFixed(2)} |`);

const coldA = coldAddressFromSeed(seedA);
let coldUtxos: UnspentTxOut[] = [];
for (let h = 1; h <= 10; h++) { coldUtxos = processTransactions([getCoinbaseTransaction(coldA, h)], coldUtxos, h); }
out('\n## Cold transaction size and validation (2 outputs)');
out('| inputs | hex JSON bytes (v1) | binary bytes (v2) | fits MAX_TX_BYTES | validateTransaction ms |\n|---|---|---|---|---|');
let coldOneInput = 0;
for (const nIn of [1, 2, 4, 7, 8, 9]) {
    const tx: Transaction = createTransaction(addrB, 50 * nIn - 1, seedA, coldUtxos, [], true);
    const ok = getTxSize(tx) <= MAX_TX_BYTES;
    if (nIn === 1) { coldOneInput = getTxSize(tx); }
    const ms = bench(() => {
        if (ok && !validateTransaction(tx, coldUtxos)) { throw Error('invalid'); }
        if (!ok) { tx.txIns.forEach((i) => verifyCold(coldA, tx.id, i.witness as any)); }
    }, 10);
    out(`| ${nIn} | ${bytes(tx)} | ${getTxSize(tx)} | ${ok ? 'yes' : 'no'} | ${ms.toFixed(2)} |`);
}
out(`1-in/2-out cold payments per block: ${Math.floor((MAX_BLOCK_BYTES - blockHeader - getTxSize(coinbase)) / coldOneInput)}`);
