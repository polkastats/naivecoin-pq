import express from 'express';
import _ from 'lodash';
import {fileURLToPath} from 'node:url';
import {
    Block, generateNextBlock, generatenextBlockWithTransaction, generateRawNextBlock, getAccountBalance, getColdBalance,
    getBlockchain, getMyUnspentTransactionOutputs, getUnspentTxOuts, handleReceivedTransaction, loadStoredChain,
    MAX_BLOCK_BYTES, sendTransaction, startMining
} from './blockchain.js';
import {broadCastTransactionPool, connectToPeers, getSockets, initP2PServer} from './p2p.js';
import {isValidAddress, UnspentTxOut} from './transaction.js';
import {getTransactionPool} from './transactionPool.js';
import {getAddressFromWallet, getColdAddressFromWallet, initWallet} from './wallet.js';

const httpPort: number = parseInt(process.env.HTTP_PORT) || 3001;
// The API is unauthenticated and can spend this node's coins, so by default only this machine may call it.
// Set HTTP_HOST=0.0.0.0 to listen on every interface (only behind authentication or a proxy).
const httpHost: string = process.env.HTTP_HOST || '127.0.0.1';
const p2pPort: number = parseInt(process.env.P2P_PORT) || 6001;

const initHttpServer = (myHttpPort: number, myHttpHost: string) => {
    const app = express();
    app.use(express.json({limit: MAX_BLOCK_BYTES})); // /mineRawBlock carries a whole block

    // The browser wallet (wallet/) and what it imports: this node's own compiled crypto.ts and the noble libraries.
    // Same origin as the API, so the API needs no CORS, and no other website can use it through a visitor's browser.
    const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
    app.get('/wallet/crypto.js', (req, res) => res.sendFile(here('./crypto.js')));
    app.use('/wallet', express.static(here('../wallet')));
    app.use('/vendor/@noble', express.static(here('../node_modules/@noble')));

    app.get('/blocks', (req, res) => {
        res.send(getBlockchain());
    });

    app.get('/block/:hash', (req, res) => {
        const block = _.find(getBlockchain(), {'hash' : req.params.hash});
        if (block === undefined) {
            res.status(404).send('block not found');
            return;
        }
        res.send(block);
    });

    app.get('/transaction/:id', (req, res) => {
        const tx = _(getBlockchain())
            .map((blocks) => blocks.data)
            .flatten()
            .find({'id': req.params.id});
        if (tx === undefined) {
            res.status(404).send('transaction not found');
            return;
        }
        res.send(tx);
    });

    app.get('/address/:address', (req, res) => {
        if (!isValidAddress(req.params.address)) {
            res.status(400).send('invalid address');
            return;
        }
        const unspentTxOuts: UnspentTxOut[] =
            _.filter(getUnspentTxOuts(), (uTxO) => uTxO.address === req.params.address);
        res.send({'unspentTxOuts': unspentTxOuts});
    });

    app.get('/unspentTransactionOutputs', (req, res) => {
        res.send(getUnspentTxOuts());
    });

    app.get('/myUnspentTransactionOutputs', (req, res) => {
        res.send(getMyUnspentTransactionOutputs());
    });

    // Mining is asynchronous now. Express 4 doesn't catch rejected promises, and an unhandled rejection would stop
    // the process, so every outcome is answered here.
    const sendMined = (res, mining: Promise<Block | null>) => mining.then(
        (newBlock) => (newBlock === null
            ? res.status(400).send('could not generate block (the tip changed while mining, or the block was invalid)')
            : res.send(newBlock)),
        (e) => res.status(500).send('mining failed: ' + e.message));

    app.post('/mineRawBlock', (req, res) => {
        if (!Array.isArray(req.body?.data)) {
            res.status(400).send('data must be an array of transactions');
            return;
        }
        sendMined(res, generateRawNextBlock(req.body.data));
    });

    app.post('/mineBlock', (req, res) => {
        sendMined(res, generateNextBlock());
    });

    app.get('/balance', (req, res) => {
        res.send({'balance': getAccountBalance(), 'coldBalance': getColdBalance()});
    });

    app.get('/address', (req, res) => {
        res.send({'address': getAddressFromWallet(), 'coldAddress': getColdAddressFromWallet()});
    });

    app.post('/mineTransaction', async (req, res) => {
        const address = req.body.address;
        const amount = req.body.amount;
        try {
            const resp = await generatenextBlockWithTransaction(address, amount);
            res.send(resp);
        } catch (e) {
            console.log(e.message);
            res.status(400).send(e.message);
        }
    });

    app.post('/sendTransaction', (req, res) => {
        try {
            const address = req.body.address;
            const amount = req.body.amount;
            const from = req.body.from ?? 'hot'; // spend from the hot (hybrid) or the cold (SLH-DSA) address

            if (address === undefined || amount === undefined) {
                throw Error('invalid address or amount');
            }
            if (from !== 'hot' && from !== 'cold') {
                throw Error('from must be "hot" or "cold"');
            }
            const resp = sendTransaction(address, amount, from === 'cold');
            res.send(resp);
        } catch (e) {
            console.log(e.message);
            res.status(400).send(e.message);
        }
    });

    // A transaction built and signed elsewhere, such as in the browser wallet: validate, add to the pool, gossip.
    app.post('/transaction', (req, res) => {
        try {
            handleReceivedTransaction(req.body);
            broadCastTransactionPool();
            res.send({'id': req.body.id});
        } catch (e) {
            res.status(400).send(e.message);
        }
    });

    app.get('/transactionPool', (req, res) => {
        res.send(getTransactionPool());
    });

    app.get('/peers', (req, res) => {
        res.send(getSockets().map((s: any) => s._socket.remoteAddress + ':' + s._socket.remotePort));
    });
    app.post('/addPeer', (req, res) => {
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

    app.post('/stop', (req, res) => {
        res.send({'msg' : 'stopping server'});
        process.exit();
    });

    // Last, so it also catches errors thrown by the routes: the error's own status (400 malformed JSON, 413 body
    // too large) or 500, with a plain message instead of Express's HTML page and stack trace.
    app.use((err, req, res, next) => {
        const status: number = err.status || 500;
        console.log('HTTP %d: %s', status, err.message);
        res.status(status).send(status < 500 ? err.message : 'internal error');
    });

    app.listen(myHttpPort, myHttpHost, () => {
        console.log('Listening http on: ' + myHttpHost + ':' + myHttpPort);
    });
};

loadStoredChain();
initHttpServer(httpPort, httpHost);
initP2PServer(p2pPort);
initWallet();
if (process.env.MINE === '1') {
    startMining();
}
