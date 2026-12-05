import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import _ from 'lodash';
import {broadcastLatest, broadCastTransactionPool} from './p2p.js';
import {
    getCoinbaseTransaction, getTxFee, getTxSize, isValidAddress, processTransactions, Transaction, UnspentTxOut
} from './transaction.js';
import {addToTransactionPool, getTransactionPool, minRelayFee, updateTransactionPool} from './transactionPool.js';
import {appendBlock, blocksFile, loadBlocks, saveChain, setAsideBlocks} from './storage.js';
import {hexToBinary, takeWithinBudget} from './util.js';
import {
    createTransaction, findUnspentTxOuts, getAddressFromWallet, getBalance, getColdAddressFromWallet, getSeedFromWallet,
} from './wallet.js';

class Block {

    public index: number;
    public hash: string;
    public previousHash: string;
    public timestamp: number;
    public data: Transaction[];
    public difficulty: number;
    public nonce: number;

    constructor(index: number, hash: string, previousHash: string,
                timestamp: number, data: Transaction[], difficulty: number, nonce: number) {
        this.index = index;
        this.previousHash = previousHash;
        this.timestamp = timestamp;
        this.data = data;
        this.hash = hash;
        this.difficulty = difficulty;
        this.nonce = nonce;
    }
}

// New chain for the versioned hybrid-address format (no migration from earlier chains).
// Generated with scripts/genesis.ts; the seed owning this output was discarded.
// Key order matters: the block hash covers JSON.stringify(data), so this literal keeps scripts/genesis.ts's order.
const genesisTransaction = {
    'id': 'a32747f307652a0520625a9eb5711e010b8687337a3870af844aafcd98038967',
    'txIns': [{'txOutId': '', 'txOutIndex': 0, 'witness': null}],
    'txOuts': [{
        'address': '01a091945aa2db984679d0fec9b4a8395d59befaf0cf3b8d0364b9017d608dfa45',
        'amount': 50
    }]
};

const genesisBlock: Block = new Block(
    0, '3cdd05e11afffdbf44a846fe01e70baa64d55341353385a07542b4651e4b9904', '', 1796479930, [genesisTransaction], 0, 0
);

let blockchain: Block[] = [genesisBlock];

// the unspent txOut of genesis block is set to unspentTxOuts on startup
let unspentTxOuts: UnspentTxOut[] = processTransactions(blockchain[0].data, [], 0);

// Undo data, one entry per block in `blockchain`: the outputs that block spent, as they were in the UTXO set. With it
// a reorg rewinds the UTXO set to the fork point and validates only the new blocks, instead of the whole chain.
let undoData: UnspentTxOut[][] = [[]];

const getBlockchain = (): Block[] => blockchain;

const getUnspentTxOuts = (): UnspentTxOut[] => _.cloneDeep(unspentTxOuts);

// and txPool should be only updated at the same time
const setUnspentTxOuts = (newUnspentTxOut: UnspentTxOut[]) => {
    console.log('UTXO set updated: %d unspent outputs', newUnspentTxOut.length);
    unspentTxOuts = newUnspentTxOut;
};

const getLatestBlock = (): Block => blockchain[blockchain.length - 1];

// in seconds
const BLOCK_GENERATION_INTERVAL: number = 10;

// in blocks
const DIFFICULTY_ADJUSTMENT_INTERVAL: number = 10;

const getDifficulty = (aBlockchain: Block[]): number => {
    const latestBlock: Block = aBlockchain[aBlockchain.length - 1];
    if (latestBlock.index % DIFFICULTY_ADJUSTMENT_INTERVAL === 0 && latestBlock.index !== 0) {
        return getAdjustedDifficulty(latestBlock, aBlockchain);
    } else {
        return latestBlock.difficulty;
    }
};

