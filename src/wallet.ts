import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'fs';
import _ from 'lodash';
import {coldAddressFromSeed, newSeed} from './crypto.js';
import {getAddressFromSeed, getTransactionId, signTxIn, Transaction, TxIn, TxOut, UnspentTxOut} from './transaction.js';
import {logger} from './log.js';

// The wallet is a single 32-byte seed (hex). Every key derives from it: ECDSA + ML-DSA for the hot (01) address,
// SLH-DSA for the cold (02) address.
const seedLocation = process.env.SEED_FILE || 'node/wallet/seed';

const getSeedFromWallet = (): string => {
    return readFileSync(seedLocation, 'utf8').trim();
};

const getAddressFromWallet = (): string => {
    return getAddressFromSeed(getSeedFromWallet());
};

const getColdAddressFromWallet = (): string => {
    return coldAddressFromSeed(getSeedFromWallet());
};

const initWallet = () => {
    // let's not override an existing seed
    if (existsSync(seedLocation)) {
        return;
    }
    writeFileSync(seedLocation, newSeed(), {mode: 0o600});
    logger('wallet').info('Created a new wallet seed', {file: seedLocation});
};

const deleteWallet = () => {
    if (existsSync(seedLocation)) {
        unlinkSync(seedLocation);
    }
};

const getBalance = (address: string, unspentTxOuts: UnspentTxOut[]): number => {
    return _(findUnspentTxOuts(address, unspentTxOuts))
        .map((uTxO: UnspentTxOut) => uTxO.amount)
        .sum();
};

const findUnspentTxOuts = (ownerAddress: string, unspentTxOuts: UnspentTxOut[]) => {
    return _.filter(unspentTxOuts, (uTxO: UnspentTxOut) => uTxO.address === ownerAddress);
};

const findTxOutsForAmount = (amount: number, myUnspentTxOuts: UnspentTxOut[]) => {
    let currentAmount = 0;
    const includedUnspentTxOuts = [];
    for (const myUnspentTxOut of myUnspentTxOuts) {
        includedUnspentTxOuts.push(myUnspentTxOut);
        currentAmount = currentAmount + myUnspentTxOut.amount;
        if (currentAmount >= amount) {
            const leftOverAmount = currentAmount - amount;
            return {includedUnspentTxOuts, leftOverAmount};
        }
    }

    throw Error('not enough coins: required ' + amount + ', available ' + currentAmount +
        ' in ' + myUnspentTxOuts.length + ' unspent outputs (excluding outputs already spent in the pool)');
};

const createTxOuts = (receiverAddress: string, myAddress: string, amount, leftOverAmount: number) => {
    const txOut1: TxOut = new TxOut(receiverAddress, amount);
    if (leftOverAmount === 0) {
        return [txOut1];
    } else {
        const leftOverTx = new TxOut(myAddress, leftOverAmount);
        return [txOut1, leftOverTx];
    }
};

const filterTxPoolTxs = (unspentTxOuts: UnspentTxOut[], transactionPool: Transaction[]): UnspentTxOut[] => {
    const txIns: TxIn[] = _(transactionPool)
        .map((tx: Transaction) => tx.txIns)
        .flatten()
        .value();
    const removable: UnspentTxOut[] = [];
    for (const unspentTxOut of unspentTxOuts) {
        const txIn = _.find(txIns, (aTxIn: TxIn) => {
            return aTxIn.txOutIndex === unspentTxOut.txOutIndex && aTxIn.txOutId === unspentTxOut.txOutId;
        });

        if (txIn === undefined) {

        } else {
            removable.push(unspentTxOut);
        }
    }

    return _.without(unspentTxOuts, ...removable);
};

// Spends from the hot address, or from the cold one if fromCold; change goes back to the address spent from. The fee
// is whatever the inputs hold beyond the payment and the change.
const createTransaction = (receiverAddress: string, amount: number, seed: string,
                           unspentTxOuts: UnspentTxOut[], txPool: Transaction[], fromCold = false, fee = 0): Transaction => {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw Error('amount must be a positive integer (smallest unit): ' + String(JSON.stringify(amount)).slice(0, 50));
    }
    if (!Number.isSafeInteger(fee) || fee < 0) {
        throw Error('fee must be a non-negative integer: ' + String(JSON.stringify(fee)).slice(0, 50));
    }

    const myAddress: string = fromCold ? coldAddressFromSeed(seed) : getAddressFromSeed(seed);
    const myUnspentTxOutsA = unspentTxOuts.filter((uTxO: UnspentTxOut) => uTxO.address === myAddress);

    const myUnspentTxOuts = filterTxPoolTxs(myUnspentTxOutsA, txPool);

    // filter from unspentOutputs such inputs that are referenced in pool
    const {includedUnspentTxOuts, leftOverAmount} = findTxOutsForAmount(amount + fee, myUnspentTxOuts);

    const toUnsignedTxIn = (unspentTxOut: UnspentTxOut) => {
        const txIn: TxIn = new TxIn();
        txIn.txOutId = unspentTxOut.txOutId;
        txIn.txOutIndex = unspentTxOut.txOutIndex;
        return txIn;
    };

    const unsignedTxIns: TxIn[] = includedUnspentTxOuts.map(toUnsignedTxIn);

    const tx: Transaction = new Transaction();
    tx.txIns = unsignedTxIns;
    tx.txOuts = createTxOuts(receiverAddress, myAddress, amount, leftOverAmount);
    tx.id = getTransactionId(tx);

    tx.txIns = tx.txIns.map((txIn: TxIn, index: number) => {
        txIn.witness = signTxIn(tx, index, seed, unspentTxOuts);
        return txIn;
    });

    return tx;
};

export {createTransaction, getAddressFromWallet, getColdAddressFromWallet,
    getSeedFromWallet, getBalance, initWallet, deleteWallet, findUnspentTxOuts};
