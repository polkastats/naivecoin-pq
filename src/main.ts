import express from 'express';
import _ from 'lodash';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    addressUsed, Block, consolidateCoins, generateNextBlock, generatenextBlockWithTransaction, generateRawNextBlock, getAccountBalance,
    getBlockchain, getColdBalance, getDifficulty, getMyUnspentTransactionOutputs, getUnspentTxOuts, handleReceivedTransaction,
    loadStoredChain, MAX_BLOCK_BYTES, receiveAddress, sendTransaction, startMining
} from './blockchain.js';
import {parseAddress} from './crypto.js';
import {decodeTransaction, encodeBlock, encodeTransaction} from './encoding.js';
import {faucetInfo, payFromFaucet} from './faucet.js';
import {logConfigProblem, logger, short} from './log.js';
import {broadcastTransactions, connectToPeers, getSockets, handshakenPeers, initP2PServer, isSyncing} from './p2p.js';
import {isValidAddress, MAX_TX_BYTES, Transaction, UnspentTxOut} from './transaction.js';
import {getTransactionPool, minRelayFee} from './transactionPool.js';
import {inlineScriptHash, ipGroup, isLoopback, normalizeIp, takeWithinBudget, tokenBucket} from './util.js';
import {initWallet} from './wallet.js';

const httpPort: number = parseInt(process.env.HTTP_PORT) || 3001;
// The admin API is unauthenticated and can spend this node's coins, so by default only this machine may call it.
// Set HTTP_HOST=0.0.0.0 to listen on every interface (only behind authentication or a proxy).
const httpHost: string = process.env.HTTP_HOST || '127.0.0.1';
// Listening on loopback isn't enough: a web page can rebind its own hostname to 127.0.0.1 (DNS rebinding) and then
// call the admin API from the user's browser. A rebound request still names the attacker's hostname in its Host header,
// so the admin API answers only the names given here (comma-separated; "*" for any, behind a proxy that authenticates).
const httpAllowedHosts: string[] = (process.env.HTTP_ALLOWED_HOSTS || 'localhost,127.0.0.1,::1')
    .split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== '');
// The optional public API: read-only routes, transaction submission and the browser wallet, nothing that spends,
// mines or reconfigures the node. Off unless PUBLIC_HTTP_PORT is set; listens on every interface by default.
const publicHttpPort: number = parseInt(process.env.PUBLIC_HTTP_PORT) || 0;
const publicHttpHost: string = process.env.PUBLIC_HTTP_HOST || '0.0.0.0';
// Behind a reverse proxy (to add HTTPS, say), every request reaches the public API from the proxy. Without this, all
// clients would share the proxy's address for the rate limit and the faucet, and a proxy on this machine would even
// make them all loopback, which is exempt from the rate limit. TRUST_PROXY names the proxies whose X-Forwarded-For
// header to believe, in Express's terms: "loopback", addresses or subnets (comma-separated), or a number of hops.
// Unset: nobody's, so a client can't pick its own address by sending the header.
const trustProxy: string | number | undefined = /^\d+$/.test(process.env.TRUST_PROXY ?? '')
    ? parseInt(process.env.TRUST_PROXY) : (process.env.TRUST_PROXY || undefined);
const p2pPort: number = parseInt(process.env.P2P_PORT) || 6001;
const log = logger('http');

// A transaction from JSON, as every node will see it: encoded and decoded again (encoding.ts). Throws if it has no
// binary encoding. Fields the encoding doesn't have are gone, and the id is recomputed, so the pool only ever holds
// what its byte count says (no padding riding along in memory).
const canonicalTransaction = (json: unknown): Transaction => decodeTransaction(encodeTransaction(json));

// Answers sized for strangers. A full block is up to 1 MiB of binary, about 2 MB of JSON (hex doubles every byte), so a
// page of 100 full blocks was some 200 MB, and the explorer's front page 40 MB: cheap amplification against a public
// node, and a slow explorer. Lists come as summaries, full pages stop at MAX_PAGE_BYTES, and the public pool comes
// without witnesses, which are 98% of a transaction's bytes.
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

// Each block's size in bytes of its binary encoding, remembered: a block in the chain never changes, and summaries
// would otherwise encode every block they list.
const blockSizes = new WeakMap<Block, number>();
const blockSize = (block: Block): number => {
    if (!blockSizes.has(block)) {
        blockSizes.set(block, encodeBlock(block).length);
    }
    return blockSizes.get(block);
};

