// Shared helpers for integration tests: real nodes (dist/main.js) on localhost.
import { ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { addressFromSeed, newSeed } from '../../src/crypto.js';
import { getTransactionId, signTxIn, Transaction, TxIn, TxOut, UnspentTxOut } from '../../src/transaction.js';

export interface TestNode {
    name: string; http: number; p2p: number; seed: string; address: string; seedFile: string; dataDir: string;
    proc?: ChildProcess; log: string;
    env?: Record<string, string>; // extra environment, e.g. { MINE: '1' }
}

// The test owns each node's seed, so it can sign transactions as that node.
export const makeNode = (name: string, http: number, p2p: number, dir: string): TestNode => {
    const seed = newSeed(), seedFile = join(dir, `${name}.seed`);
    writeFileSync(seedFile, seed);
    return { name, http, p2p, seed, address: addressFromSeed(seed), seedFile, dataDir: join(dir, `${name}-data`), log: '' };
};

// One input (owned by `seed`), the given outputs, hybrid-signed.
export const txFrom = (seed: string, utxo: UnspentTxOut, outs: TxOut[]): Transaction => {
    const txIn = new TxIn();
    txIn.txOutId = utxo.txOutId;
    txIn.txOutIndex = utxo.txOutIndex;
    const tx = new Transaction();
    tx.txIns = [txIn];
    tx.txOuts = outs;
    tx.id = getTransactionId(tx);
    txIn.witness = signTxIn(tx, 0, seed, [utxo]);
    return tx;
};

export const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), 'utf8');

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const url = (n: TestNode, path: string) => `http://localhost:${n.http}${path}`;

export const get = async (n: TestNode, path: string) => (await fetch(url(n, path))).json();

export const getRaw = async (n: TestNode, path: string) => {
    const res = await fetch(url(n, path));
    return { status: res.status, body: await res.text() };
};

// A string body is sent as is (to test malformed JSON); anything else as JSON.
// node:http with a fresh connection per request: reusing pooled keep-alive sockets for ~1 MiB
// bodies raced the server's idle timeout and failed with ECONNRESET.
export const post = (n: TestNode, path: string, body: unknown = {}): Promise<{ status: number, body: any }> =>
    new Promise((resolve, reject) => {
        const payload = typeof body === 'string' ? body : JSON.stringify(body);
        const req = request({
            host: 'localhost', port: n.http, path, method: 'POST', agent: false,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                let parsed: any = text;
                try { parsed = text ? JSON.parse(text) : null; } catch { /* plain-text error message */ }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', (e) => reject(Error(`POST ${path} to ${n.name} failed: ${e}`)));
        req.end(payload);
    });

export const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 10000, pollMs = 150) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        try { if (await cond()) { return; } } catch { /* node not up yet */ }
        await sleep(pollMs);
    }
    throw Error('timeout waiting for ' + what);
};

export const alive = async (n: TestNode) => Array.isArray(await get(n, '/blocks'));

export const startNode = async (n: TestNode) => {
    n.proc = spawn(process.execPath, ['dist/main.js'], {
        env: { ...process.env, HTTP_PORT: String(n.http), P2P_PORT: String(n.p2p), SEED_FILE: n.seedFile, DATA_DIR: n.dataDir, ...n.env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    n.proc.stdout.on('data', (d) => { n.log += d; });
    n.proc.stderr.on('data', (d) => { n.log += d; });
    await waitFor(`${n.name} up`, () => alive(n));
};

// Stop a node and wait until its process has exited (its files are closed).
export const stopNode = async (n: TestNode) => {
    if (!n.proc || n.proc.exitCode !== null) { return; }
    const exited = new Promise((resolve) => n.proc!.once('exit', resolve));
    n.proc.kill();
    await exited;
};
