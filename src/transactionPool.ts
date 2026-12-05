import _ from 'lodash';
import {getTxSize, Transaction, TxIn, UnspentTxOut, validateTransaction} from './transaction.js';

// Max total JSON size of the pool: four full blocks. Equal to p2p's MAX_BATCH_BYTES, so the whole pool
// always fits in one gossip message. Without a cap any peer could grow it until the node ran out of memory.
const MAX_POOL_BYTES: number = 4 * 1024 * 1024;

let transactionPool: Transaction[] = [];

const getTransactionPool = () => {
    return _.cloneDeep(transactionPool);
};

const addToTransactionPool = (tx: Transaction, unspentTxOuts: UnspentTxOut[]) => {
    // Peers re-send their whole pool whenever it changes: skip what we already hold before verifying any signature.
    if (transactionPool.some((t) => t.id === tx?.id)) {
        throw Error('transaction already in the pool');
    }

    if (!validateTransaction(tx, unspentTxOuts)) {
        throw Error('Trying to add invalid tx to pool');
    }

    if (!isValidTxForPool(tx, transactionPool)) {
        throw Error('Trying to add invalid tx to pool');
    }
    // No fees, so nothing to rank txs by for eviction: a full pool refuses until a block makes room.
    const poolBytes = transactionPool.reduce((sum, t) => sum + getTxSize(t), 0);
    if (poolBytes + getTxSize(tx) > MAX_POOL_BYTES) {
        throw Error('transaction pool is full (' + poolBytes + ' bytes); try again after the next block');
    }
    console.log('adding to txPool: %s (%d bytes)', tx.id, getTxSize(tx));
    transactionPool.push(tx);
};

const hasTxIn = (txIn: TxIn, unspentTxOuts: UnspentTxOut[]): boolean => {
    const foundTxIn = unspentTxOuts.find((uTxO: UnspentTxOut) => {
        return uTxO.txOutId === txIn.txOutId && uTxO.txOutIndex === txIn.txOutIndex;
    });
    return foundTxIn !== undefined;
};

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
        console.log('removing %d transactions from txPool: %s', invalidTxs.length, invalidTxs.map((tx) => tx.id).join(', '));
        transactionPool = _.without(transactionPool, ...invalidTxs);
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
            console.log('txIn already found in the txPool');
            return false;
        }
    }
    return true;
};

export {addToTransactionPool, getTransactionPool, updateTransactionPool, MAX_POOL_BYTES};