// A block without its transactions: what a list of blocks needs.
const blockSummary = (b: Block) => ({index: b.index, hash: b.hash, previousHash: b.previousHash, timestamp: b.timestamp,
    difficulty: b.difficulty, nonce: b.nonce, txs: b.data.length, bytes: blockSize(b)});

// A transaction without its witnesses: who pays whom, and which outputs it spends.
const withoutWitnesses = (tx: Transaction) => ({id: tx.id,
    txIns: tx.txIns.map((txIn) => ({txOutId: txIn.txOutId, txOutIndex: txIn.txOutIndex})), txOuts: tx.txOuts});

// The wallet page holds keys while it is open, so it gets the strictest headers a page can have:
// - Content-Security-Policy: scripts only from this node (no inline script but the import map, allowed by its hash),
//   styles only from files, requests only to this node, never inside a frame (clickjacking), no <base> or plugins.
//   An injected script, if one ever got in, could neither run nor send anything anywhere else.
// - Referrer-Policy: other sites never learn the wallet's address. nosniff: files are run only as what they are.
// - Cross-Origin-Opener-Policy: a page that opened the wallet can't reach into its window.
// - Cache-Control: no-store, so an update to the wallet is never shadowed by a cached copy.
// The import map's hash is computed from the page itself, so editing it can't break the policy.
const walletHeaders = (indexHtml: string): express.RequestHandler => {
    const importMap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(readFileSync(indexHtml, 'utf8'))?.[1] ?? '';
    const csp = ["default-src 'none'", `script-src 'self' ${inlineScriptHash(importMap)}`,
        "style-src 'self'", "connect-src 'self'", "img-src 'self' data:", "form-action 'self'", "frame-ancestors 'none'",
        "base-uri 'none'"].join('; ');
    return (req, res, next) => {
        res.set({'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Opener-Policy': 'same-origin', 'Cache-Control': 'no-store'});
        next();
    };
};

