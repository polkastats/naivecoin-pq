import {appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync} from 'fs';
import {addressFromSeed, childSeed, coldAddressFromSeed, COLD_SIZES, newSeed, SIZES} from './crypto.js';
import {getTransactionId, MAX_TX_BYTES, signTxIn, Transaction, TxIn, TxOut, UnspentTxOut} from './transaction.js';
import {logger} from './log.js';

// The wallet is a single 32-byte seed (hex), and every key derives from it: hot (01, ECDSA + ML-DSA) and cold (02,
// SLH-DSA) addresses, numbered 0, 1, 2, ... (crypto.ts, childSeed). Each address is paid once: every payment received,
// every change output and every mined block goes to a fresh one, the first that neither the chain nor the pool has
// ever paid. Its public keys stay hidden behind the hash until its coins are spent, and then no coin is left behind
// them (pickCoins). Nor does one address link a wallet's payments together.
const seedLocation = process.env.SEED_FILE || 'node/wallet/seed';

export type Kind = 'hot' | 'cold';

// Whether the chain (ever, not only its unspent outputs) or the pool has paid an address.
export type UsedCheck = (address: string) => boolean;

// Restoring from the seed alone looks this far past the last paid address (BIP 44's gap limit). The wallet never hands
// out an address beyond its first unpaid one, so a gap means only payments that never confirmed.
const GAP = 5;

// Addresses derived so far, by seed and kind, in index order. Deriving is slow (about 4 ms a hot address, 0.27 s a
// cold one) and a miner takes a new address for every block, so the node's own are also kept in a file next to the
// seed: one "<kind> <address>" line each, in index order per kind. Only a cache: rebuilt if missing, damaged, or
// written for another seed.
const derived = new Map<string, string[]>();
const cacheLocation = seedLocation + '.addresses';
let cachedSeed: string | null = null;

const addressAt = (seed: string, kind: Kind, index: number): string => {
    const key = kind + ':' + seed;
    if (!derived.has(key)) {
        derived.set(key, []);
    }
    const addresses = derived.get(key);
    while (addresses.length <= index) {
        const child = childSeed(seed, addresses.length);
        const address = kind === 'hot' ? addressFromSeed(child) : coldAddressFromSeed(child);
        addresses.push(address);
        if (seed === cachedSeed) {
            try {
                appendFileSync(cacheLocation, `${kind} ${address}\n`);
            } catch {
                // only a cache (a full disk, say): derived again on the next start
            }
        }
    }
    return addresses[index];
};

const loadAddressCache = (seed: string): void => {
    const lists: Record<Kind, string[]> = {hot: [], cold: []};
    const lines = existsSync(cacheLocation) ? readFileSync(cacheLocation, 'utf8').split('\n') : [];
    for (const line of lines) {
        const [kind, address] = line.split(' ');
        if (!((kind === 'hot' && /^01[0-9a-f]{64}$/.test(address)) || (kind === 'cold' && /^02[0-9a-f]{64}$/.test(address)))) {
            break; // the end, or a line cut short by a crash
        }
        lists[kind].push(address);
    }
    if (lists.hot[0] !== addressFromSeed(childSeed(seed, 0))) {
        lists.hot = [];
        lists.cold = [];
    }
    writeFileSync(cacheLocation, [...lists.hot.map((a) => `hot ${a}\n`), ...lists.cold.map((a) => `cold ${a}\n`)].join(''),
        {mode: 0o600});
    derived.set('hot:' + seed, lists.hot);
    derived.set('cold:' + seed, lists.cold);
    cachedSeed = seed;
};

// The wallet's addresses of one kind, in index order: every one up to the last paid, then GAP unpaid ones.
const walletAddresses = (seed: string, kind: Kind, used: UsedCheck): string[] => {
    const addresses: string[] = [];
    for (let unpaid = 0; unpaid < GAP;) {
        const address = addressAt(seed, kind, addresses.length);
        addresses.push(address);
        unpaid = used(address) ? 0 : unpaid + 1;
    }
    return addresses;
};

// Where the next payment to this wallet goes: its first address never paid, other than those in `avoid`.
const freshAddress = (seed: string, kind: Kind, used: UsedCheck, avoid: string[] = []): string => {
    for (let index = 0; ; index++) {
        const address = addressAt(seed, kind, index);
        if (!used(address) && !avoid.includes(address)) {
            return address;
        }
    }
};

// Without the chain's history: paid if it holds unspent coins or a pool transaction pays it. The node also knows the
// history (blockchain.ts, addressUsed), so an address whose coins were all spent is never handed out again.
const paidIn = (unspentTxOuts: UnspentTxOut[], txPool: Transaction[]): UsedCheck => {
    const paid = new Set([...unspentTxOuts.map((u) => u.address), ...txPool.flatMap((tx) => tx.txOuts.map((o) => o.address))]);
    return (address) => paid.has(address);
};

