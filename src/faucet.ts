// Testnet faucet: free coins for newcomers, paid from this node's hot wallet. Enabled by FAUCET_AMOUNT. Each address,
// and each client (IP address), gets at most one payout per FAUCET_INTERVAL seconds (default one hour).
import {isValidAddress, Transaction} from './transaction.js';
import {logger, short} from './log.js';

const amount: number = parseInt(process.env.FAUCET_AMOUNT) || 0;
const intervalMs: number = (parseInt(process.env.FAUCET_INTERVAL) || 3600) * 1000;
const lastByAddress = new Map<string, number>();
const lastByClient = new Map<string, number>();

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
    if (lastByAddress.has(address)) {
        return {status: 429, body: 'this address got faucet coins recently: ' + waitText(lastByAddress.get(address), now)};
    }
    if (lastByClient.has(client)) {
        return {status: 429, body: 'you got faucet coins recently: ' + waitText(lastByClient.get(client), now)};
    }
    let tx: Transaction;
    try {
        tx = send(address, amount);
    } catch (e) {
        // Usually "not enough coins": every confirmed output is already spent by a payout waiting in the pool.
        logger('faucet').debug('Faucet payout failed', {to: short(address), reason: e.message});
        return {status: 503, body: 'the faucet has no free coins right now: try again after the next block'};
    }
    logger('faucet').info('Paid faucet coins', {to: short(address), amount, id: short(tx.id), client});
    lastByAddress.set(address, now);
    lastByClient.set(client, now);
    return {status: 200, body: {id: tx.id, amount}};
};

export {faucetInfo, payFromFaucet};