// Routes safe for anyone: they read public chain data, or accept a transaction signed elsewhere.
const publicRoutes = (): express.Router => {
    const router = express.Router();

    // The browser wallet (wallet/) and what it imports: this node's own compiled crypto.ts and the noble libraries.
    // Same origin as the API, so the API needs no CORS, and no other website can use it through a visitor's browser.
    const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
    router.use('/wallet', walletHeaders(here('../wallet/index.html')));
    router.get('/wallet/crypto.js', (req, res) => res.sendFile(here('./crypto.js')));
    router.get('/wallet/encoding.js', (req, res) => res.sendFile(here('./encoding.js')));
    router.get('/wallet/keystore.js', (req, res) => res.sendFile(here('./keystore.js')));
    router.use('/wallet', express.static(here('../wallet')));
    router.use('/vendor/@noble', express.static(here('../node_modules/@noble')));
    router.use('/vendor/@scure', express.static(here('../node_modules/@scure')));
    // The explorer is part of the wallet page now. Old links still work: a browser keeps the #fragment across a
    // redirect, so /explorer/#tx/<id> opens that transaction there. A bare address opens the wallet too.
    router.use('/explorer', (req, res) => res.redirect('/wallet/'));
    router.get('/', (req, res) => res.redirect('/wallet/'));

    // A summary of this node's view of the chain.
    router.get('/info', (req, res) => {
        const chain = getBlockchain();
        res.send({'height': chain.length - 1, 'tip': chain[chain.length - 1].hash, 'genesis': chain[0].hash,
            'difficulty': getDifficulty(chain), 'poolSize': getTransactionPool().length, 'peers': getSockets().length,
            'syncing': isSyncing()});
    });

    // Blocks a page at a time: ?from=<index>&limit=<1..100> (default the latest 20), and &summary=1 for no transactions.
    // A page of full blocks stops at MAX_PAGE_BYTES (at least one block): ask again from the index after its last.
    // Without a query the admin API falls through to the whole chain (adminRoutes); the public API never sends it.
    router.get('/blocks', (req, res, next) => {
        if (req.query.from === undefined && req.query.limit === undefined && req.app.locals.name === 'admin') {
            next();
            return;
        }
        const chain = getBlockchain();
        const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
        const from = req.query.from === undefined ? Math.max(0, chain.length - limit) : Number(req.query.from);
        const summary = req.query.summary;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(from) || from < 0
                || (summary !== undefined && summary !== '1')) {
            res.status(400).send('use ?from=<block index>&limit=<1..100>, and &summary=1 for blocks without transactions');
            return;
        }
        const page = chain.slice(from, from + limit);
        res.send(summary === '1' ? page.map(blockSummary) : takeWithinBudget(page, MAX_PAGE_BYTES, blockSize));
    });

    router.get('/block/:hash', (req, res) => {
        const block = _.find(getBlockchain(), {'hash' : req.params.hash});
        if (block === undefined) {
            res.status(404).send('block not found');
            return;
        }
        res.send(block);
    });

    // A transaction, and where it stands: in a block (which, and how many blocks deep: its confirmations), or still
    // waiting in this node's pool (block null, 0 confirmations). Newest blocks first: a wallet asks about recent ones.
    router.get('/transaction/:id', (req, res) => {
        const chain = getBlockchain();
        for (let i = chain.length - 1; i >= 0; i--) {
            const tx = chain[i].data.find((t) => t.id === req.params.id);
            if (tx !== undefined) {
                const block = {'index': chain[i].index, 'hash': chain[i].hash, 'timestamp': chain[i].timestamp};
                res.send({...tx, block, 'confirmations': chain.length - i});
                return;
            }
        }
        const pending = getTransactionPool().find((t) => t.id === req.params.id);
        if (pending === undefined) {
            res.status(404).send('transaction not found');
            return;
        }
        res.send({...pending, 'block': null, 'confirmations': 0});
    });

    router.get('/address/:address', (req, res) => {
        req.params.address = parseAddress(req.params.address) ?? req.params.address; // checksummed (mixed case) too
        if (!isValidAddress(req.params.address)) {
            res.status(400).send('invalid address');
            return;
        }
        const unspentTxOuts: UnspentTxOut[] =
            _.filter(getUnspentTxOuts(), (uTxO) => uTxO.address === req.params.address);
        res.send({'unspentTxOuts': unspentTxOuts});
    });

    // Many addresses at once, for a wallet looking for its coins (the browser wallet): for each, whether the chain
    // (ever) or the pool has paid it, and its unspent outputs. A wallet uses each address once, so "used" is what
    // tells it which of its addresses is fresh.
    router.post('/addresses', (req, res) => {
        const addresses: unknown = req.body?.addresses;
        if (!Array.isArray(addresses) || addresses.length > 100
            || !addresses.every((a) => typeof a === 'string' && isValidAddress(a))) {
            res.status(400).send('addresses must be a list of at most 100 valid addresses');
            return;
        }
        const used = addressUsed(), wanted = new Set(addresses);
        const unspent = new Map(addresses.map((a) => [a, [] as UnspentTxOut[]]));
        getUnspentTxOuts().filter((u) => wanted.has(u.address)).forEach((u) => unspent.get(u.address).push(u));
        res.send({'addresses': addresses.map((a) => ({'address': a, 'used': used(a), 'unspentTxOuts': unspent.get(a)}))});
    });

    // The public API sends the pool without witnesses (the browser wallet needs only the outputs it spends): 4 MiB of
    // waiting transactions would be some 9 MB of JSON. /transaction/:id has a whole one.
    router.get('/transactionPool', (req, res) => {
        const pool = getTransactionPool();
        res.send(req.app.locals.name === 'public' ? pool.map(withoutWitnesses) : pool);
    });

    // The smallest fee this node accepts (MIN_RELAY_FEE), so wallets can pay at least that.
    router.get('/fees', (req, res) => {
        res.send({'minRelayFee': minRelayFee});
    });

    // A transaction built and signed elsewhere, such as in the browser wallet: validate, add to the pool, gossip.
    router.post('/transaction', (req, res) => {
        try {
            const tx = canonicalTransaction(req.body);
            handleReceivedTransaction(tx);
            logger('txpool').info('Received transaction from a client', {id: short(tx.id), client: req.ip});
            broadcastTransactions([tx]);
            res.send({'id': tx.id});
        } catch (e) {
            res.status(400).send(e.message);
        }
    });

    // Testnet faucet (FAUCET_AMOUNT): GET says whether there is one, POST pays it out (rate-limited).
    router.get('/faucet', (req, res) => {
        const info = faucetInfo();
        if (info === null) {
            res.status(404).send('this node has no faucet');
            return;
        }
        res.send(info);
    });

    router.post('/faucet', (req, res) => {
        const {status, body} = payFromFaucet(parseAddress(req.body?.address) ?? req.body?.address, req.ip, (address, amount) => sendTransaction(address, amount));
        res.status(status).send(body);
    });

    return router;
};