const getAdjustedDifficulty = (latestBlock: Block, aBlockchain: Block[]) => {
    const prevAdjustmentBlock: Block = aBlockchain[aBlockchain.length - DIFFICULTY_ADJUSTMENT_INTERVAL];
    const timeExpected: number = BLOCK_GENERATION_INTERVAL * DIFFICULTY_ADJUSTMENT_INTERVAL;
    const timeTaken: number = latestBlock.timestamp - prevAdjustmentBlock.timestamp;
    if (timeTaken < timeExpected / 2) {
        return prevAdjustmentBlock.difficulty + 1;
    } else if (timeTaken > timeExpected * 2) {
        // never below 0: '0'.repeat(-1) throws, which crashed mining after slow blocks at difficulty 0
        return Math.max(0, prevAdjustmentBlock.difficulty - 1);
    } else {
        return prevAdjustmentBlock.difficulty;
    }
};

const getCurrentTimestamp = (): number => Math.round(new Date().getTime() / 1000);

// Mine a block with these transactions on the current tip. Null if the attempt went stale (a peer's block arrived
// first) or the block turned out invalid.
const generateRawNextBlock = async (blockData: Transaction[]): Promise<Block | null> => {
    const previousBlock: Block = getLatestBlock();
    const difficulty: number = getDifficulty(getBlockchain());
    const newBlock = await findBlock(previousBlock.index + 1, previousBlock.hash, blockData, difficulty,
        () => getLatestBlock().hash !== previousBlock.hash, medianTimePast(getBlockchain())); // a slow clock still mines valid blocks
    if (newBlock === null) {
        console.log('tip changed while mining block %d: attempt abandoned', previousBlock.index + 1);
        return null;
    }
    if (addBlockToChain(newBlock)) {
        broadcastLatest();
        return newBlock;
    }
    return null;
};