const getSeedFromWallet = (): string => {
    return readFileSync(seedLocation, 'utf8').trim();
};

const initWallet = () => {
    // let's not override an existing seed
    if (!existsSync(seedLocation)) {
        writeFileSync(seedLocation, newSeed(), {mode: 0o600});
        logger('wallet').info('Created a new wallet seed', {file: seedLocation});
    }
    loadAddressCache(getSeedFromWallet());
};

const deleteWallet = () => {
    for (const file of [seedLocation, cacheLocation]) {
        if (existsSync(file)) {
            unlinkSync(file);
        }
    }
};

// The wallet's unspent outputs of one kind, at any of its addresses.
const findUnspentTxOuts = (seed: string, kind: Kind, unspentTxOuts: UnspentTxOut[], used: UsedCheck): UnspentTxOut[] => {
    const mine = new Set(walletAddresses(seed, kind, used));
    return unspentTxOuts.filter((u) => mine.has(u.address));
};

const getBalance = (seed: string, kind: Kind, unspentTxOuts: UnspentTxOut[], used: UsedCheck): number =>
    findUnspentTxOuts(seed, kind, unspentTxOuts, used).reduce((sum, u) => sum + u.amount, 0);

// What one input adds (outpoint 36 bytes, witness type 1, public keys, signatures), and so how many fit in one
// transaction beside two outputs: 12 hot, 8 cold.
const INPUT_BYTES: Record<Kind, number> = {
    hot: 37 + SIZES.ecPub + SIZES.pqPub + SIZES.ecSig + SIZES.pqSig,
    cold: 37 + COLD_SIZES.slhPub + COLD_SIZES.slhSig,
};
const maxInputs = (kind: Kind): number => Math.floor((MAX_TX_BYTES - 100) / INPUT_BYTES[kind]);

// Payments merge coins (many in, one change out); receiving is what adds them, one per payment, faucet payout or mined
// block. A wallet holding more spendable hot coins than this merges them before a payment can meet the 12-input limit
// unawares: a payment also spends further coins (pickCoins), and a node with AUTO_CONSOLIDATE=1 merges them itself
// (createConsolidation). The browser wallet does the same, and offers to combine. Wallet policy, not a consensus rule.
// Cold coins are only ever spent as payments need: they're meant to stay put, and SLH-DSA signs slowly.
const CONSOLIDATE_ABOVE = 8;

// Coins covering `amount`, in the order given. Spending reveals an address's public keys, so all of an address's coins
// go together when they fit in one transaction: none is left behind keys that are now public. (Usually an address
// holds one coin; more only if a payer reused it, or for a wallet from before fresh addresses.) An address with more
// coins than fit gives only as many as the amount needs. With `sweep`, further whole addresses follow, oldest first,
// as long as they fit: coins merged into the change (Bitcoin Core's coin selection does the same when fees are low).
const pickCoins = (amount: number, coins: UnspentTxOut[], limit: number, sweep = false) => {
    const byAddress = new Map<string, UnspentTxOut[]>();
    for (const coin of coins) {
        byAddress.has(coin.address) ? byAddress.get(coin.address).push(coin) : byAddress.set(coin.address, [coin]);
    }
    const groups = [...byAddress.values()];
    const picked: UnspentTxOut[] = [];
    let total = 0;
    let next = 0;
    for (; next < groups.length && total < amount; next++) {
        const group = groups[next];
        const whole = picked.length + group.length <= limit;
        for (const coin of group) {
            if (picked.length === limit || (!whole && total >= amount)) {
                break;
            }
            picked.push(coin);
            total += coin.amount;
        }
    }
    for (; sweep && total >= amount && next < groups.length; next++) {
        if (picked.length + groups[next].length <= limit) {
            picked.push(...groups[next]);
            total += groups[next].reduce((sum, c) => sum + c.amount, 0);
        }
    }
    if (total < amount) {
        const available = coins.reduce((sum, c) => sum + c.amount, 0);
        throw Error(available >= amount
            ? `not enough coins in ${limit} inputs, the most one transaction holds: required ${amount}, they hold ${total}; `
                + 'send yourself smaller amounts first to consolidate'
            : `not enough coins: required ${amount}, available ${available} in ${coins.length} unspent outputs `
                + '(excluding outputs already spent in the pool)');
    }
    return {includedUnspentTxOuts: picked, leftOverAmount: total - amount};
};

