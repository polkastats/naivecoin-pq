import { bytesToHex } from '@noble/hashes/utils.js';
import {blockHasher, encodeBlock, transactionsHash} from './encoding.js';
import {logger, short} from './log.js';
import {broadcastLatest, broadcastTransactions} from './p2p.js';
import {
    applyTransactions, findUnspentTxOut, getCoinbaseTransaction, getTxFee, getTxSize, isValidAddress, processTransactions,
    Transaction, UnspentTxOut, utxoView, validateBlockTransactions
} from './transaction.js';
import {addToTransactionPool, getTransactionPool, minRelayFee, updateTransactionPool} from './transactionPool.js';
import {appendBlock, blocksFile, loadBlocks, saveChain, setAsideBlocks} from './storage.js';
import {hexToBinary, takeWithinBudget} from './util.js';
import {
    createConsolidation, createTransaction, findUnspentTxOuts, freshAddress, getBalance, getSeedFromWallet, Kind, UsedCheck,
} from './wallet.js';

const log = logger('chain');
const minerLog = logger('miner');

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

// New chain for protocol v2: blocks and transactions hashed in their binary encoding (no migration from earlier chains).
// Generated with scripts/genesis.ts; the seed owning this output was discarded. The coinbase input spends the null
// outpoint, and genesis has no previous block: both are 32 zero bytes.
const genesisTransaction = {
    'id': '7c1e0ad18cefbdf0ed51afbad8e86342fc399ef9fa9cd3aef0491771e8e3a588',
    'txIns': [{'txOutId': '0'.repeat(64), 'txOutIndex': 0, 'witness': null}],
    'txOuts': [{
        'address': '01a29353f868e6a60be8da1225047ba7fffd000e425567e5d0cbc3a649272c0d99',
        'amount': 50
    }]
};

// What the chain rules (difficulty, timestamps, proof of work) look at: a block without its transactions. Headers-first
// sync checks a peer's chain in this form before downloading any of its blocks.
type BlockHeader = Pick<Block, 'index' | 'hash' | 'previousHash' | 'timestamp' | 'difficulty' | 'nonce'>;

const genesisBlock: Block = new Block(
    0, '0c818e5fbfafda9879b8c673ff7196463b81b4f1f9ce7f13a59628171e79ffa9', '0'.repeat(64), 1796550429,
    [genesisTransaction], 0, 0
);

let blockchain: Block[] = [genesisBlock];

// The UTXO set. It is never changed in place: every block makes a new one (processTransactions), so it is handed out
// as is, frozen, instead of copied. Deep-copying it for every relayed transaction cost 73 ms at 20,000 outputs.
let unspentTxOuts: UnspentTxOut[] = Object.freeze(processTransactions(blockchain[0].data, [], 0)) as UnspentTxOut[];

// Undo data, one entry per block in `blockchain`: the outputs that block spent, as they were in the UTXO set. With it
// a reorg rewinds the UTXO set to the fork point and validates only the new blocks, instead of the whole chain.
let undoData: UnspentTxOut[][] = [[]];

const getBlockchain = (): Block[] => blockchain;

const getUnspentTxOuts = (): UnspentTxOut[] => unspentTxOuts;

// and txPool should be only updated at the same time
const setUnspentTxOuts = (newUnspentTxOut: UnspentTxOut[]) => {
    log.trace('UTXO set updated', {unspent: newUnspentTxOut.length});
    unspentTxOuts = Object.freeze(newUnspentTxOut) as UnspentTxOut[];
};

const getLatestBlock = (): Block => blockchain[blockchain.length - 1];

// in seconds
const BLOCK_GENERATION_INTERVAL: number = 10;

// in blocks
const DIFFICULTY_ADJUSTMENT_INTERVAL: number = 10;

// Slow-block relief (#86). The retarget acts every 10 blocks, so when most of the hash power leaves, the blocks up to
// the next retarget still need the old difficulty: at a hundredth of the hash power, each takes 100 times as long, and
// the network could stall for hours. So a block found long after its parent may claim less: 1 bit once its timestamp
// is RELIEF_AFTER_SECONDS past its parent's, 2 bits at twice that, and one more bit per doubling. It is the block's own
// timestamp that counts, so the chain gets easier while a block is overdue, not only after one finally arrives.
//
// Relief applies to that one block. The next block is held to the difficulty from before (baseDifficulty recovers it),
// and only the retarget, which the slow blocks feed with their long times, changes difficulty for good. Why 2 minutes:
// a miner can put its timestamp up to MAX_FUTURE_SECONDS (60 s) ahead, so claiming relief takes at least 60 s in which
// nobody found a block. At the right difficulty that happens before about 0.25% of blocks (e^-6), and gains a miner
// 1 bit on that block only.
const RELIEF_AFTER_SECONDS = 120;

