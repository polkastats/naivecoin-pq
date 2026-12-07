// Testnet faucet: free coins for newcomers, paid from this node's hot wallet. Enabled by FAUCET_AMOUNT. Per
// FAUCET_INTERVAL seconds (default one hour): one payout per client and per address, and FAUCET_BUDGET payouts in all.
//
// A client is an address group (util.ts, ipGroup): an IPv4 address, or a whole IPv6 /64, which one subscriber usually
// has to itself; counted address by address, one home connection could ask 2^64 times. The per-address limit is only a
// first filter now that wallets take a fresh address for every payment. The budget is the real bound: however many
// IPv4 addresses someone controls, the faucet pays out at most FAUCET_BUDGET times FAUCET_AMOUNT per interval.
import {isValidAddress, Transaction} from './transaction.js';
import {logger, short} from './log.js';
import {ipGroup, normalizeIp} from './util.js';

const amount: number = parseInt(process.env.FAUCET_AMOUNT) || 0;
const intervalMs: number = (parseInt(process.env.FAUCET_INTERVAL) || 3600) * 1000;
const budget: number = parseInt(process.env.FAUCET_BUDGET) || 100;
const lastByAddress = new Map<string, number>();
const lastByClient = new Map<string, number>();
let payouts: number[] = []; // times of the payouts within the last interval

const faucetInfo = (): {amount: number, intervalSeconds: number} | null =>
    amount > 0 ? {amount, intervalSeconds: intervalMs / 1000} : null;

const waitText = (since: number, now: number): string => `try again in ${Math.ceil((since + intervalMs - now) / 60000)} min`;

// Pay `amount` to `address` for `client` with `send` (the node's sendTransaction). The answer as an HTTP status
// and body; limits are only recorded for payouts that went out.
const payFromFaucet = (address: unknown, client: string, send: (address: string, amount: number) => Transaction,
                       now: number = Date.now()): {status: number, body: unknown} => {
    if (amount <= 0) {
        return {status: 404, body: 'this node has no faucet'};
    }
    if (typeof address !== 'string' || !isValidAddress(address)) {
        return {status: 400, body: 'invalid address'};
    }
    for (const seen of [lastByAddress, lastByClient]) { // forget payouts older than the interval
        seen.forEach((t, key) => { if (now - t >= intervalMs) { seen.delete(key); } });
    }
    payouts = payouts.filter((t) => now - t < intervalMs);
    const group = ipGroup(normalizeIp(client));
    if (lastByAddress.has(address)) {
        return {status: 429, body: 'this address got faucet coins recently: ' + waitText(lastByAddress.get(address), now)};
    }
    if (lastByClient.has(group)) {
        return {status: 429, body: 'you got faucet coins recently: ' + waitText(lastByClient.get(group), now)};
    }
    if (payouts.length >= budget) {
        logger('faucet').debug('Faucet budget spent', {budget, client: group});
        return {status: 429, body: `the faucet has paid out its ${budget} payouts for now: ` + waitText(payouts[0], now)};
    }
    let tx: Transaction;
    try {
        tx = send(address, amount);
    } catch (e) {
        // Usually "not enough coins": every confirmed output is already spent by a payout waiting in the pool.
        logger('faucet').debug('Faucet payout failed', {to: short(address), reason: e.message});
        return {status: 503, body: 'the faucet has no free coins right now: try again after the next block'};
    }
    logger('faucet').info('Paid faucet coins', {to: short(address), amount, id: short(tx.id), client: group});
    lastByAddress.set(address, now);
    lastByClient.set(group, now);
    payouts.push(now);
    return {status: 200, body: {id: tx.id, amount}};
};

export {faucetInfo, payFromFaucet};