// Routes for the node's operator only: the whole chain and UTXO set, this node's wallet, mining, peers, stopping.
const adminRoutes = (): express.Router => {
    const router = express.Router();

    router.get('/blocks', (req, res) => {
        res.send(getBlockchain());
    });

    router.get('/unspentTransactionOutputs', (req, res) => {
        res.send(getUnspentTxOuts());
    });

    router.get('/myUnspentTransactionOutputs', (req, res) => {
        res.send(getMyUnspentTransactionOutputs());
    });

    // Mining is asynchronous. Express 4 doesn't catch rejected promises, and an unhandled rejection would stop the
    // process, so every outcome is answered here.
    const sendMined = (res, mining: Promise<Block | null>) => mining.then(
        (newBlock) => (newBlock === null
            ? res.status(400).send('could not generate block (the tip changed while mining, or the block was invalid)')
            : res.send(newBlock)),
        (e) => res.status(500).send('mining failed: ' + e.message));

    router.post('/mineRawBlock', (req, res) => {
        if (!Array.isArray(req.body?.data)) {
            res.status(400).send('data must be an array of transactions');
            return;
        }
        let data: Transaction[];
        try {
            data = req.body.data.map(canonicalTransaction);
        } catch (e) {
            res.status(400).send(e.message);
            return;
        }
        sendMined(res, generateRawNextBlock(data));
    });

    router.post('/mineBlock', (req, res) => {
        sendMined(res, generateNextBlock());
    });

    router.get('/balance', (req, res) => {
        res.send({'balance': getAccountBalance(), 'coldBalance': getColdBalance()});
    });

    // Where to be paid next: a fresh hot and cold address, never paid before. The same until a payment to it arrives
    // (in the pool or a block), then the next.
    router.get('/address', (req, res) => {
        res.send({'address': receiveAddress('hot'), 'coldAddress': receiveAddress('cold')});
    });

    router.post('/mineTransaction', async (req, res) => {
        const address = parseAddress(req.body.address) ?? req.body.address;
        const amount = req.body.amount;
        try {
            const resp = await generatenextBlockWithTransaction(address, amount);
            res.send(resp);
        } catch (e) {
            log.debug('Request refused', {path: req.path, reason: e.message});
            res.status(400).send(e.message);
        }
    });

    router.post('/sendTransaction', (req, res) => {
        try {
            const address = parseAddress(req.body.address) ?? req.body.address; // as a wallet shows it, checksummed
            const amount = req.body.amount;
            const from = req.body.from ?? 'hot'; // spend from the hot (hybrid) or the cold (SLH-DSA) address
            const fee = req.body.fee ?? minRelayFee;

            if (address === undefined || amount === undefined) {
                throw Error('invalid address or amount');
            }
            if (from !== 'hot' && from !== 'cold') {
                throw Error('from must be "hot" or "cold"');
            }
            const resp = sendTransaction(address, amount, from === 'cold', fee);
            res.send(resp);
        } catch (e) {
            log.debug('Request refused', {path: req.path, reason: e.message});
            res.status(400).send(e.message);
        }
    });

    router.get('/peers', (req, res) => {
        res.send(getSockets().map((s: any) => s._socket.remoteAddress + ':' + s._socket.remotePort));
    });

    router.post('/addPeer', (req, res) => {
        const peer = req.body?.peer;
        if (typeof peer !== 'string' || !/^wss?:\/\//.test(peer)) {
            res.status(400).send('peer must be a ws:// or wss:// URL');
            return;
        }
        try {
            connectToPeers(peer);
        } catch (e) {
            res.status(400).send('invalid peer URL: ' + e.message);
            return;
        }
        res.send();
    });

    router.post('/stop', (req, res) => {
        res.send({'msg' : 'stopping server'});
        process.exit();
    });

    return router;
};

const isStaticPath = (path: string): boolean => /^\/(wallet|explorer|vendor)(\/|$)/.test(path);