// Whole bits of relief for a block `gap` seconds after its parent: 0 below RELIEF_AFTER_SECONDS, then one per doubling.
// Integers only, as in the retarget: consensus must not depend on floating point.
const reliefBits = (gap: number): number => {
    let bits = 0;
    while (bits < 256 && gap >= RELIEF_AFTER_SECONDS * 2 ** bits) {
        bits++;
    }
    return bits;
};

// The difficulty a block was held to before any relief: what the chain carries forward. A relieved block claims its
// base minus the relief its gap allows, so adding the relief back recovers the base. (At difficulty 0 the two can't be
// told apart: the base counts as 0, where blocks cost almost nothing either way and the retarget soon raises it.)
const baseDifficulty = (block: BlockHeader, parent: BlockHeader | undefined): number =>
    parent === undefined || block.difficulty === 0 ? block.difficulty : block.difficulty + reliefBits(block.timestamp - parent.timestamp);

// The difficulty the next block is held to before its own relief: the retarget every 10 blocks, otherwise the latest
// block's base. Needs only the last 11 blocks of the chain.
const getDifficulty = (aBlockchain: BlockHeader[]): number => {
    const latestBlock: BlockHeader = aBlockchain[aBlockchain.length - 1];
    if (latestBlock.index % DIFFICULTY_ADJUSTMENT_INTERVAL === 0 && latestBlock.index !== 0) {
        return getAdjustedDifficulty(latestBlock, aBlockchain);
    } else {
        return baseDifficulty(latestBlock, aBlockchain[aBlockchain.length - 2]);
    }
};

// The difficulty a block with this timestamp must claim on top of `chainBefore`: the next difficulty, minus the relief
// its gap since the latest block allows.
const requiredDifficulty = (timestamp: number, chainBefore: BlockHeader[]): number =>
    Math.max(0, getDifficulty(chainBefore) - reliefBits(timestamp - chainBefore[chainBefore.length - 1].timestamp));

// At most a factor of 4 per retarget, either way, as in Bitcoin: 2 bits of difficulty.
const MAX_ADJUSTMENT_BITS: number = 2;

// How many whole doublings the interval was off by: log2(expected / taken), rounded toward zero, clamped to
// +-MAX_ADJUSTMENT_BITS. Positive: too fast. Integers only: consensus must give the same answer on every JavaScript
// engine, and Math.log2 is allowed to differ between them in the last bit.
const doublingsOff = (timeTaken: number, timeExpected: number): number => {
    let step = 0;
    while (step < MAX_ADJUSTMENT_BITS && timeTaken * 2 ** (step + 1) < timeExpected) {
        step++;
    }
    while (step > -MAX_ADJUSTMENT_BITS && timeTaken > timeExpected * 2 ** (1 - step)) {
        step--;
    }
    return step;
};

// Retarget in proportion to the timing error, as Bitcoin does. Difficulty is in whole bits (each one doubles the work),
// so the step is the number of whole doublings the last interval was off by. Rounding toward zero leaves a dead band:
// within 2x of the target nothing changes, because a 10-block interval is too noisy (+-32%) to act on less. (Upstream
// moved one bit at most, so a new chain took ~200 blocks to climb from difficulty 0 to a 10 s block time.)
const getAdjustedDifficulty = (latestBlock: BlockHeader, aBlockchain: BlockHeader[]) => {
    const prevAdjustmentBlock: BlockHeader = aBlockchain[aBlockchain.length - DIFFICULTY_ADJUSTMENT_INTERVAL];
    const prevAdjustmentParent: BlockHeader | undefined = aBlockchain[aBlockchain.length - DIFFICULTY_ADJUSTMENT_INTERVAL - 1];
    const timeExpected: number = BLOCK_GENERATION_INTERVAL * DIFFICULTY_ADJUSTMENT_INTERVAL;
    const timeTaken: number = latestBlock.timestamp - prevAdjustmentBlock.timestamp;
    // never below 0: '0'.repeat(-1) throws, which crashed mining after slow blocks at difficulty 0
    return Math.max(0, baseDifficulty(prevAdjustmentBlock, prevAdjustmentParent) + doublingsOff(timeTaken, timeExpected));
};

const getCurrentTimestamp = (): number => Math.round(new Date().getTime() / 1000);

