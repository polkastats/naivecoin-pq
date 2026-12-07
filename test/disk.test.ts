// When the chain file can't be written (a full disk), a block is refused and nothing in memory changes: the chain and
// the UTXO set never disagree. Here the file's path is a directory, so every write fails, as on a full disk.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newSeed } from '../src/crypto.js';
import { getAddressFromSeed, getCoinbaseTransaction } from '../src/transaction.js';
import { hexToBinary } from '../src/util.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-disk-'));
process.env.DATA_DIR = dir;
const { addBlockToChain, Block, calculateHash, getBlockchain, getDifficulty, getUnspentTxOuts } = await import('../src/blockchain.js');
after(() => rmSync(dir, { recursive: true, force: true }));

const nextBlock = () => {
    const chain = getBlockchain(), prev = chain.at(-1)!, index = prev.index + 1, difficulty = getDifficulty(chain);
    const ts = Math.max(Math.round(Date.now() / 1000), prev.timestamp);
    const data = [getCoinbaseTransaction(getAddressFromSeed(newSeed()), index)];
    let nonce = 0;
    while (!hexToBinary(calculateHash(index, prev.hash, ts, data, difficulty, nonce)).startsWith('0'.repeat(difficulty))) { nonce++; }
    return new Block(index, calculateHash(index, prev.hash, ts, data, difficulty, nonce), prev.hash, ts, data, difficulty, nonce);
};

test('a block that can\'t be written is refused, and the chain and the UTXO set stay as they were', () => {
    const blocksFile = join(dir, 'blocks.bin');
    mkdirSync(blocksFile); // every write to it fails
    const block = nextBlock(), utxos = getUnspentTxOuts();
    assert.equal(addBlockToChain(block), false);
    assert.equal(getBlockchain().length, 1);
    assert.equal(getUnspentTxOuts(), utxos, 'the very same UTXO set');

    rmSync(blocksFile, { recursive: true }); // space again
    assert.equal(addBlockToChain(block), true);
    assert.equal(getBlockchain().length, 2);
    assert.equal(getUnspentTxOuts().length, utxos.length + 1);
    assert.ok(readFileSync(blocksFile).length > 0, 'and it is on disk');
});