// The host name a request asked for, without its port or IPv6 brackets: "[::1]:3001" -> "::1".
const requestedHost = (header: string | undefined): string =>
    (header ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');

// One HTTP server: an optional Host check, an optional per-client rate limit, a JSON body limit, its routers, then
// plain-text 404s and errors.
const startHttpServer = (name: string, port: number, host: string, bodyLimit: number, routers: express.Router[],
                         rateLimit?: {capacity: number, perSecond: number}, allowedHosts?: string[],
                         proxies?: string | number) => {
    const app = express();
    app.locals.name = name;
    if (proxies !== undefined) {
        app.set('trust proxy', proxies); // req.ip is then the client's address, as the trusted proxies report it
    }
    if (allowedHosts && !allowedHosts.includes('*')) {
        app.use((req, res, next) => {
            const asked = requestedHost(req.headers.host);
            if (allowedHosts.includes(asked)) {
                next();
                return;
            }
            log.debug('Refused a request for another host name', {api: name, host: asked.slice(0, 100), path: req.path});
            res.status(403).send('forbidden: this API answers only for ' + allowedHosts.join(', ') + ' (HTTP_ALLOWED_HOSTS)');
        });
    }
    if (rateLimit) {
        // API requests cost something (POST /transaction costs signature checks). The wallet's and explorer's files
        // don't: one wallet page alone is over 20 module files, which used to exhaust the limit after two reloads.
        // Loopback clients are exempt.
        const buckets = new Map<string, () => boolean>();
        app.use((req, res, next) => {
            const ip = normalizeIp(req.ip ?? ''), group = ipGroup(ip); // a whole IPv6 /64 is one client
            if (isLoopback(ip) || isStaticPath(req.path)) {
                next();
                return;
            }
            if (!buckets.has(group)) {
                if (buckets.size >= 10000) {
                    buckets.clear(); // crude, but memory stays bounded
                }
                buckets.set(group, tokenBucket(rateLimit.capacity, rateLimit.perSecond));
            }
            if (buckets.get(group)()) {
                next();
            } else {
                res.status(429).send('too many requests: slow down');
            }
        });
    }
    app.use(express.json({limit: bodyLimit}));
    routers.forEach((router) => app.use(router));
    app.use((req, res) => {
        res.status(404).send('not found');
    });
    // Last, so it also catches errors thrown by the routes: the error's own status (400 malformed JSON, 413 body
    // too large) or 500, with a plain message instead of Express's HTML page and stack trace.
    app.use((err, req, res, next) => {
        const status: number = err.status || 500;
        (status < 500 ? log.debug : log.error)('Request failed', {status, method: req.method, path: req.path, error: err.message});
        res.status(status).send(status < 500 ? err.message : 'internal error');
    });
    app.listen(port, host, () => {
        log.info(`HTTP ${name} API listening`, {address: `${host}:${port}`, ...(proxies !== undefined ? {trustProxy: proxies} : {})});
    });
};

logConfigProblem();
logger('node').info('Starting Naivecoin-PQ node', {nodejs: process.version});
loadStoredChain();
const publicRouter = publicRoutes();
// /mineRawBlock carries a whole block; a public request carries at most one transaction. Limits count binary bytes,
// and JSON spells each byte as two hex characters plus field names: allow three times as much.
startHttpServer('admin', httpPort, httpHost, 3 * MAX_BLOCK_BYTES, [publicRouter, adminRoutes()], undefined, httpAllowedHosts);
if (publicHttpPort) {
    startHttpServer('public', publicHttpPort, publicHttpHost, 3 * MAX_TX_BYTES, [publicRouter], {capacity: 60, perSecond: 2},
        undefined, trustProxy);
}
initP2PServer(p2pPort);
initWallet();
// Finding the wallet's addresses derives their keys (0.3 s per cold address): now, rather than in the first request.
logger('wallet').info('Wallet ready', {receive: receiveAddress('hot'), cold: receiveAddress('cold'),
    balance: getAccountBalance(), coldBalance: getColdBalance()});
if (process.env.MINE === '1') {
    startMining();
}
// AUTO_CONSOLIDATE=1: merge the node's hot coins once it holds more than 8 (wallet.ts), checked every block interval.
// A miner gains a coin with every block, and one payment can spend at most 12.
if (process.env.AUTO_CONSOLIDATE === '1') {
    setInterval(() => {
        try {
            consolidateCoins();
        } catch (e) {
            logger('wallet').warn('Could not combine coins', {error: e.message});
        }
    }, 10 * 1000).unref();
}

// A status line every minute, like Substrate's: enough to see that a quiet node is alive and in step.
const STATUS_INTERVAL_MS = 60 * 1000;
setInterval(() => {
    const chain = getBlockchain();
    logger('node').info(isSyncing() ? 'Syncing' : 'Status', {number: chain.length - 1, hash: short(chain[chain.length - 1].hash),
        peers: handshakenPeers(), pool: getTransactionPool().length, difficulty: getDifficulty(chain)});
}, STATUS_INTERVAL_MS).unref();