// Mine a block with these transactions on the current tip. Null if the attempt went stale (a peer's block arrived
// first) or the block turned out invalid.
const generateRawNextBlock = async (blockData: Transaction[]): Promise<Block | null> => {
    const previousBlock: Block = getLatestBlock();
    const chainBefore = getBlockchain().slice(-11);
    const started = Date.now();
    // The difficulty depends on the timestamp (slow-block relief): recomputed as the clock moves on.
    const newBlock = await findBlock(previousBlock.index + 1, previousBlock.hash, blockData,
        (timestamp) => requiredDifficulty(timestamp, chainBefore),
        () => getLatestBlock().hash !== previousBlock.hash, medianTimePast(getBlockchain())); // a slow clock still mines valid blocks
    if (newBlock === null) {
        minerLog.debug('Mining attempt abandoned: the chain tip changed', {number: previousBlock.index + 1});
        return null;
    }
    if (addBlockToChain(newBlock)) {
        minerLog.info('Mined new block', {number: newBlock.index, hash: short(newBlock.hash), txs: newBlock.data.length,
            bytes: getBlockSize(newBlock), difficulty: newBlock.difficulty, elapsed: `${((Date.now() - started) / 1000).toFixed(1)}s`});
        broadcastLatest();
        return newBlock;
    }
    minerLog.warn('Mined block was rejected', {number: newBlock.index, hash: short(newBlock.hash)});
    return null;
};