// MINE=1: mine continuously. Each attempt takes the current tip and pool; when a peer's block ends an attempt early,
// the next one simply starts on the new tip.
const startMining = async (): Promise<void> => {
    console.log('mining continuously');
    while (true) {
        try {
            if (await generateNextBlock() === null) {
                await new Promise((resolve) => setTimeout(resolve, 200)); // don't spin on a block that keeps failing
            }
        } catch (e) {
            console.log('mining error: %s', e.message);
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
};

// gets the unspent transaction outputs owned by the wallet
const getMyUnspentTransactionOutputs = () => {
    return findUnspentTxOuts(getAddressFromWallet(), getUnspentTxOuts())
        .concat(findUnspentTxOuts(getColdAddressFromWallet(), getUnspentTxOuts()));
};

// Generous upper bound for the JSON around "data" in a block (index, hashes, timestamp, difficulty, nonce).
const BLOCK_HEADER_BYTES: number = 1024;

// Pool txs paying the most per byte first (arrival order among equals) while the block fits MAX_BLOCK_BYTES; the rest
// wait for the next block. The coinbase comes first and claims the reward plus the chosen txs' fees. (Taking the whole
// pool made every block invalid once the pool outgrew one block.)
const generateNextBlock = (): Promise<Block | null> => {
    const index = getLatestBlock().index + 1;
    const utxos = getUnspentTxOuts();
    const withFee = getTransactionPool().map((tx) => {
        try {
            return {tx, fee: getTxFee(tx, utxos)};
        } catch (e) {
            return null; // spends something no longer unspent: the pool will drop it
        }
    }).filter((t) => t !== null);
    const byRate = withFee.sort((a, b) => b.fee / getTxSize(b.tx) - a.fee / getTxSize(a.tx));
    // The coinbase's amount grows by a few digits at most once fees are added: well within BLOCK_HEADER_BYTES.
    const placeholder = getCoinbaseTransaction(getAddressFromWallet(), index);
    const chosen = takeWithinBudget([placeholder, ...byRate.map((t) => t.tx)], MAX_BLOCK_BYTES - BLOCK_HEADER_BYTES).slice(1);
    const fees = byRate.filter((t) => chosen.includes(t.tx)).reduce((sum, t) => sum + t.fee, 0);
    return generateRawNextBlock([getCoinbaseTransaction(getAddressFromWallet(), index, fees), ...chosen]);
};

const generatenextBlockWithTransaction = (receiverAddress: string, amount: number): Promise<Block | null> => {
    if (!isValidAddress(receiverAddress)) {
        throw Error('invalid address');
    }
    if (typeof amount !== 'number') {
        throw Error('invalid amount');
    }
    const tx: Transaction = createTransaction(receiverAddress, amount, getSeedFromWallet(), getUnspentTxOuts(), getTransactionPool());
    const coinbaseTx: Transaction =
        getCoinbaseTransaction(getAddressFromWallet(), getLatestBlock().index + 1, getTxFee(tx, getUnspentTxOuts()));
    const blockData: Transaction[] = [coinbaseTx, tx];
    return generateRawNextBlock(blockData);
};

// Search in slices of ~20 ms, yielding to the event loop between them, so the node keeps answering peers and HTTP
// while it mines. Before each slice the timestamp is refreshed and shouldStop() is asked whether the attempt is
// stale; if so, give up and return null. (A synchronous loop froze the node until it found a block.)
const MINING_SLICE_MS = 20;

const findBlock = async (index: number, previousHash: string, data: Transaction[], difficulty: number,
                         shouldStop: () => boolean = () => false, minTimestamp: number = 0): Promise<Block | null> => {
    const dataHash: string = hashData(data); // once, not per nonce: blocks can be ~1 MiB
    let nonce = 0;
    while (true) {
        if (shouldStop()) {
            return null;
        }
        const timestamp: number = Math.max(getCurrentTimestamp(), minTimestamp);
        const sliceEnd = Date.now() + MINING_SLICE_MS;
        do {
            for (let i = 0; i < 256; i++, nonce++) {
                const hash: string = hashHeader(index, previousHash, timestamp, dataHash, difficulty, nonce);
                if (hashMatchesDifficulty(hash, difficulty)) {
                    return new Block(index, hash, previousHash, timestamp, data, difficulty, nonce);
                }
            }
        } while (Date.now() < sliceEnd);
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const getAccountBalance = (): number => {
    return getBalance(getAddressFromWallet(), getUnspentTxOuts());
};

const getColdBalance = (): number => {
    return getBalance(getColdAddressFromWallet(), getUnspentTxOuts());
};

// The node's own payments pay at least its own pool minimum, so it never refuses what it sends.
const sendTransaction = (address: string, amount: number, fromCold = false, fee: number = minRelayFee): Transaction => {
    if (!isValidAddress(address)) {
        throw Error('invalid address');
    }
    const tx: Transaction = createTransaction(address, amount, getSeedFromWallet(), getUnspentTxOuts(),
        getTransactionPool(), fromCold, fee);
    addToTransactionPool(tx, getUnspentTxOuts());
    broadCastTransactionPool();
    return tx;
};

const calculateHashForBlock = (block: Block): string =>
    calculateHash(block.index, block.previousHash, block.timestamp, block.data, block.difficulty, block.nonce);

const sha256Hex = (s: string): string => bytesToHex(sha256(utf8ToBytes(s)));

// Commits to every transaction, witnesses included. (Upstream concatenated the array itself, which
// stringifies to "[object Object]": a relayer could change the txs without changing hash or PoW.)
const hashData = (data: Transaction[]): string => sha256Hex(JSON.stringify(data));

const hashHeader = (index: number, previousHash: string, timestamp: number, dataHash: string,
                    difficulty: number, nonce: number): string =>
    sha256Hex(index + previousHash + timestamp + dataHash + difficulty + nonce);

const calculateHash = (index: number, previousHash: string, timestamp: number, data: Transaction[],
                       difficulty: number, nonce: number): string =>
    hashHeader(index, previousHash, timestamp, hashData(data), difficulty, nonce);

// Max serialized (JSON, UTF-8) size of one block: ~94 single-input hybrid txs. See docs/results.md.
const MAX_BLOCK_BYTES: number = 1024 * 1024;

const getBlockSize = (block: Block): number => Buffer.byteLength(JSON.stringify(block), 'utf8');

const isValidBlockStructure = (block: Block): boolean => {
    return block != null
        && typeof block.index === 'number'
        && typeof block.hash === 'string'
        && typeof block.previousHash === 'string'
        && typeof block.timestamp === 'number'
        && Array.isArray(block.data)
        // difficulty = required leading zero bits of a 256-bit hash; '0'.repeat() must get a sane integer
        && Number.isInteger(block.difficulty) && block.difficulty >= 0 && block.difficulty <= 256
        && Number.isSafeInteger(block.nonce) && block.nonce >= 0;
};

const isValidNewBlock = (newBlock: Block, previousBlock: Block): boolean => {
    if (!isValidBlockStructure(newBlock)) {
        console.log('invalid block structure: %s', String(JSON.stringify(newBlock)).slice(0, 500));
        return false;
    }
    if (getBlockSize(newBlock) > MAX_BLOCK_BYTES) {
        console.log('block too large: %d bytes > %d', getBlockSize(newBlock), MAX_BLOCK_BYTES);
        return false;
    }
    if (previousBlock.index + 1 !== newBlock.index) {
        console.log('invalid index');
        return false;
    } else if (previousBlock.hash !== newBlock.previousHash) {
        console.log('invalid previoushash');
        return false;
    } else if (!isValidTimestamp(newBlock, previousBlock)) {
        console.log('invalid timestamp');
        return false;
    } else if (!hasValidHash(newBlock)) {
        return false;
    }
    return true;
};

// The difficulty a block claims must be the one the chain before it requires; otherwise a miner
// could claim difficulty 0 and collect a coinbase reward per hash.
const hasRequiredDifficulty = (newBlock: Block, chainBefore: Block[]): boolean => {
    const required = getDifficulty(chainBefore);
    if (newBlock.difficulty !== required) {
        console.log('wrong difficulty: block claims %d, chain requires %d', newBlock.difficulty, required);
        return false;
    }
    return true;
};

const getAccumulatedDifficulty = (aBlockchain: Block[]): number => {
    return aBlockchain
        .map((block) => block.difficulty)
        .map((difficulty) => Math.pow(2, difficulty))
        .reduce((a, b) => a + b);
};

// At most a minute ahead of our clock. (How far back a timestamp may go is the median-time-past rule below.)
const isValidTimestamp = (newBlock: Block, previousBlock: Block): boolean =>
    newBlock.timestamp - 60 < getCurrentTimestamp();

// Median time past: the median timestamp of the last 11 blocks. A block's timestamp may not be older, so miners can't
// drag the chain's clock backwards to skew difficulty (upstream only required "within 60 s of the parent"). Bitcoin
// requires strictly greater; with one-second timestamps and blocks seconds apart, "not older" is the workable version,
// and a miner freezing time at the median only makes difficulty rise.
const medianTimePast = (chainBefore: Block[]): number => {
    const times = chainBefore.slice(-11).map((b) => b.timestamp).sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)];
};

const isAfterMedianTimePast = (newBlock: Block, chainBefore: Block[]): boolean => {
    if (newBlock.timestamp < medianTimePast(chainBefore)) {
        console.log('timestamp %d is older than the median of the last 11 blocks', newBlock.timestamp);
        return false;
    }
    return true;
};

// The rules a block must follow given the chain before it (beyond its own validity): difficulty and median time.
const followsChainRules = (newBlock: Block, chainBefore: Block[]): boolean =>
    hasRequiredDifficulty(newBlock, chainBefore) && isAfterMedianTimePast(newBlock, chainBefore);

const hasValidHash = (block: Block): boolean => {

    if (!hashMatchesBlockContent(block)) {
        console.log('invalid hash, got:' + block.hash);
        return false;
    }

    if (!hashMatchesDifficulty(block.hash, block.difficulty)) {
        console.log('block difficulty not satisfied. Expected: ' + block.difficulty + ' got: ' + block.hash);
        return false; // without this, blocks needed no work at all
    }
    return true;
};

const hashMatchesBlockContent = (block: Block): boolean => {
    const blockHash: string = calculateHashForBlock(block);
    return blockHash === block.hash;
};

const hashMatchesDifficulty = (hash: string, difficulty: number): boolean => {
    const hashInBinary: string = hexToBinary(hash);
    const requiredPrefix: string = '0'.repeat(difficulty);
    return hashInBinary.startsWith(requiredPrefix);
};

/*
    Checks if the given blockchain is valid. Return the unspent txOuts if the chain is valid
 */
// The outputs a block spends, as they are in the UTXO set before it: enough to undo the block later.
const spentOutputs = (block: Block, utxos: UnspentTxOut[]): UnspentTxOut[] =>
    block.data.flatMap((tx) => tx.txIns)
        .map((txIn) => utxos.find((u) => u.txOutId === txIn.txOutId && u.txOutIndex === txIn.txOutIndex))
        .filter((u) => u !== undefined);

// Undo one block: remove the outputs it created (they carry its transaction ids), put back the ones it spent.
const undoBlock = (block: Block, spent: UnspentTxOut[], utxos: UnspentTxOut[]): UnspentTxOut[] => {
    const created = new Set(block.data.map((tx) => tx.id));
    return utxos.filter((u) => !created.has(u.txOutId)).concat(spent);
};

// Validate blocks[from..] on top of blocks[0..from), whose UTXO set is `utxos`. The UTXO set after the last block and
// the new blocks' undo data, or null if any of them is invalid.
const validateBlocksFrom = (blocks: Block[], from: number, utxos: UnspentTxOut[]):
        {utxos: UnspentTxOut[], undo: UnspentTxOut[][]} | null => {
    const undo: UnspentTxOut[][] = [];
    for (let i = from; i < blocks.length; i++) {
        if (i !== 0 && (!isValidNewBlock(blocks[i], blocks[i - 1]) || !followsChainRules(blocks[i], blocks.slice(0, i)))) {
            return null;
        }
        const next = processTransactions(blocks[i].data, utxos, blocks[i].index);
        if (next === null) {
            console.log('invalid transactions in block %d', i);
            return null;
        }
        undo.push(spentOutputs(blocks[i], utxos)); // only now: unvalidated block data could be anything
        utxos = next;
    }
    return {utxos, undo};
};

// A whole chain from genesis: the final UTXO set and every block's undo data, or null.
const validateChain = (blocks: Block[]): {utxos: UnspentTxOut[], undo: UnspentTxOut[][]} | null => {
    if (!Array.isArray(blocks) || blocks.length === 0 || JSON.stringify(blocks[0]) !== JSON.stringify(genesisBlock)) {
        return null;
    }
    return validateBlocksFrom(blocks, 0, []);
};

const isValidChain = (blockchainToValidate: Block[]): UnspentTxOut[] => validateChain(blockchainToValidate)?.utxos ?? null;

const addBlockToChain = (newBlock: Block): boolean => {
    if (isValidNewBlock(newBlock, getLatestBlock()) && followsChainRules(newBlock, getBlockchain())) {
        const retVal: UnspentTxOut[] = processTransactions(newBlock.data, getUnspentTxOuts(), newBlock.index);
        if (retVal === null) {
            console.log('block is not valid in terms of transactions');
            return false;
        } else {
            undoData.push(spentOutputs(newBlock, getUnspentTxOuts()));
            blockchain.push(newBlock);
            appendBlock(newBlock);
            setUnspentTxOuts(retVal);
            updateTransactionPool(unspentTxOuts);
            return true;
        }
    }
    return false;
};

// Switch to a heavier chain. Rewind our UTXO set to the last block both chains share (with the undo data), then
// validate only the blocks after it. Our own blocks are kept for the shared part, never the peer's copies.
const replaceChain = (newBlocks: Block[]) => {
    if (!Array.isArray(newBlocks) || getAccumulatedDifficulty(newBlocks) <= getAccumulatedDifficulty(getBlockchain())) {
        console.log('received chain is not heavier than ours');
        return;
    }
    let fork = -1;
    while (fork + 1 < Math.min(newBlocks.length, blockchain.length) && newBlocks[fork + 1]?.hash === blockchain[fork + 1].hash) {
        fork++;
    }
    if (fork < 0) {
        console.log('received chain has another genesis block');
        return;
    }
    let utxos = getUnspentTxOuts();
    for (let i = blockchain.length - 1; i > fork; i--) {
        utxos = undoBlock(blockchain[i], undoData[i], utxos);
    }
    const candidate = blockchain.slice(0, fork + 1).concat(newBlocks.slice(fork + 1));
    const result = validateBlocksFrom(candidate, fork + 1, utxos);
    if (result === null) {
        console.log('received chain invalid after block %d', fork);
        return;
    }
    console.log('switching to a heavier chain: fork point at block %d, validated %d new blocks', fork, candidate.length - fork - 1);
    const abandoned = blockchain.slice(fork + 1);
    blockchain = candidate;
    undoData = undoData.slice(0, fork + 1).concat(result.undo);
    saveChain(blockchain);
    setUnspentTxOuts(result.utxos);
    updateTransactionPool(unspentTxOuts);
    returnToPool(abandoned);
    broadcastLatest();
};

// On start: resume from the stored chain. It is validated like a chain from a peer, so a damaged or tampered file
// can't smuggle anything in; an invalid one is set aside and the node starts again from genesis.
const loadStoredChain = (): void => {
    const stored = loadBlocks();
    if (stored === null) {
        saveChain(blockchain);
        return;
    }
    const validated = validateChain(stored as Block[]);
    if (validated === null) {
        console.log('stored chain is invalid, moved to %s: starting from genesis', setAsideBlocks());
        saveChain(blockchain);
        return;
    }
    blockchain = stored as Block[];
    undoData = validated.undo;
    setUnspentTxOuts(validated.utxos);
    saveChain(blockchain); // rewrite cleanly: a dropped torn line must not stay in front of the next append
    console.log('loaded %d blocks from %s', blockchain.length, blocksFile);
};

// Payments in blocks the node just abandoned would otherwise vanish: put back every one that is still valid on the new
// chain (those the new chain already contains, or that now conflict with it, fail validation and are dropped).
const returnToPool = (abandoned: Block[]): void => {
    let returned = 0;
    for (const tx of abandoned.flatMap((block) => block.data.slice(1))) { // slice(1): not the coinbase
        try {
            addToTransactionPool(tx, getUnspentTxOuts());
            returned++;
        } catch (e) {
            // already in the new chain, spent differently there, or no longer fits the pool
        }
    }
    if (returned > 0) {
        console.log('returned %d transactions from abandoned blocks to the pool', returned);
        broadCastTransactionPool();
    }
};

const handleReceivedTransaction = (transaction: Transaction) => {
    addToTransactionPool(transaction, getUnspentTxOuts());
};

export {
    Block, getBlockchain, getUnspentTxOuts, getLatestBlock, sendTransaction,
    generateRawNextBlock, generateNextBlock, generatenextBlockWithTransaction,
    handleReceivedTransaction, getMyUnspentTransactionOutputs,
    getAccountBalance, getColdBalance, isValidBlockStructure, loadStoredChain, findBlock, startMining, spentOutputs,
    undoBlock, isValidNewBlock, hasRequiredDifficulty, followsChainRules, medianTimePast, replaceChain, addBlockToChain,
    calculateHash, getDifficulty, isValidChain, MAX_BLOCK_BYTES
};
