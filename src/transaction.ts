import _ from 'lodash';
import {
    ADDRESS_VERSIONS, addressFromSeed, coldAddressFromSeed, ColdWitness, getTransactionId, HybridWitness, signCold,
    signHybrid, verifyWitness,
} from './crypto.js';
import {encodeTransaction} from './encoding.js';
import {logger, short} from './log.js';

// Why a transaction or block is invalid: debug level, since peers can send invalid data at will.
const log = logger('tx');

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
        log.debug('Invalid transaction: no binary encoding', {reason: e.message});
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
        log.debug('Invalid transaction: too large', {id: short(transaction.id), bytes: getTxSize(transaction), max: MAX_TX_BYTES});
        return false;
    }

    if (getTransactionId(transaction) !== transaction.id) {
        log.debug('Invalid transaction: id does not match its contents', {id: short(transaction.id)});
        return false;
    }
    // Everything cheap comes before the signatures, the one expensive check (about 1-2 ms per hybrid input, more for
    // a cold one): an attacker can sign a transaction that breaks some other rule as often as they like.
    const missing = transaction.txIns.find((txIn) => findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, aUnspentTxOuts) === undefined);
    if (missing !== undefined) {
        log.debug('Invalid transaction: spends an output that does not exist or is spent',
            {id: short(transaction.id), output: `${short(missing.txOutId)}:${missing.txOutIndex}`});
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
        log.debug('Invalid transaction: outputs pay more than the inputs hold', {id: short(transaction.id)});
        return false;
    }

    // every(), not map() then reduce(): the first bad input ends the work.
    if (!transaction.txIns.every((txIn) => validateTxIn(txIn, transaction, aUnspentTxOuts))) {
        log.debug('Invalid transaction: bad input', {id: short(transaction.id)});
        return false;
    }
    return true;
};

const validateBlockTransactions = (aTransactions: Transaction[], aUnspentTxOuts: UnspentTxOut[], blockIndex: number): boolean => {
    const coinbaseTx = aTransactions[0];
    if (!validateCoinbaseTx(coinbaseTx, blockIndex)) {
        log.debug('Invalid block: bad coinbase', {id: short(coinbaseTx?.id)}); // ids, not contents: a block can be 1 MiB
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
    if (!normalTransactions.every((tx) => validateTransaction(tx, aUnspentTxOuts))) { // stops at the first invalid one
        return false;
    }
    // The coinbase claims exactly the block reward plus the fees of the block's transactions: more would mint coins,
    // and an exact rule keeps every block's issuance checkable.
    const fees = normalTransactions.reduce((sum, tx) => sum + getTxFee(tx, aUnspentTxOuts), 0);
    if (coinbaseTx.txOuts[0].amount !== COINBASE_AMOUNT + fees) {
        log.debug('Invalid block: coinbase claims the wrong amount', {claims: coinbaseTx.txOuts[0].amount, allowed: COINBASE_AMOUNT + fees});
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
                log.debug('Invalid: an output is spent twice (duplicate input)', {output: short(key)});
                return true;
            } else {
                return false;
            }
        })
        .includes(true);
};

const validateCoinbaseTx = (transaction: Transaction, blockIndex: number): boolean => {
    if (transaction == null) {
        log.debug('Invalid block: the first transaction must be the coinbase');
        return false;
    }
    if (getTransactionId(transaction) !== transaction.id) {
        log.debug('Invalid coinbase: id does not match its contents', {id: short(transaction.id)});
        return false;
    }
    if (transaction.txIns.length !== 1) {
        log.debug('Invalid coinbase: it must have exactly one input');
        return false;
    }
    if (transaction.txIns[0] == null || transaction.txIns[0].witness != null) {
        log.debug('Invalid coinbase: its input must not carry a witness');
        return false;
    }
    if (transaction.txIns[0].txOutId !== NULL_TX_ID) {
        log.debug('Invalid coinbase: its input must spend the null outpoint');
        return false;
    }
    if (transaction.txIns[0].txOutIndex !== blockIndex) {
        log.debug('Invalid coinbase: its input index must be the block height', {index: transaction.txIns[0].txOutIndex, height: blockIndex});
        return false;
    }
    if (transaction.txOuts.length !== 1) {
        log.debug('Invalid coinbase: it must have exactly one output');
        return false;
    }
    if (!Number.isSafeInteger(transaction.txOuts[0]?.amount)) {
        log.debug('Invalid coinbase: amount is not a safe integer');
        return false;
    }
    if (!isEncodable(transaction)) {
        return false;
    }
    return true; // the amount itself (reward + fees) is checked in validateBlockTransactions
};