// MINE=1: mine continuously. Each attempt takes the current tip and pool; when a peer's block ends an attempt early,
// the next one simply starts on the new tip.
const startMining = async (): Promise<void> => {
    minerLog.info('Mining started', {payTo: short(receiveAddress())});
    while (true) {
        try {
            if (await generateNextBlock() === null) {
                await new Promise((resolve) => setTimeout(resolve, 200)); // don't spin on a block that keeps failing
            }
        } catch (e) {
            minerLog.error('Mining failed', {error: e.message});
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
};

// Every address the chain has ever paid. The wallet never hands one out again, even once its coins are spent (its
// public keys are then on chain). Extended block by block; counted again from genesis when a reorganization replaced
// blocks it had counted.
let paidAddresses = new Set<string>();
let paidUpTo: Block | null = null; // the last block counted

// Whether the chain, ever, or the pool has paid an address: what the wallet needs to pick fresh addresses.
const addressUsed = (): UsedCheck => {
    if (paidUpTo === null || blockchain[paidUpTo.index]?.hash !== paidUpTo.hash) {
        paidAddresses = new Set();
        paidUpTo = null;
    }
    for (let i = paidUpTo === null ? 0 : paidUpTo.index + 1; i < blockchain.length; i++) {
        blockchain[i].data.forEach((tx) => tx.txOuts.forEach((txOut) => paidAddresses.add(txOut.address)));
    }
    paidUpTo = getLatestBlock();
    const pending = new Set(getTransactionPool().flatMap((tx) => tx.txOuts.map((txOut) => txOut.address)));
    return (address) => paidAddresses.has(address) || pending.has(address);
};

// The wallet's address for the next payment it receives (or block it mines): never paid before.
const receiveAddress = (kind: Kind = 'hot', avoid: string[] = []): string =>
    freshAddress(getSeedFromWallet(), kind, addressUsed(), avoid);

// gets the unspent transaction outputs owned by the wallet, at all of its addresses
const getMyUnspentTransactionOutputs = () => {
    const seed = getSeedFromWallet(), used = addressUsed(), utxos = getUnspentTxOuts();
    return findUnspentTxOuts(seed, 'hot', utxos, used).concat(findUnspentTxOuts(seed, 'cold', utxos, used));
};

// A block's encoding around its transactions: index 4, previousHash 32, timestamp 8, difficulty 4, nonce 8, count 4.
const BLOCK_HEADER_BYTES: number = 60;

// Pool txs paying the most per byte first (arrival order among equals) while the block fits MAX_BLOCK_BYTES; the rest
// wait for the next block. The coinbase comes first and claims the reward plus the chosen txs' fees. (Taking the whole
// pool made every block invalid once the pool outgrew one block.)
const generateNextBlock = (): Promise<Block | null> => {
    const index = getLatestBlock().index + 1;
    const utxos = getUnspentTxOuts();
    const withFee = getTransactionPool().map((tx) => {
        try {
            return {tx, rate: getTxFee(tx, utxos) / getTxSize(tx), fee: getTxFee(tx, utxos)};
        } catch (e) {
            return null; // spends something no longer unspent: the pool will drop it
        }
    }).filter((t) => t !== null);
    const byRate = withFee.sort((a, b) => b.rate - a.rate);
    // Amounts have a fixed width (u64), so the coinbase is the same size once it claims the fees. Each block pays a
    // fresh address; the next attempt pays the same one until a block of ours is in the chain.
    const payTo = receiveAddress();
    const placeholder = getCoinbaseTransaction(payTo, index);
    const chosen = takeWithinBudget([placeholder, ...byRate.map((t) => t.tx)], MAX_BLOCK_BYTES - BLOCK_HEADER_BYTES,
        getTxSize).slice(1);
    const fees = byRate.filter((t) => chosen.includes(t.tx)).reduce((sum, t) => sum + t.fee, 0);
    return generateRawNextBlock([getCoinbaseTransaction(payTo, index, fees), ...chosen]);
};

const generatenextBlockWithTransaction = (receiverAddress: string, amount: number): Promise<Block | null> => {
    if (!isValidAddress(receiverAddress)) {
        throw Error('invalid address');
    }
    if (typeof amount !== 'number') {
        throw Error('invalid amount');
    }
    const tx: Transaction = createTransaction(receiverAddress, amount, getSeedFromWallet(), getUnspentTxOuts(),
        getTransactionPool(), false, 0, addressUsed());
    // Not to the payment's change address: that one is in no pool to tell the wallet it's taken.
    const coinbaseTx: Transaction = getCoinbaseTransaction(receiveAddress('hot', tx.txOuts.map((txOut) => txOut.address)),
        getLatestBlock().index + 1, getTxFee(tx, getUnspentTxOuts()));
    const blockData: Transaction[] = [coinbaseTx, tx];
    return generateRawNextBlock(blockData);
};

// Search in slices of ~20 ms, yielding to the event loop between them, so the node keeps answering peers and HTTP
// while it mines. Before each slice the timestamp is refreshed and shouldStop() is asked whether the attempt is
// stale; if so, give up and return null. (A synchronous loop froze the node until it found a block.)
const MINING_SLICE_MS = 20;

const findBlock = async (index: number, previousHash: string, data: Transaction[],
                         difficultyAt: number | ((timestamp: number) => number),
                         shouldStop: () => boolean = () => false, minTimestamp: number = 0): Promise<Block | null> => {
    const dataHash: string = hashData(data); // once, not per nonce: blocks can be ~1 MiB
    let nonce = 0;
    while (true) {
        if (shouldStop()) {
            return null;
        }
        const timestamp: number = Math.max(getCurrentTimestamp(), minTimestamp);
        const difficulty = typeof difficultyAt === 'number' ? difficultyAt : difficultyAt(timestamp);
        const hashWithNonce = blockHasher(index, previousHash, timestamp, dataHash, difficulty);
        const sliceEnd = Date.now() + MINING_SLICE_MS;
        do {
            for (let i = 0; i < 256; i++, nonce++) {
                const hash: string = hashWithNonce(nonce);
                if (hashMatchesDifficulty(hash, difficulty)) {
                    return new Block(index, hash, previousHash, timestamp, data, difficulty, nonce);
                }
            }
        } while (Date.now() < sliceEnd);
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const getAccountBalance = (): number => getBalance(getSeedFromWallet(), 'hot', getUnspentTxOuts(), addressUsed());

const getColdBalance = (): number => getBalance(getSeedFromWallet(), 'cold', getUnspentTxOuts(), addressUsed());

// AUTO_CONSOLIDATE=1 (main.ts): merge the node's hot coins once they pile up (a miner's coinbases), up to 12 into one.
// It pays at least 1, so that other miners take it too. Null when there is nothing to merge.
const consolidateCoins = (): Transaction | null => {
    const tx = createConsolidation(getSeedFromWallet(), getUnspentTxOuts(), getTransactionPool(), Math.max(1, minRelayFee),
        addressUsed());
    if (tx === null) {
        return null;
    }
    addToTransactionPool(tx, getUnspentTxOuts());
    logger('wallet').info('Combined coins', {id: short(tx.id), coins: tx.txIns.length, amount: tx.txOuts[0].amount,
        bytes: getTxSize(tx)});
    broadcastTransactions([tx]);
    return tx;
};

// The node's own payments pay at least its own pool minimum, so it never refuses what it sends.
const sendTransaction = (address: string, amount: number, fromCold = false, fee: number = minRelayFee): Transaction => {
    if (!isValidAddress(address)) {
        throw Error('invalid address');
    }
    const tx: Transaction = createTransaction(address, amount, getSeedFromWallet(), getUnspentTxOuts(),
        getTransactionPool(), fromCold, fee, addressUsed());
    addToTransactionPool(tx, getUnspentTxOuts());
    logger('txpool').info('Submitted transaction', {id: short(tx.id), to: short(address), amount, fee: getTxFee(tx, getUnspentTxOuts()),
        bytes: getTxSize(tx)});
    broadcastTransactions([tx]);
    return tx;
};

const calculateHashForBlock = (block: Block): string =>
    calculateHash(block.index, block.previousHash, block.timestamp, block.data, block.difficulty, block.nonce);

// Commits to every transaction, witnesses included: the hash of their binary encoding (encoding.ts). (Upstream
// concatenated the array itself, which stringifies to "[object Object]": a relayer could change the txs without
// changing hash or PoW.)
const hashData = (data: Transaction[]): string => transactionsHash(data);

// The block hash: SHA-256 over the 88-byte binary header (encoding.ts), which holds hashData instead of the txs.
const calculateHash = (index: number, previousHash: string, timestamp: number, data: Transaction[],
                       difficulty: number, nonce: number): string =>
    blockHasher(index, previousHash, timestamp, hashData(data), difficulty)(nonce);

// Max size of one block in its binary encoding: ~191 single-input hybrid txs. See docs/results.md.
const MAX_BLOCK_BYTES: number = 1024 * 1024;

const getBlockSize = (block: Block): number => encodeBlock(block).length;

// A block must have a binary encoding: it is what its hash and size are computed from. The encoder checks every field
// of every transaction (exact lengths, lowercase hex, integer ranges); only validity is left for later.
const hasEncoding = (block: Block): boolean => {
    try {
        encodeBlock(block);
        return true;
    } catch (e) {
        log.debug('Invalid block: no binary encoding', {reason: e.message});
        return false;
    }
};

const isValidBlockStructure = (block: Block): boolean => {
    return block != null
        && typeof block.index === 'number'
        && typeof block.hash === 'string'
        && typeof block.previousHash === 'string'
        && typeof block.timestamp === 'number'
        && Array.isArray(block.data)
        // difficulty = required leading zero bits of a 256-bit hash; '0'.repeat() must get a sane integer
        && Number.isInteger(block.difficulty) && block.difficulty >= 0 && block.difficulty <= 256
        && Number.isSafeInteger(block.nonce) && block.nonce >= 0
        && hasEncoding(block);
};

const isValidNewBlock = (newBlock: Block, previousBlock: Block): boolean => {
    if (!isValidBlockStructure(newBlock)) {
        log.debug('Invalid block: malformed', {number: newBlock?.index});
        return false;
    }
    if (getBlockSize(newBlock) > MAX_BLOCK_BYTES) {
        log.debug('Invalid block: too large', {number: newBlock.index, bytes: getBlockSize(newBlock), max: MAX_BLOCK_BYTES});
        return false;
    }
    if (previousBlock.index + 1 !== newBlock.index) {
        log.debug('Invalid block: wrong number', {number: newBlock.index, expected: previousBlock.index + 1});
        return false;
    } else if (previousBlock.hash !== newBlock.previousHash) {
        log.debug('Invalid block: does not link to the previous block', {number: newBlock.index});
        return false;
    } else if (!isValidTimestamp(newBlock, previousBlock)) {
        log.debug('Invalid block: timestamp too far in the future', {number: newBlock.index, timestamp: newBlock.timestamp});
        return false;
    } else if (!hasValidHash(newBlock)) {
        return false;
    }
    return true;
};

// The difficulty a block claims must be the one the chain before it requires; otherwise a miner
// could claim difficulty 0 and collect a coinbase reward per hash.
const hasRequiredDifficulty = (newBlock: BlockHeader, chainBefore: BlockHeader[]): boolean => {
    const required = requiredDifficulty(newBlock.timestamp, chainBefore);
    if (newBlock.difficulty !== required) {
        log.debug('Invalid block: wrong difficulty', {number: newBlock.index, claims: newBlock.difficulty, required});
        return false;
    }
    return true;
};

// A chain's total work: how many hashes it is expected to have taken, the sum of 2^difficulty over its blocks. The
// chain with the most work wins, not the one with the most blocks. BigInt, so comparisons are exact at any difficulty.
const blockWork = (block: BlockHeader): bigint => 1n << BigInt(block.difficulty);
const getChainWork = (chain: Block[]): bigint => chain.reduce((work, block) => work + blockWork(block), 0n);

// Our chain's work, updated as blocks are added and recomputed after a switch to another chain.
let ourWork: {hash: string, work: bigint} = {hash: '', work: 0n};
const getOurChainWork = (): bigint => {
    const tip = getLatestBlock();
    if (ourWork.hash !== tip.hash) {
        const work = tip.previousHash === ourWork.hash ? ourWork.work + blockWork(tip) : getChainWork(blockchain);
        ourWork = {hash: tip.hash, work};
    }
    return ourWork.work;
};

// At most a minute ahead of our clock. (How far back a timestamp may go is the median-time-past rule below.)
// How far ahead of our clock a block's timestamp may be. A block further ahead is refused, but it isn't invalid for
// good: it becomes acceptable once our clock catches up, or was simply mined by a node whose clock runs ahead. So the
// sync code never counts it against a peer (p2p.ts). The limit stays tight on purpose: difficulty is retargeted every 10
// blocks (100 s), and a timestamp minutes ahead would let a miner cut the difficulty for everyone.
const MAX_FUTURE_SECONDS = 60;
const isTooFarAhead = (timestamp: number): boolean => timestamp - MAX_FUTURE_SECONDS >= getCurrentTimestamp();

const isValidTimestamp = (newBlock: BlockHeader, previousBlock: BlockHeader): boolean =>
    !isTooFarAhead(newBlock.timestamp);

// Median time past: the median timestamp of the last 11 blocks. A block's timestamp may not be older, so miners can't
// drag the chain's clock backwards to skew difficulty (upstream only required "within 60 s of the parent"). Bitcoin
// requires strictly greater; with one-second timestamps and blocks seconds apart, "not older" is the workable version,
// and a miner freezing time at the median only makes difficulty rise.
const medianTimePast = (chainBefore: BlockHeader[]): number => {
    const times = chainBefore.slice(-11).map((b) => b.timestamp).sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)];
};

const isAfterMedianTimePast = (newBlock: BlockHeader, chainBefore: BlockHeader[]): boolean => {
    if (newBlock.timestamp < medianTimePast(chainBefore)) {
        log.debug('Invalid block: timestamp older than the median of the last 11 blocks', {number: newBlock.index, timestamp: newBlock.timestamp});
        return false;
    }
    return true;
};

// The rules a block must follow given the chain before it (beyond its own validity): difficulty and median time.
const followsChainRules = (newBlock: BlockHeader, chainBefore: BlockHeader[]): boolean =>
    hasRequiredDifficulty(newBlock, chainBefore) && isAfterMedianTimePast(newBlock, chainBefore);

const hasValidHash = (block: Block): boolean => {

    if (!hashMatchesBlockContent(block)) {
        log.debug('Invalid block: hash does not match its contents', {number: block.index, hash: short(block.hash)});
        return false;
    }

    if (!hashMatchesDifficulty(block.hash, block.difficulty)) {
        log.debug('Invalid block: not enough proof of work', {number: block.index, difficulty: block.difficulty, hash: short(block.hash)});
        return false; // without this, blocks needed no work at all
    }
    return true;
};

const hashMatchesBlockContent = (block: Block): boolean => {
    const blockHash: string = calculateHashForBlock(block);
    return blockHash === block.hash;
};

// The next header of a chain being synced: what isValidNewBlock and followsChainRules check, minus the transactions.
// (Its hash is computed from its own bytes, so it matches its contents by construction.) `chainBefore` needs only its
// last 11 entries: the retarget looks 10 blocks back, the median time 11.
const isValidNextHeader = (header: BlockHeader, chainBefore: BlockHeader[]): boolean => {
    const previous = chainBefore[chainBefore.length - 1];
    if (header.index !== previous.index + 1 || header.previousHash !== previous.hash) {
        log.debug('Invalid header: does not link to the previous one', {number: header.index});
        return false;
    }
    if (!isValidTimestamp(header, previous)) {
        log.debug('Invalid header: timestamp too far in the future', {number: header.index, timestamp: header.timestamp});
        return false;
    }
    if (!hashMatchesDifficulty(header.hash, header.difficulty)) {
        log.debug('Invalid header: not enough proof of work', {number: header.index, difficulty: header.difficulty});
        return false;
    }
    return followsChainRules(header, chainBefore);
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
        .map((txIn) => findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, utxos))
        .filter((u) => u !== undefined);

// Undo one block: remove the outputs it created (they carry its transaction ids), put back the ones it spent.
const undoBlock = (block: Block, spent: UnspentTxOut[], utxos: UnspentTxOut[]): UnspentTxOut[] => {
    const created = new Set(block.data.map((tx) => tx.id));
    return utxos.filter((u) => !created.has(u.txOutId)).concat(spent);
};

// Validate blocks[from..] on top of blocks[0..from), whose UTXO set is `utxos`. The UTXO set after the last block and
// the new blocks' undo data, or null if any of them is invalid. Linear in the chain: the UTXO set is one Map changed in
// place (transaction.ts, utxoView), and the chain rules see only the 11 blocks before each block, all they need.
// (A copy of the whole chain before each block, and a new UTXO set and index per block, made a restart take 164 s at
// 14,700 blocks.)
const validateBlocksFrom = (blocks: Block[], from: number, utxos: UnspentTxOut[]):
        {utxos: UnspentTxOut[], undo: UnspentTxOut[][]} | null => {
    const byOutpoint = new Map(utxos.map((u) => [u.txOutId + ':' + u.txOutIndex, u]));
    const view = utxoView(byOutpoint);
    const undo: UnspentTxOut[][] = [];
    for (let i = from; i < blocks.length; i++) {
        if (i !== 0 && (!isValidNewBlock(blocks[i], blocks[i - 1])
                || !followsChainRules(blocks[i], blocks.slice(Math.max(0, i - 11), i)))) {
            return null;
        }
        if (!validateBlockTransactions(blocks[i].data, view, blocks[i].index)) {
            log.debug('Invalid block: bad transactions', {number: i});
            return null;
        }
        undo.push(spentOutputs(blocks[i], view)); // only now: unvalidated block data could be anything
        applyTransactions(byOutpoint, blocks[i].data);
    }
    return {utxos: [...byOutpoint.values()], undo};
};

// Our genesis block, byte for byte (and with the right hash).
const isGenesisBlock = (block: Block): boolean =>
    isValidBlockStructure(block) && block.hash === genesisBlock.hash
    && bytesToHex(encodeBlock(block)) === bytesToHex(encodeBlock(genesisBlock));

// A whole chain from genesis: the final UTXO set and every block's undo data, or null.
const validateChain = (blocks: Block[]): {utxos: UnspentTxOut[], undo: UnspentTxOut[][]} | null => {
    if (!Array.isArray(blocks) || blocks.length === 0 || !isGenesisBlock(blocks[0])) {
        return null;
    }
    return validateBlocksFrom(blocks, 0, []);
};

const isValidChain = (blockchainToValidate: Block[]): UnspentTxOut[] => validateChain(blockchainToValidate)?.utxos ?? null;

// A failed write to the chain file, usually a full disk. Logged at most once a minute: the miner retries every 200 ms,
// and a log line each time would only fill what little disk is left.
let lastDiskError = 0;
const diskWriteFailed = (what: string, e: Error): void => {
    if (Date.now() - lastDiskError > 60 * 1000) {
        lastDiskError = Date.now();
        logger('storage').error(`Could not write ${what} to disk: the chain stays as it was (is the disk full?)`,
            {file: blocksFile, error: e.message});
    }
};

// Blocks with real proof of work whose transactions failed. A block's verdict depends only on the chain before it, which
// its previousHash fixes, so it stays invalid for good: a peer replaying one costs a lookup, not a verification of every
// signature in it. Only hashes that matched their block's contents get here, so no one can list a valid block.
const invalidBlocks = new Set<string>();
const isKnownInvalidBlock = (hash: string): boolean => invalidBlocks.has(hash);

const addBlockToChain = (newBlock: Block): boolean => {
    if (isKnownInvalidBlock(newBlock?.hash)) {
        log.debug('Rejected block: already known to be invalid', {number: newBlock.index, hash: short(newBlock.hash)});
        return false;
    }
    if (isValidNewBlock(newBlock, getLatestBlock()) && followsChainRules(newBlock, getBlockchain())) {
        const retVal: UnspentTxOut[] = processTransactions(newBlock.data, getUnspentTxOuts(), newBlock.index);
        if (retVal === null) {
            log.debug('Invalid block: bad transactions', {number: newBlock.index});
            if (invalidBlocks.size >= 10000) {
                invalidBlocks.clear(); // crude, but memory stays bounded
            }
            invalidBlocks.add(newBlock.hash);
            return false;
        } else {
            // Disk first: if the write fails (a full disk), the block is refused and nothing in memory changes. Before,
            // the chain took the block, the write threw, and the UTXO set was never updated: the two disagreed.
            try {
                appendBlock(newBlock);
            } catch (e) {
                diskWriteFailed('the new block', e);
                return false;
            }
            undoData.push(spentOutputs(newBlock, getUnspentTxOuts()));
            blockchain.push(newBlock);
            setUnspentTxOuts(retVal);
            updateTransactionPool(unspentTxOuts);
            return true;
        }
    }
    return false;
};

// Switch to a heavier chain. Rewind our UTXO set to the last block both chains share (with the undo data), then
// validate only the blocks after it. Our own blocks are kept for the shared part, never the peer's copies.
// Says what happened: switched, ignored as not heavier than ours, rejected as invalid, or not saved (the disk).
const replaceChain = (newBlocks: Block[]): 'switched' | 'lighter' | 'invalid' | 'unsaved' => {
    if (!Array.isArray(newBlocks) || getChainWork(newBlocks) <= getOurChainWork()) {
        log.debug('Ignored chain: not heavier than ours');
        return 'lighter';
    }
    let fork = -1;
    while (fork + 1 < Math.min(newBlocks.length, blockchain.length) && newBlocks[fork + 1]?.hash === blockchain[fork + 1].hash) {
        fork++;
    }
    if (fork < 0) {
        log.debug('Ignored chain: another genesis block');
        return 'invalid';
    }
    let utxos = getUnspentTxOuts();
    for (let i = blockchain.length - 1; i > fork; i--) {
        utxos = undoBlock(blockchain[i], undoData[i], utxos);
    }
    const candidate = blockchain.slice(0, fork + 1).concat(newBlocks.slice(fork + 1));
    const result = validateBlocksFrom(candidate, fork + 1, utxos);
    if (result === null) {
        log.debug('Rejected chain: invalid after the fork point', {fork});
        return 'invalid';
    }
    try {
        saveChain(candidate); // disk first, as in addBlockToChain
    } catch (e) {
        diskWriteFailed('the heavier chain', e);
        return 'unsaved';
    }
    log.info('Switched to a heavier chain', {fork, abandoned: blockchain.length - fork - 1, validated: candidate.length - fork - 1,
        number: candidate.length - 1, hash: short(candidate[candidate.length - 1].hash)});
    const abandoned = blockchain.slice(fork + 1);
    blockchain = candidate;
    undoData = undoData.slice(0, fork + 1).concat(result.undo);
    setUnspentTxOuts(result.utxos);
    updateTransactionPool(unspentTxOuts);
    returnToPool(abandoned);
    broadcastLatest();
    return 'switched';
};

// On start: resume from the stored chain. It is validated like a chain from a peer, so a damaged or tampered file
// can't smuggle anything in; an invalid one is set aside and the node starts again from genesis.
const loadStoredChain = (): void => {
    const stored = loadBlocks();
    if (stored === null) {
        logger('storage').info('No stored chain: starting from genesis', {file: blocksFile});
        saveChain(blockchain);
        return;
    }
    const validated = validateChain(stored as Block[]);
    if (validated === null) {
        logger('storage').warn('Stored chain is invalid: set aside, starting from genesis', {movedTo: setAsideBlocks()});
        saveChain(blockchain);
        return;
    }
    blockchain = stored as Block[];
    undoData = validated.undo;
    setUnspentTxOuts(validated.utxos);
    saveChain(blockchain); // rewrite cleanly: a dropped torn record must not stay in front of the next append
    logger('storage').info('Loaded chain from disk', {number: blockchain.length - 1, hash: short(getLatestBlock().hash), file: blocksFile});
};

// Payments in blocks the node just abandoned would otherwise vanish: put back every one that is still valid on the new
// chain (those the new chain already contains, or that now conflict with it, fail validation and are dropped).
const returnToPool = (abandoned: Block[]): void => {
    const returned: Transaction[] = [];
    for (const tx of abandoned.flatMap((block) => block.data.slice(1))) { // slice(1): not the coinbase
        try {
            addToTransactionPool(tx, getUnspentTxOuts());
            returned.push(tx);
        } catch (e) {
            // already in the new chain, spent differently there, or no longer fits the pool
        }
    }
    if (returned.length > 0) {
        logger('txpool').info('Returned transactions from abandoned blocks to the pool', {count: returned.length});
        broadcastTransactions(returned);
    }
};

const handleReceivedTransaction = (transaction: Transaction, mayVerify?: (inputs: number) => boolean) => {
    addToTransactionPool(transaction, getUnspentTxOuts(), mayVerify);
};

export type {BlockHeader};
export {
    blockWork, consolidateCoins, getCurrentTimestamp, isTooFarAhead, isValidNextHeader, MAX_FUTURE_SECONDS, Block, getBlockchain, getUnspentTxOuts, getLatestBlock, sendTransaction,
    generateRawNextBlock, generateNextBlock, generatenextBlockWithTransaction,
    handleReceivedTransaction, getMyUnspentTransactionOutputs, addressUsed, receiveAddress,
    getAccountBalance, getColdBalance, isValidBlockStructure, loadStoredChain, findBlock, startMining, spentOutputs,
    undoBlock, isValidNewBlock, isKnownInvalidBlock, hasRequiredDifficulty, followsChainRules, medianTimePast, replaceChain, addBlockToChain,
    calculateHash, getChainWork, getDifficulty, reliefBits, requiredDifficulty, RELIEF_AFTER_SECONDS, getOurChainWork, isValidChain, MAX_BLOCK_BYTES
};
