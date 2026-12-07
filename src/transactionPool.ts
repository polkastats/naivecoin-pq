import _ from 'lodash';
import {logger, short} from './log.js';
import {
    findUnspentTxOut, getTxFee, getTxSize, isValidTransactionStructure, Transaction, TxIn, UnspentTxOut, validateTransaction
} from './transaction.js';

const log = logger('txpool');

// The smallest fee this node accepts into its pool (pool policy, not consensus). 0 by default, for local play; a
// public testnet node sets it so that filling the pool costs something.
const minRelayFee: number = parseInt(process.env.MIN_RELAY_FEE) || 0;

// Max total size of the pool (binary encoding): four full blocks. Equal to p2p's MAX_BATCH_BYTES, so the whole pool
// always fits in one gossip message. Without a cap any peer could grow it until the node ran out of memory.
const MAX_POOL_BYTES: number = 4 * 1024 * 1024;

// How long a transaction may wait. One that no miner takes (a fee below what miners ask) would otherwise wait forever,
// and its coins with it: the wallet can't spend coins a pool transaction already spends. After this it is dropped, and
// they are free again. (Peers that still hold it may offer it again; each node drops it on its own clock.)
const POOL_EXPIRY_MS = 60 * 60 * 1000;

let transactionPool: Transaction[] = [];

// Each pool transaction's size, fee and arrival time, by id: computed once on admission (none ever changes).
// Recomputing size and fee for the whole pool on every admission encoded every waiting transaction again: 48 ms per
// admission with a full pool.
const stats = new Map<string, {size: number, fee: number, since: number}>();

const removeFromPool = (txs: Transaction[]): void => {
    transactionPool = _.without(transactionPool, ...txs);
    txs.forEach((tx) => stats.delete(tx.id));
};

// Drop what has waited longer than POOL_EXPIRY_MS. Runs whenever the pool is read or changed.
const expireTransactions = (now: number = Date.now()): void => {
    const expired = transactionPool.filter((tx) => now - stats.get(tx.id).since > POOL_EXPIRY_MS);
    if (expired.length > 0) {
        log.info('Dropped transactions that waited too long', {count: expired.length, after: `${POOL_EXPIRY_MS / 60000}min`});
        removeFromPool(expired);
    }
};

const getTransactionPool = () => {
    expireTransactions();
    return _.cloneDeep(transactionPool);
};

// What a transaction pays (inputs minus outputs), or null if an input isn't in the UTXO set. No signature checked.
const feeOf = (tx: Transaction, unspentTxOuts: UnspentTxOut[]): number | null =>
    tx.txIns.every((txIn) => findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, unspentTxOuts) !== undefined)
        ? getTxFee(tx, unspentTxOuts) : null;

