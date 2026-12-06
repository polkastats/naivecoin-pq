import _ from 'lodash';
import {
    ADDRESS_VERSIONS, addressFromSeed, coldAddressFromSeed, ColdWitness, getTransactionId, HybridWitness, signCold,
    signHybrid, verifyWitness,
} from './crypto.js';
import {encodeTransaction} from './encoding.js';

const COINBASE_AMOUNT: number = 50;

// Max size of one transaction in its binary encoding (encoding.ts). A hybrid input is 5,395 bytes (5,358 of keys and
// signatures), so 64 KiB allows up to 12 inputs. See docs/results.md.
const MAX_TX_BYTES: number = 64 * 1024;

// The coinbase input spends no output: it points at the null outpoint, 32 zero bytes (every txOutId is 32 bytes).
const NULL_TX_ID: string = '0'.repeat(64);

// Size in bytes of the binary encoding: what the limits and fee rates count. Throws if the transaction has none.
const getTxSize = (transaction: Transaction): number => encodeTransaction(transaction).length;

// A transaction must have a binary encoding: it is the form that is hashed into blocks, measured, sent and stored.
// (This also enforces exact lengths and lowercase hex for every field.)
const isEncodable = (transaction: Transaction): boolean => {
    try {
        encodeTransaction(transaction);
        return true;
    } catch (e) {
        console.log('transaction has no binary encoding: %s', e.message);
        return false;
    }
};

class UnspentTxOut {
    public readonly txOutId: string;
    public readonly txOutIndex: number;
    public readonly address: string;
    public readonly amount: number;

    constructor(txOutId: string, txOutIndex: number, address: string, amount: number) {
        this.txOutId = txOutId;
        this.txOutIndex = txOutIndex;
        this.address = address;
        this.amount = amount;
    }
}

class TxIn {
    public txOutId: string;
    public txOutIndex: number;
    // Public key(s) + signature(s) for the spent output's address version (01: hybrid, 02: cold).
    // Absent (null) in the coinbase input.
    public witness: HybridWitness | ColdWitness | null;
}

class TxOut {
    public address: string;
    public amount: number;

    constructor(address: string, amount: number) {
        this.address = address;
        this.amount = amount;
    }
}

class Transaction {

    public id: string;

    public txIns: TxIn[];
    public txOuts: TxOut[];
}

// getTransactionId lives in crypto.ts, which also runs in the browser wallet: one id rule for both.

const validateTransaction = (transaction: Transaction, aUnspentTxOuts: UnspentTxOut[]): boolean => {

    if (!isValidTransactionStructure(transaction)) {
        return false;
    }

    if (getTxSize(transaction) > MAX_TX_BYTES) {
        console.log('transaction too large: %d bytes > %d', getTxSize(transaction), MAX_TX_BYTES);
        return false;
    }

    if (getTransactionId(transaction) !== transaction.id) {
        console.log('invalid tx id: ' + transaction.id);
        return false;
    }
    const hasValidTxIns: boolean = transaction.txIns
        .map((txIn) => validateTxIn(txIn, transaction, aUnspentTxOuts))
        .reduce((a, b) => a && b, true);

    if (!hasValidTxIns) {
        console.log('some of the txIns are invalid in tx: ' + transaction.id);
        return false;
    }

    const totalTxInValues: number = transaction.txIns
        .map((txIn) => getTxInAmount(txIn, aUnspentTxOuts))
        .reduce((a, b) => (a + b), 0);

    const totalTxOutValues: number = transaction.txOuts
        .map((txOut) => txOut.amount)
        .reduce((a, b) => (a + b), 0);

    // Outputs may pay less than the inputs hold: the difference is the fee, which the block's miner claims.
    if (totalTxOutValues > totalTxInValues) {
        console.log('outputs pay more than the inputs hold in tx: ' + transaction.id);
        return false;
    }

    return true;
};

