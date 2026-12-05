// Measures tx size and verify cost for the results doc: npx tsx scripts/measure.ts
import { getAddressFromSeed, getCoinbaseTransaction, processTransactions, Transaction, UnspentTxOut, validateTransaction } from '../src/transaction.js';
import { createTransaction } from '../src/wallet.js';
import { newSeed } from '../src/crypto.js';

const seedA = newSeed(), addrA = getAddressFromSeed(seedA), addrB = getAddressFromSeed(newSeed());
const log = console.log; console.log = () => {}; // silence validation chatter

let utxos: UnspentTxOut[] = [];
for (let h = 1; h <= 12; h++) utxos = processTransactions([getCoinbaseTransaction(addrA, h)], utxos, h);

const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), 'utf8');
const rows: string[] = [];
for (const nIn of [1, 2, 4, 5, 6, 8, 10]) {
    const tx: Transaction = createTransaction(addrB, 50 * nIn - 1, seedA, utxos, []); // 2 outputs (change)
    const reps = 20, t0 = performance.now();
    for (let i = 0; i < reps; i++) if (!validateTransaction(tx, utxos)) throw Error('invalid');
    const ms = (performance.now() - t0) / reps;
    rows.push(`| ${nIn} | ${tx.txOuts.length} | ${bytes(tx)} | ${ms.toFixed(2)} | ${(ms / nIn).toFixed(2)} |`);
}
const coinbase = getCoinbaseTransaction(addrA, 13);
log(`coinbase tx JSON bytes: ${bytes(coinbase)}`);
log('| inputs | outputs | tx JSON bytes | validate ms | ms / input |\n|---|---|---|---|---|\n' + rows.join('\n'));
