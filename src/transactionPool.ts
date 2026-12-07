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

let transactionPool: Transaction[] = [];

// Each pool transaction's size and fee, by id: computed once on admission (neither ever changes). Recomputing them for
// the whole pool on every admission encoded every waiting transaction again: 48 ms per admission with a full pool.
const stats = new Map<string, {size: number, fee: number}>();

const removeFromPool = (txs: Transaction[]): void => {
    transactionPool = _.without(transactionPool, ...txs);
    txs.forEach((tx) => stats.delete(tx.id));
};

const getTransactionPool = () => {
    return _.cloneDeep(transactionPool);
};

// Signatures are checked last, after everything cheap: peers re-send their whole pool whenever it changes, and a
// double spend of the sender's own coin costs nothing to sign again and again. `mayVerify` is asked, with the number
// of inputs, just before the signatures: a peer's verification budget (p2p.ts) pays only for real work.
const addToTransactionPool = (tx: Transaction, unspentTxOuts: UnspentTxOut[],
                              mayVerify: (inputs: number) => boolean = () => true) => {
    if (transactionPool.some((t) => t.id === tx?.id)) {
        throw Error('transaction already in the pool');
    }
    if (!isValidTransactionStructure(tx)) {
        throw Error('Trying to add invalid tx to pool');
    }
    if (!isValidTxForPool(tx, transactionPool)) {
        throw Error('transaction spends an output another pool transaction already spends');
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
    const entries = transactionPool.map((t) => ({t, ...stats.get(t.id)}));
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
    log.debug('Added transaction to pool', {id: short(tx.id), bytes: size, fee, pool: transactionPool.length + 1});
    transactionPool.push(tx);
    stats.set(tx.id, {size, fee});
};

const hasTxIn = (txIn: TxIn, unspentTxOuts: UnspentTxOut[]): boolean =>
    findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, unspentTxOuts) !== undefined;

const updateTransactionPool = (unspentTxOuts: UnspentTxOut[]) => {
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

const getTxPoolIns = (aTransactionPool: Transaction[]): TxIn[] => {
    return _(aTransactionPool)
        .map((tx) => tx.txIns)
        .flatten()
        .value();
};

const isValidTxForPool = (tx: Transaction, aTtransactionPool: Transaction[]): boolean => {
    const txPoolIns: TxIn[] = getTxPoolIns(aTtransactionPool);

    const containsTxIn = (txIns: TxIn[], txIn: TxIn) => {
        return _.find(txPoolIns, ((txPoolIn) => {
            return txIn.txOutIndex === txPoolIn.txOutIndex && txIn.txOutId === txPoolIn.txOutId;
        }));
    };

    for (const txIn of tx.txIns) {
        if (containsTxIn(txPoolIns, txIn)) {
            log.debug('Refused transaction: spends an output another pool transaction spends', {id: short(tx.id)});
            return false;
        }
    }
    return true;
};

export {addToTransactionPool, getTransactionPool, updateTransactionPool, MAX_POOL_BYTES, minRelayFee};