const validateBlockTransactions = (aTransactions: Transaction[], aUnspentTxOuts: UnspentTxOut[], blockIndex: number): boolean => {
    const coinbaseTx = aTransactions[0];
    if (!validateCoinbaseTx(coinbaseTx, blockIndex)) {
        console.log('invalid coinbase transaction: %s', String(coinbaseTx?.id).slice(0, 64)); // ids, not contents: a block can be 1 MiB
        return false;
    }

    // check for duplicate txIns. Each txIn can be included only once
    const txIns: TxIn[] = _(aTransactions)
        .map((tx) => tx.txIns)
        .flatten()
        .value();

    if (hasDuplicates(txIns)) {
        return false;
    }

    // all but coinbase transactions
    const normalTransactions: Transaction[] = aTransactions.slice(1);
    if (!normalTransactions.map((tx) => validateTransaction(tx, aUnspentTxOuts)).reduce((a, b) => (a && b), true)) {
        return false;
    }
    // The coinbase claims exactly the block reward plus the fees of the block's transactions: more would mint coins,
    // and an exact rule keeps every block's issuance checkable.
    const fees = normalTransactions.reduce((sum, tx) => sum + getTxFee(tx, aUnspentTxOuts), 0);
    if (coinbaseTx.txOuts[0].amount !== COINBASE_AMOUNT + fees) {
        console.log('coinbase claims %s, the reward plus fees is %d', String(coinbaseTx.txOuts[0].amount), COINBASE_AMOUNT + fees);
        return false;
    }
    return true;
};

// The fee a valid transaction pays: what its inputs hold minus what its outputs pay.
const getTxFee = (transaction: Transaction, aUnspentTxOuts: UnspentTxOut[]): number =>
    transaction.txIns.map((txIn) => getTxInAmount(txIn, aUnspentTxOuts)).reduce((a, b) => a + b, 0)
    - transaction.txOuts.map((txOut) => txOut.amount).reduce((a, b) => a + b, 0);

const hasDuplicates = (txIns: TxIn[]): boolean => {
    const groups = _.countBy(txIns, (txIn: TxIn) => txIn.txOutId + txIn.txOutIndex);
    return _(groups)
        .map((value, key) => {
            if (value > 1) {
                console.log('duplicate txIn: ' + key);
                return true;
            } else {
                return false;
            }
        })
        .includes(true);
};

const validateCoinbaseTx = (transaction: Transaction, blockIndex: number): boolean => {
    if (transaction == null) {
        console.log('the first transaction in the block must be coinbase transaction');
        return false;
    }
    if (getTransactionId(transaction) !== transaction.id) {
        console.log('invalid coinbase tx id: ' + transaction.id);
        return false;
    }
    if (transaction.txIns.length !== 1) {
        console.log('one txIn must be specified in the coinbase transaction');
        return false;
    }
    if (transaction.txIns[0] == null || transaction.txIns[0].witness != null) {
        console.log('the coinbase txIn must not carry a witness');
        return false;
    }
    if (transaction.txIns[0].txOutId !== NULL_TX_ID) {
        console.log('the coinbase txIn must spend the null outpoint (32 zero bytes)');
        return false;
    }
    if (transaction.txIns[0].txOutIndex !== blockIndex) {
        console.log('the txIn signature in coinbase tx must be the block height');
        return false;
    }
    if (transaction.txOuts.length !== 1) {
        console.log('invalid number of txOuts in coinbase transaction');
        return false;
    }
    if (!Number.isSafeInteger(transaction.txOuts[0]?.amount)) {
        console.log('invalid coinbase amount in coinbase transaction');
        return false;
    }
    if (!isEncodable(transaction)) {
        return false;
    }
    return true; // the amount itself (reward + fees) is checked in validateBlockTransactions
};

