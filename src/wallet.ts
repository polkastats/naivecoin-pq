import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'fs';
import _ from 'lodash';
import {newSeed} from './crypto.js';
import {getAddressFromSeed, getTransactionId, signTxIn, Transaction, TxIn, TxOut, UnspentTxOut} from './transaction.js';

// The wallet is a single 32-byte seed (hex); both the ECDSA and the ML-DSA keys derive from it.
const seedLocation = process.env.SEED_FILE || 'node/wallet/seed';

const getSeedFromWallet = (): string => {
    return readFileSync(seedLocation, 'utf8').trim();
};

const getAddressFromWallet = (): string => {
    return getAddressFromSeed(getSeedFromWallet());
};

const initWallet = () => {
    // let's not override an existing seed
    if (existsSync(seedLocation)) {
        return;
    }
    writeFileSync(seedLocation, newSeed(), {mode: 0o600});
    console.log('new wallet with seed created to : %s', seedLocation);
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

    const eMsg = 'Cannot create transaction from the available unspent transaction outputs.' +
        ' Required amount:' + amount + '. Available unspentTxOuts:' + JSON.stringify(myUnspentTxOuts);
    throw Error(eMsg);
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

const createTransaction = (receiverAddress: string, amount: number, seed: string,
                           unspentTxOuts: UnspentTxOut[], txPool: Transaction[]): Transaction => {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw Error('amount must be a positive integer (smallest unit): ' + JSON.stringify(amount));
    }

    console.log('txPool: %s', JSON.stringify(txPool));
    const myAddress: string = getAddressFromSeed(seed);
    const myUnspentTxOutsA = unspentTxOuts.filter((uTxO: UnspentTxOut) => uTxO.address === myAddress);

    const myUnspentTxOuts = filterTxPoolTxs(myUnspentTxOutsA, txPool);

    // filter from unspentOutputs such inputs that are referenced in pool
    const {includedUnspentTxOuts, leftOverAmount} = findTxOutsForAmount(amount, myUnspentTxOuts);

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

export {createTransaction, getAddressFromWallet,
    getSeedFromWallet, getBalance, initWallet, deleteWallet, findUnspentTxOuts};