const validateTxIn = (txIn: TxIn, transaction: Transaction, aUnspentTxOuts: UnspentTxOut[]): boolean => {
    const referencedUTxOut: UnspentTxOut = findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, aUnspentTxOuts);
    if (referencedUTxOut == null) {
        log.debug('Invalid input: spends an output that does not exist or is spent', {output: `${short(txIn.txOutId)}:${txIn.txOutIndex}`});
        return false;
    }
    // Keys must hash to the UTXO address, and BOTH ECDSA and ML-DSA signatures must verify.
    if (!verifyWitness(referencedUTxOut.address, transaction.id, txIn.witness)) {
        log.debug('Invalid input: witness does not verify', {tx: short(transaction.id), address: short(referencedUTxOut.address)});
        return false;
    }
    return true;
};

const getTxInAmount = (txIn: TxIn, aUnspentTxOuts: UnspentTxOut[]): number => {
    return findUnspentTxOut(txIn.txOutId, txIn.txOutIndex, aUnspentTxOuts).amount;
};

// Looking an output up in a UTXO set: through an index by outpoint, built on the set's first lookup, instead of a scan
// (7 ms at 300,000 outputs, and validation looks up every input several times). A UTXO set is never changed once
// made, so its index stays right; the set is frozen when indexed, so changing it anyway fails loudly.
const outpointIndex = new WeakMap<UnspentTxOut[], Map<string, UnspentTxOut>>();

// A UTXO set built block by block, as when validating a whole chain: one Map by outpoint, changed in place
// (applyTransactions), instead of a new array, and a new index, per block. That was quadratic: 164 s to validate 14,700
// blocks. The view is an empty array registered with the Map as its index, so findUnspentTxOut, and with it every
// validation function, looks outputs up in the Map through it. Lookups only: the view itself holds nothing.
const outpointKey = (txOutId: string, txOutIndex: number): string => txOutId + ':' + txOutIndex;
const utxoView = (byOutpoint: Map<string, UnspentTxOut>): UnspentTxOut[] => {
    const view = Object.freeze([]) as unknown as UnspentTxOut[];
    outpointIndex.set(view, byOutpoint);
    return view;
};

// What a block's (already validated) transactions do to the UTXO set: spend their inputs, add their outputs.
const applyTransactions = (byOutpoint: Map<string, UnspentTxOut>, transactions: Transaction[]): void => {
    transactions.forEach((tx) => tx.txIns.forEach((txIn) => byOutpoint.delete(outpointKey(txIn.txOutId, txIn.txOutIndex))));
    transactions.forEach((tx) => tx.txOuts.forEach((txOut, index) =>
        byOutpoint.set(outpointKey(tx.id, index), new UnspentTxOut(tx.id, index, txOut.address, txOut.amount))));
};