// Signatures are checked last, after everything cheap: peers re-send their whole pool whenever it changes, and a
// double spend of the sender's own coin costs nothing to sign again and again. `mayVerify` is asked, with the number
// of inputs, just before the signatures: a peer's verification budget (p2p.ts) pays only for real work.
//
// Replacement by fee: a transaction that spends coins waiting transactions already spend replaces them all if it pays
// at least their fees together plus max(1, MIN_RELAY_FEE). That is the way out for a payment stuck with too low a fee:
// spend the same coins again, paying more. Each replacement must pay more than the last, so replacing again and again
// costs real coins, and one that doesn't pay enough is refused before its signatures are checked.
const addToTransactionPool = (tx: Transaction, unspentTxOuts: UnspentTxOut[],
                              mayVerify: (inputs: number) => boolean = () => true) => {
    expireTransactions();
    if (transactionPool.some((t) => t.id === tx?.id)) {
        throw Error('transaction already in the pool');
    }
    if (!isValidTransactionStructure(tx)) {
        throw Error('Trying to add invalid tx to pool');
    }
    const replaced = conflictsWith(tx, transactionPool);
    if (replaced.length > 0) {
        const needed = replaced.reduce((sum, t) => sum + stats.get(t.id).fee, 0) + Math.max(1, minRelayFee);
        const offered = feeOf(tx, unspentTxOuts);
        if (offered === null || offered < needed) {
            log.debug('Refused transaction: spends an output another pool transaction spends', {id: short(tx.id),
                fee: offered, needed});
            throw Error('transaction spends an output another pool transaction already spends; '
                + `to replace it, pay a fee of at least ${needed}`);
        }
    }
    if (!mayVerify(tx.txIns.length)) {
        throw Error('over the verification budget');
    }
    if (!validateTransaction(tx, unspentTxOuts)) {
        throw Error('Trying to add invalid tx to pool');
    }
    const fee = getTxFee(tx, unspentTxOuts);
    if (fee < minRelayFee) {
        throw Error(`fee ${fee} is below this node's minimum of ${minRelayFee}`);
    }
    // A full pool makes room by evicting what pays less per byte than the newcomer; if that isn't enough, it refuses.
    const size = getTxSize(tx);
    const entries = transactionPool.filter((t) => !replaced.includes(t)).map((t) => ({t, ...stats.get(t.id)}));
    let poolBytes = entries.reduce((sum, e) => sum + e.size, 0);
    const evicted: Transaction[] = [];
    if (poolBytes + size > MAX_POOL_BYTES) {
        for (const cheapest of entries.sort((a, b) => a.fee / a.size - b.fee / b.size)) {
            if (poolBytes + size <= MAX_POOL_BYTES || cheapest.fee / cheapest.size >= fee / size) {
                break;
            }
            evicted.push(cheapest.t);
            poolBytes -= cheapest.size;
        }
    }
    if (poolBytes + size > MAX_POOL_BYTES) {
        log.debug('Refused transaction: pool full', {id: short(tx.id), poolBytes, max: MAX_POOL_BYTES});
        throw Error('transaction pool is full (' + poolBytes + ' bytes); pay a higher fee or try again after the next block');
    }
    if (evicted.length > 0) {
        log.debug('Pool full: evicted transactions paying less per byte', {count: evicted.length});
        removeFromPool(evicted);
    }
    if (replaced.length > 0) {
        log.info('Replaced waiting transactions with one paying a higher fee', {id: short(tx.id), fee,
            replaced: replaced.map((t) => short(t.id)).join(',')});
        removeFromPool(replaced);
    }
    log.debug('Added transaction to pool', {id: short(tx.id), bytes: size, fee, pool: transactionPool.length + 1});
    transactionPool.push(tx);
    stats.set(tx.id, {size, fee, since: Date.now()});
};

const hasTxIn = (txIn: TxIn, unspentTxOuts: UnspentTxOut[]): boolean =>
    findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, unspentTxOuts) !== undefined;

const updateTransactionPool = (unspentTxOuts: UnspentTxOut[]) => {
    expireTransactions();
    const invalidTxs = [];
    for (const tx of transactionPool) {
        for (const txIn of tx.txIns) {
            if (!hasTxIn(txIn, unspentTxOuts)) {
                invalidTxs.push(tx);
                break;
            }
        }
    }
    if (invalidTxs.length > 0) {
        log.debug('Removed mined or conflicting transactions from pool', {count: invalidTxs.length, left: transactionPool.length - invalidTxs.length});
        removeFromPool(invalidTxs);
    }
};

// The waiting transactions that spend an output `tx` spends too.
const conflictsWith = (tx: Transaction, pool: Transaction[]): Transaction[] => {
    const spends = new Set(tx.txIns.map((txIn: TxIn) => txIn.txOutId + ':' + txIn.txOutIndex));
    return pool.filter((t) => t.txIns.some((txIn) => spends.has(txIn.txOutId + ':' + txIn.txOutIndex)));
};

export {addToTransactionPool, expireTransactions, getTransactionPool, updateTransactionPool, MAX_POOL_BYTES, minRelayFee,
    POOL_EXPIRY_MS};