const validateTxIn = (txIn: TxIn, transaction: Transaction, aUnspentTxOuts: UnspentTxOut[]): boolean => {
    const referencedUTxOut: UnspentTxOut =
        aUnspentTxOuts.find((uTxO) => uTxO.txOutId === txIn.txOutId && uTxO.txOutIndex === txIn.txOutIndex);
    if (referencedUTxOut == null) {
        console.log('referenced txOut not found: %s:%d', txIn.txOutId, txIn.txOutIndex);
        return false;
    }
    // Keys must hash to the UTXO address, and BOTH ECDSA and ML-DSA signatures must verify.
    if (!verifyWitness(referencedUTxOut.address, transaction.id, txIn.witness)) {
        console.log('invalid txIn witness, txId: %s address: %s', transaction.id, referencedUTxOut.address);
        return false;
    }
    return true;
};

const getTxInAmount = (txIn: TxIn, aUnspentTxOuts: UnspentTxOut[]): number => {
    return findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, aUnspentTxOuts).amount;
};

const findUnspentTxOut = (transactionId: string, index: number, aUnspentTxOuts: UnspentTxOut[]): UnspentTxOut => {
    return aUnspentTxOuts.find((uTxO) => uTxO.txOutId === transactionId && uTxO.txOutIndex === index);
};

const getCoinbaseTransaction = (address: string, blockIndex: number, fees: number = 0): Transaction => {
    const t = new Transaction();
    const txIn: TxIn = new TxIn();
    txIn.witness = null;
    txIn.txOutId = NULL_TX_ID;
    txIn.txOutIndex = blockIndex;

    t.txIns = [txIn];
    t.txOuts = [new TxOut(address, COINBASE_AMOUNT + fees)];
    t.id = getTransactionId(t);
    return t;
};

const signTxIn = (transaction: Transaction, txInIndex: number,
                  seed: string, aUnspentTxOuts: UnspentTxOut[]): HybridWitness | ColdWitness => {
    const txIn: TxIn = transaction.txIns[txInIndex];

    const referencedUnspentTxOut: UnspentTxOut = findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, aUnspentTxOuts);
    if (referencedUnspentTxOut == null) {
        console.log('could not find referenced txOut');
        throw Error();
    }
    const referencedAddress = referencedUnspentTxOut.address;

    // The seed owns two addresses: hot (hybrid) and cold (SLH-DSA). Sign with the key that owns this output.
    if (referencedAddress === getAddressFromSeed(seed)) {
        return signHybrid(seed, transaction.id);
    }
    if (referencedAddress.startsWith('02') && referencedAddress === coldAddressFromSeed(seed)) {
        return signCold(seed, transaction.id);
    }
    console.log('trying to sign an input with a seed that does not own the referenced output');
    throw Error('seed does not own the referenced output');
};

const updateUnspentTxOuts = (aTransactions: Transaction[], aUnspentTxOuts: UnspentTxOut[]): UnspentTxOut[] => {
    const newUnspentTxOuts: UnspentTxOut[] = aTransactions
        .map((t) => {
            return t.txOuts.map((txOut, index) => new UnspentTxOut(t.id, index, txOut.address, txOut.amount));
        })
        .reduce((a, b) => a.concat(b), []);

    const consumedTxOuts: UnspentTxOut[] = aTransactions
        .map((t) => t.txIns)
        .reduce((a, b) => a.concat(b), [])
        .map((txIn) => new UnspentTxOut(txIn.txOutId, txIn.txOutIndex, '', 0));

    const resultingUnspentTxOuts = aUnspentTxOuts
        .filter(((uTxO) => !findUnspentTxOut(uTxO.txOutId, uTxO.txOutIndex, consumedTxOuts)))
        .concat(newUnspentTxOuts);

    return resultingUnspentTxOuts;
};

const processTransactions = (aTransactions: Transaction[], aUnspentTxOuts: UnspentTxOut[], blockIndex: number) => {

    if (!validateBlockTransactions(aTransactions, aUnspentTxOuts, blockIndex)) {
        console.log('invalid block transactions');
        return null;
    }
    return updateUnspentTxOuts(aTransactions, aUnspentTxOuts);
};

const getAddressFromSeed = (seed: string): string => addressFromSeed(seed);