const findUnspentTxOut = (transactionId: string, index: number, aUnspentTxOuts: UnspentTxOut[]): UnspentTxOut => {
    let byOutpoint = outpointIndex.get(aUnspentTxOuts);
    if (byOutpoint === undefined) {
        Object.freeze(aUnspentTxOuts);
        byOutpoint = new Map(aUnspentTxOuts.map((u) => [outpointKey(u.txOutId, u.txOutIndex), u]));
        outpointIndex.set(aUnspentTxOuts, byOutpoint);
    }
    return byOutpoint.get(outpointKey(transactionId, index));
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
        throw Error('could not find the referenced output');
    }
    const referencedAddress = referencedUnspentTxOut.address;

    // A seed owns two addresses: hot (hybrid) and cold (SLH-DSA). The wallet passes the child seed of the address
    // this output was paid to (crypto.ts, childSeed). Sign with the key that owns it.
    if (referencedAddress === getAddressFromSeed(seed)) {
        return signHybrid(seed, transaction.id);
    }
    if (referencedAddress.startsWith('02') && referencedAddress === coldAddressFromSeed(seed)) {
        return signCold(seed, transaction.id);
    }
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
        log.debug('Invalid block: bad transactions', {height: blockIndex});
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
        log.debug('Invalid input: missing');
        return false;
    } else if (!isValidWitnessStructure(txIn.witness)) {
        log.debug('Invalid input: malformed witness');
        return false;
    } else if (typeof txIn.txOutId !== 'string') {
        log.debug('Invalid input: txOutId is not a string');
        return false;
    } else if (typeof  txIn.txOutIndex !== 'number') {
        log.debug('Invalid input: txOutIndex is not a number');
        return false;
    } else {
        return true;
    }
};

const isValidTxOutStructure = (txOut: TxOut): boolean => {
    if (txOut == null) {
        log.debug('Invalid output: missing');
        return false;
    } else if (typeof txOut.address !== 'string') {
        log.debug('Invalid output: address is not a string');
        return false;
    } else if (!isValidAddress(txOut.address)) {
        log.debug('Invalid output: bad address');
        return false;
    } else if (typeof txOut.amount !== 'number') {
        log.debug('Invalid output: amount is not a number');
        return false;
    } else if (!Number.isSafeInteger(txOut.amount) || txOut.amount <= 0) {
        // Amounts are integers in the smallest unit. Negative outputs [+1000, -950] would balance a 50-coin input
        // and mint 950 coins; float outputs [50, 3e-15, ...] would too, because 50 + 3e-15 === 50.
        log.debug('Invalid output: amount must be a positive integer');
        return false;
    } else {
        return true;
    }
};

const isValidTransactionStructure = (transaction: Transaction) => {
    if (transaction == null || typeof transaction !== 'object') {
        log.debug('Invalid transaction: not an object');
        return false;
    }
    if (typeof transaction.id !== 'string') {
        log.debug('Invalid transaction: id missing');
        return false;
    }
    if (!(transaction.txIns instanceof Array)) {
        log.debug('Invalid transaction: inputs are not a list');
        return false;
    }
    if (transaction.txIns.length === 0) {
        // only the coinbase (validated separately) may create coins without spending any
        log.debug('Invalid transaction: no inputs');
        return false;
    }
    if (!transaction.txIns.every(isValidTxInStructure)) {
        return false;
    }
    if (hasDuplicates(transaction.txIns)) {
        // Spending one output twice doubles its value in the sums. The block-level check alone let such a tx
        // into the pool, where it made every block this node mined invalid.
        log.debug('Invalid transaction: spends the same output twice', {id: short(transaction.id)});
        return false;
    }

    if (!(transaction.txOuts instanceof Array)) {
        log.debug('Invalid transaction: outputs are not a list');
        return false;
    }

    if (!transaction.txOuts.every(isValidTxOutStructure)) {
        return false;
    }
    return isEncodable(transaction);
};

// valid address = known version byte + SHA3-256 hash: exactly 66 lowercase hex characters. Outputs to an unknown
// version are refused: no node could ever verify a spend from them, so the coins would be burned.
const isValidAddress = (address: string): boolean => {
    if (typeof address !== 'string' || !/^[0-9a-f]{66}$/.test(address) || !(address.slice(0, 2) in ADDRESS_VERSIONS)) {
        log.debug('Invalid address: expected a known version byte and 64 hex characters', {address: String(address).slice(0, 140)});
        return false;
    }
    return true;
};

export {
    processTransactions, signTxIn, getTransactionId, isValidAddress, isValidTransactionStructure, validateTransaction,
    UnspentTxOut, TxIn, TxOut, getCoinbaseTransaction, findUnspentTxOut, applyTransactions, utxoView, validateBlockTransactions, getAddressFromSeed, hasDuplicates,
    Transaction, MAX_TX_BYTES, getTxSize, getTxFee, COINBASE_AMOUNT, NULL_TX_ID
};