// Outputs a pool transaction already spends can't be spent again.
const filterTxPoolTxs = (unspentTxOuts: UnspentTxOut[], transactionPool: Transaction[]): UnspentTxOut[] => {
    const pending = new Set(transactionPool.flatMap((tx) => tx.txIns.map((txIn) => txIn.txOutId + ':' + txIn.txOutIndex)));
    return unspentTxOuts.filter((u) => !pending.has(u.txOutId + ':' + u.txOutIndex));
};

// Spends the wallet's hot coins, or its cold ones if fromCold, from its oldest addresses first; change goes to a fresh
// address of the same kind. The fee is whatever the inputs hold beyond the payment and the change. `used` should know
// the chain's history (the node passes it); the default sees only unspent outputs and the pool.
const createTransaction = (receiverAddress: string, amount: number, seed: string, unspentTxOuts: UnspentTxOut[],
                           txPool: Transaction[], fromCold = false, fee = 0,
                           used: UsedCheck = paidIn(unspentTxOuts, txPool)): Transaction => {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw Error('amount must be a positive integer (smallest unit): ' + String(JSON.stringify(amount)).slice(0, 50));
    }
    if (!Number.isSafeInteger(fee) || fee < 0) {
        throw Error('fee must be a non-negative integer: ' + String(JSON.stringify(fee)).slice(0, 50));
    }

    const kind: Kind = fromCold ? 'cold' : 'hot';
    const {coins, indexOf} = spendableCoins(seed, kind, unspentTxOuts, txPool, used);
    const sweep = kind === 'hot' && coins.length > CONSOLIDATE_ABOVE;
    const {includedUnspentTxOuts, leftOverAmount} = pickCoins(amount + fee, coins, maxInputs(kind), sweep);
    const txOuts = [new TxOut(receiverAddress, amount)];
    if (leftOverAmount > 0) {
        txOuts.push(new TxOut(freshAddress(seed, kind, used, [receiverAddress]), leftOverAmount));
    }
    return signedTransaction(seed, includedUnspentTxOuts, txOuts, indexOf, unspentTxOuts);
};

// The wallet's coins of one kind that no pool transaction spends yet, oldest address first, and each address's index.
const spendableCoins = (seed: string, kind: Kind, unspentTxOuts: UnspentTxOut[], txPool: Transaction[], used: UsedCheck) => {
    const indexOf = new Map(walletAddresses(seed, kind, used).map((address, index) => [address, index]));
    const coins = filterTxPoolTxs(unspentTxOuts.filter((u) => indexOf.has(u.address)), txPool)
        .sort((a, b) => indexOf.get(a.address) - indexOf.get(b.address));
    return {coins, indexOf};
};

const signedTransaction = (seed: string, spent: UnspentTxOut[], txOuts: TxOut[], indexOf: Map<string, number>,
                           unspentTxOuts: UnspentTxOut[]): Transaction => {
    const tx: Transaction = new Transaction();
    tx.txIns = spent.map((unspentTxOut) => {
        const txIn: TxIn = new TxIn();
        txIn.txOutId = unspentTxOut.txOutId;
        txIn.txOutIndex = unspentTxOut.txOutIndex;
        return txIn;
    });
    tx.txOuts = txOuts;
    tx.id = getTransactionId(tx);

    // Each input is signed with the keys of the address it spends.
    tx.txIns.forEach((txIn: TxIn, index: number) => {
        const owner = childSeed(seed, indexOf.get(spent[index].address));
        txIn.witness = signTxIn(tx, index, owner, unspentTxOuts);
    });
    return tx;
};

// Merge the oldest spendable hot coins, as many as fit in one transaction (whole addresses), into one coin at a fresh
// address, less the fee. Null unless the wallet holds more than CONSOLIDATE_ABOVE of them (or they don't cover the
// fee). It links the merged addresses on the chain as one wallet's, which spending them later would do anyway.
const createConsolidation = (seed: string, unspentTxOuts: UnspentTxOut[], txPool: Transaction[], fee: number,
                             used: UsedCheck = paidIn(unspentTxOuts, txPool)): Transaction | null => {
    const {coins, indexOf} = spendableCoins(seed, 'hot', unspentTxOuts, txPool, used);
    if (coins.length <= CONSOLIDATE_ABOVE) {
        return null;
    }
    const {includedUnspentTxOuts, leftOverAmount: total} = pickCoins(0, coins, maxInputs('hot'), true);
    if (includedUnspentTxOuts.length < 2 || total <= fee) {
        return null;
    }
    return signedTransaction(seed, includedUnspentTxOuts, [new TxOut(freshAddress(seed, 'hot', used), total - fee)],
        indexOf, unspentTxOuts);
};

export {CONSOLIDATE_ABOVE, createConsolidation, createTransaction, deleteWallet, findUnspentTxOuts, freshAddress, getBalance, getSeedFromWallet, initWallet,
    walletAddresses};
