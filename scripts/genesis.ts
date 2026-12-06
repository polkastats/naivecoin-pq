// Prints a fresh genesis transaction + block hash. The seed is printed nowhere and discarded,
// so (as in the original naivecoin) nobody can spend the genesis output.
import { newSeed } from '../src/crypto.js';
import { getAddressFromSeed, getCoinbaseTransaction } from '../src/transaction.js';
import { calculateHash } from '../src/blockchain.js';

const tx = getCoinbaseTransaction(getAddressFromSeed(newSeed()), 0);
const timestamp = Math.round(Date.now() / 1000);
console.log(JSON.stringify({ tx, timestamp, hash: calculateHash(0, '0'.repeat(64), timestamp, [tx], 0, 0) }, null, 2));
