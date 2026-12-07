// The faucet's limits: one payout per client (an IPv4 address, or a whole IPv6 /64) and per address, and a budget of
// payouts for everyone, per interval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressFromSeed, newSeed } from '../src/crypto.js';
import { Transaction } from '../src/transaction.js';

process.env.FAUCET_AMOUNT = '10';
process.env.FAUCET_INTERVAL = '60';
process.env.FAUCET_BUDGET = '3';
const { payFromFaucet } = await import('../src/faucet.js'); // after the settings: it reads them on load

const sent: string[] = [];
const send = (address: string): Transaction => { sent.push(address); return { id: 'ab'.repeat(32) } as Transaction; };
const pay = (client: string, now: number) => payFromFaucet(addressFromSeed(newSeed()), client, send, now).status;

test('a whole IPv6 /64 is one client; another /64 is another', () => {
    const t = 1_000_000;
    assert.equal(pay('2001:db8:0:1::1', t), 200);
    assert.equal(pay('2001:db8:0:1:ffff::2', t), 429, 'another address in the same /64, with a fresh address');
    assert.equal(pay('::ffff:203.0.113.7', t), 200, 'an IPv4 client on an IPv6 socket');
    assert.equal(pay('203.0.113.7', t), 429, 'the same IPv4 client');
});

test('the budget bounds the payouts of all clients together, per interval', () => {
    const t = 1_000_000;
    assert.equal(pay('2001:db8:0:2::1', t), 200); // the third payout
    const over = payFromFaucet(addressFromSeed(newSeed()), '198.51.100.1', send, t + 1000);
    assert.equal(over.status, 429);
    assert.match(String(over.body), /paid out its 3 payouts/);
    assert.equal(sent.length, 3);
    assert.equal(pay('198.51.100.1', t + 60_000), 200, 'a new interval, a new budget');
});