// Shape only; exact byte lengths are checked by the verifier (verifyWitness).
const isValidWitnessStructure = (w: any): boolean =>
    w != null && typeof w === 'object' && (
        (typeof w.ecPub === 'string' && typeof w.pqPub === 'string'
            && typeof w.ecSig === 'string' && typeof w.pqSig === 'string')   // 01: hybrid
        || (typeof w.slhPub === 'string' && typeof w.slhSig === 'string'));  // 02: cold

const isValidTxInStructure = (txIn: TxIn): boolean => {
    if (txIn == null) {
        console.log('txIn is null');
        return false;
    } else if (!isValidWitnessStructure(txIn.witness)) {
        console.log('invalid witness in txIn');
        return false;
    } else if (typeof txIn.txOutId !== 'string') {
        console.log('invalid txOutId type in txIn');
        return false;
    } else if (typeof  txIn.txOutIndex !== 'number') {
        console.log('invalid txOutIndex type in txIn');
        return false;
    } else {
        return true;
    }
};

const isValidTxOutStructure = (txOut: TxOut): boolean => {
    if (txOut == null) {
        console.log('txOut is null');
        return false;
    } else if (typeof txOut.address !== 'string') {
        console.log('invalid address type in txOut');
        return false;
    } else if (!isValidAddress(txOut.address)) {
        console.log('invalid TxOut address');
        return false;
    } else if (typeof txOut.amount !== 'number') {
        console.log('invalid amount type in txOut');
        return false;
    } else if (!Number.isSafeInteger(txOut.amount) || txOut.amount <= 0) {
        // Amounts are integers in the smallest unit. Negative outputs [+1000, -950] would balance a 50-coin input
        // and mint 950 coins; float outputs [50, 3e-15, ...] would too, because 50 + 3e-15 === 50.
        console.log('txOut amount must be a positive integer');
        return false;
    } else {
        return true;
    }
};

const isValidTransactionStructure = (transaction: Transaction) => {
    if (transaction == null || typeof transaction !== 'object') {
        console.log('transaction is not an object');
        return false;
    }
    if (typeof transaction.id !== 'string') {
        console.log('transactionId missing');
        return false;
    }
    if (!(transaction.txIns instanceof Array)) {
        console.log('invalid txIns type in transaction');
        return false;
    }
    if (transaction.txIns.length === 0) {
        // only the coinbase (validated separately) may create coins without spending any
        console.log('transaction has no inputs');
        return false;
    }
    if (!transaction.txIns
            .map(isValidTxInStructure)
            .reduce((a, b) => (a && b), true)) {
        return false;
    }
    if (hasDuplicates(transaction.txIns)) {
        // Spending one output twice doubles its value in the sums. The block-level check alone let such a tx
        // into the pool, where it made every block this node mined invalid.
        console.log('transaction spends the same output twice');
        return false;
    }

    if (!(transaction.txOuts instanceof Array)) {
        console.log('invalid txOuts type in transaction');
        return false;
    }

    if (!transaction.txOuts
            .map(isValidTxOutStructure)
            .reduce((a, b) => (a && b), true)) {
        return false;
    }
    return isEncodable(transaction);
};

// valid address = known version byte + SHA3-256 hash: exactly 66 lowercase hex characters. Outputs to an unknown
// version are refused: no node could ever verify a spend from them, so the coins would be burned.
const isValidAddress = (address: string): boolean => {
    if (typeof address !== 'string' || !/^[0-9a-f]{66}$/.test(address) || !(address.slice(0, 2) in ADDRESS_VERSIONS)) {
        console.log('invalid address (expected a known version byte + 64 hex characters): %s', String(address).slice(0, 140));
        return false;
    }
    return true;
};

export {
    processTransactions, signTxIn, getTransactionId, isValidAddress, validateTransaction,
    UnspentTxOut, TxIn, TxOut, getCoinbaseTransaction, getAddressFromSeed, hasDuplicates,
    Transaction, MAX_TX_BYTES, getTxSize, getTxFee, COINBASE_AMOUNT, NULL_TX_ID
};
