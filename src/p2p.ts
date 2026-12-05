import WebSocket, {WebSocketServer} from 'ws';
import {
    addBlockToChain, Block, getBlockchain, getLatestBlock, handleReceivedTransaction, hasRequiredDifficulty,
    isValidBlockStructure, isValidNewBlock, replaceChain
} from './blockchain.js';
import {Transaction} from './transaction.js';
import {getTransactionPool} from './transactionPool.js';

const sockets: WebSocket[] = [];

// Largest WebSocket message we accept (ws closes the connection with code 1009 above this).
const MAX_P2P_MESSAGE_BYTES: number = 16 * 1024 * 1024;

// Byte budget for the payload of one RESPONSE_BLOCKS or RESPONSE_TRANSACTION_POOL message. Well under
// MAX_P2P_MESSAGE_BYTES (leaves room for JSON escaping) and above MAX_BLOCK_BYTES, so a batch always
// carries at least one whole block. The chain itself can grow without limit: it syncs in batches.
const MAX_BATCH_BYTES: number = 4 * 1024 * 1024;

enum MessageType {
    QUERY_LATEST = 0,               // -> RESPONSE_BLOCKCHAIN
    // 1 was QUERY_ALL (whole chain in one message): removed, use QUERY_BLOCKS
    RESPONSE_BLOCKCHAIN = 2,        // data: [latestBlock] (an announcement)
    QUERY_TRANSACTION_POOL = 3,     // -> RESPONSE_TRANSACTION_POOL
    RESPONSE_TRANSACTION_POOL = 4,  // data: Transaction[] (up to MAX_BATCH_BYTES)
    QUERY_BLOCKS = 5,               // data: {"from": blockIndex} -> RESPONSE_BLOCKS
    RESPONSE_BLOCKS = 6,            // data: Block[] starting at "from" (up to MAX_BATCH_BYTES, >= 1 block)
}

class Message {
    public type: MessageType;
    public data: any;
}

// A download of a peer's chain in progress: blocks [0 .. n) received so far, each one already checked
// against the previous (links, hash, PoW, difficulty); full tx validation runs in replaceChain at the end.
interface ChainSync {
    target: number;   // the peer's announced latest index
    blocks: Block[];
}
const syncs = new Map<WebSocket, ChainSync>();

const initP2PServer = (p2pPort: number) => {
    const server = new WebSocketServer({port: p2pPort, maxPayload: MAX_P2P_MESSAGE_BYTES});
    server.on('connection', (ws: WebSocket) => {
        initConnection(ws);
    });
    console.log('listening websocket p2p port on: ' + p2pPort);
};

const getSockets = () => sockets;

const initConnection = (ws: WebSocket) => {
    sockets.push(ws);
    initMessageHandler(ws);
    initErrorHandler(ws);
    write(ws, queryChainLengthMsg());

    // query transactions pool only some time after chain query
    setTimeout(() => {
        broadcast(queryTransactionPoolMsg());
    }, 500);
};

const JSONToObject = <T>(data: string): T => {
    try {
        return JSON.parse(data);
    } catch (e) {
        console.log(e);
        return null;
    }
};

// Untrusted input: only {type: <known MessageType>, data: string | null} is accepted.
const isValidMessage = (m: any): m is Message =>
    m != null && typeof m === 'object'
    && Number.isInteger(m.type) && MessageType[m.type] !== undefined
    && (m.data === null || typeof m.data === 'string');

const initMessageHandler = (ws: WebSocket) => {
    ws.on('message', (raw: WebSocket.RawData) => {
        const data: string = raw.toString();

        try {
            const message: Message = JSONToObject<Message>(data);
            if (!isValidMessage(message)) {
                console.log('invalid message received: %s', data.slice(0, 200));
                return;
            }
            console.log('Received message type %d (%d bytes)', message.type, data.length);
            switch (message.type) {
                case MessageType.QUERY_LATEST:
                    write(ws, responseLatestMsg());
                    break;
                case MessageType.RESPONSE_BLOCKCHAIN: {
                    const receivedBlocks: Block[] = JSONToObject<Block[]>(message.data);
                    if (!Array.isArray(receivedBlocks)) {
                        console.log('invalid blocks received: %s', String(message.data).slice(0, 200));
                        break;
                    }
                    handleBlockchainResponse(ws, receivedBlocks);
                    break;
                }
                case MessageType.QUERY_BLOCKS: {
                    const query = JSONToObject<{from: number}>(message.data);
                    if (query == null || !Number.isSafeInteger(query.from) || query.from < 0) {
                        console.log('invalid QUERY_BLOCKS: %s', String(message.data).slice(0, 200));
                        break;
                    }
                    write(ws, responseBlocksMsg(query.from));
                    break;
                }
                case MessageType.RESPONSE_BLOCKS: {
                    const receivedBlocks: Block[] = JSONToObject<Block[]>(message.data);
                    if (!Array.isArray(receivedBlocks)) {
                        console.log('invalid RESPONSE_BLOCKS: %s', String(message.data).slice(0, 200));
                        break;
                    }
                    handleBlocksResponse(ws, receivedBlocks);
                    break;
                }
                case MessageType.QUERY_TRANSACTION_POOL:
                    write(ws, responseTransactionPoolMsg());
                    break;
                case MessageType.RESPONSE_TRANSACTION_POOL: {
                    const receivedTransactions: Transaction[] = JSONToObject<Transaction[]>(message.data);
                    if (!Array.isArray(receivedTransactions)) {
                        console.log('invalid transaction received: %s', String(message.data).slice(0, 200));
                        break;
                    }
                    receivedTransactions.forEach((transaction: Transaction) => {
                        try {
                            handleReceivedTransaction(transaction);
                            // if no error is thrown, transaction was indeed added to the pool
                            // let's broadcast transaction pool
                            broadCastTransactionPool();
                        } catch (e) {
                            console.log(e.message);
                        }
                    });
                    break;
                }
            }
        } catch (e) {
            console.log(e);
        }
    });
};

const write = (ws: WebSocket, message: Message): void => ws.send(JSON.stringify(message));
const broadcast = (message: Message): void => sockets.forEach((socket) => write(socket, message));

// The longest prefix of items whose JSON fits in maxBytes; always at least one item (each item is
// already bounded: a block by MAX_BLOCK_BYTES, a tx by MAX_TX_BYTES).
const takeWithinBudget = <T>(items: T[], maxBytes: number): T[] => {
    let used = 2; // "[]"
    let n = 0;
    while (n < items.length) {
        const size = Buffer.byteLength(JSON.stringify(items[n]), 'utf8') + 1; // + ","
        if (n > 0 && used + size > maxBytes) {
            break;
        }
        used += size;
        n++;
    }
    return items.slice(0, n);
};

const queryChainLengthMsg = (): Message => ({'type': MessageType.QUERY_LATEST, 'data': null});

const responseLatestMsg = (): Message => ({
    'type': MessageType.RESPONSE_BLOCKCHAIN,
    'data': JSON.stringify([getLatestBlock()])
});

const queryBlocksMsg = (from: number): Message => ({
    'type': MessageType.QUERY_BLOCKS,
    'data': JSON.stringify({from})
});

const responseBlocksMsg = (from: number): Message => ({
    'type': MessageType.RESPONSE_BLOCKS,
    'data': JSON.stringify(takeWithinBudget(getBlockchain().slice(from), MAX_BATCH_BYTES))
});

const queryTransactionPoolMsg = (): Message => ({
    'type': MessageType.QUERY_TRANSACTION_POOL,
    'data': null
});

const responseTransactionPoolMsg = (): Message => ({
    'type': MessageType.RESPONSE_TRANSACTION_POOL,
    'data': JSON.stringify(takeWithinBudget(getTransactionPool(), MAX_BATCH_BYTES))
});

const initErrorHandler = (ws: WebSocket) => {
    const closeConnection = (myWs: WebSocket) => {
        console.log('connection failed to peer: ' + myWs.url);
        syncs.delete(myWs);
        const i = sockets.indexOf(myWs);
        if (i >= 0) { // 'error' and 'close' can both fire: never splice(-1) another peer away
            sockets.splice(i, 1);
        }
    };
    ws.on('close', () => closeConnection(ws));
    ws.on('error', () => closeConnection(ws));
};

// A peer announced its latest block.
const handleBlockchainResponse = (ws: WebSocket, receivedBlocks: Block[]) => {
    if (receivedBlocks.length !== 1) {
        console.log('announcements carry exactly one block, got %d', receivedBlocks.length);
        return;
    }
    const latestBlockReceived: Block = receivedBlocks[0];
    if (!isValidBlockStructure(latestBlockReceived)) {
        console.log('block structuture not valid');
        return;
    }
    const latestBlockHeld: Block = getLatestBlock();
    if (latestBlockReceived.index > latestBlockHeld.index) {
        console.log('blockchain possibly behind. We got: '
            + latestBlockHeld.index + ' Peer got: ' + latestBlockReceived.index);
        if (latestBlockHeld.hash === latestBlockReceived.previousHash) {
            if (addBlockToChain(latestBlockReceived)) {
                broadcast(responseLatestMsg());
            }
        } else {
            requestChain(ws, latestBlockReceived.index);
        }
    } else {
        console.log('received blockchain is not longer than received blockchain. Do nothing');
    }
};

// Start (or resume) downloading the peer's chain from the first block we don't have from it yet.
// Resuming re-asks for the same batch, so a lost or stalled response heals on the next announcement.
const requestChain = (ws: WebSocket, peerLatestIndex: number) => {
    let sync = syncs.get(ws);
    if (sync === undefined) {
        sync = {target: peerLatestIndex, blocks: []};
        syncs.set(ws, sync);
        console.log('syncing chain from peer up to block %d', peerLatestIndex);
    } else {
        sync.target = Math.max(sync.target, peerLatestIndex);
    }
    write(ws, queryBlocksMsg(sync.blocks.length));
};

// Cheap per-block checks while downloading, so a peer can't feed us endless junk: the block must
// extend the downloaded prefix and carry real proof of work at the difficulty that prefix requires.
const extendsSync = (sync: ChainSync, block: Block): boolean => {
    if (!isValidBlockStructure(block) || block.index !== sync.blocks.length) {
        return false;
    }
    if (block.index === 0) {
        return block.hash === getBlockchain()[0].hash; // same genesis (fully compared in replaceChain)
    }
    return isValidNewBlock(block, sync.blocks[sync.blocks.length - 1]) && hasRequiredDifficulty(block, sync.blocks);
};

const handleBlocksResponse = (ws: WebSocket, receivedBlocks: Block[]) => {
    const sync = syncs.get(ws);
    if (sync === undefined) {
        console.log('unsolicited RESPONSE_BLOCKS ignored');
        return;
    }
    if (receivedBlocks.length === 0) {
        console.log('peer has no blocks from %d: sync aborted', sync.blocks.length);
        syncs.delete(ws);
        return;
    }
    if (receivedBlocks[0] == null || receivedBlocks[0].index !== sync.blocks.length) {
        console.log('stale or out-of-order RESPONSE_BLOCKS ignored');
        return;
    }
    for (const block of receivedBlocks) {
        if (!extendsSync(sync, block)) {
            console.log('invalid block %s during sync: sync aborted', String(block && block.index));
            syncs.delete(ws);
            return;
        }
        sync.blocks.push(block);
    }
    const downloadedTo = sync.blocks.length - 1;
    console.log('synced blocks up to %d of %d', downloadedTo, sync.target);
    if (downloadedTo < sync.target) {
        write(ws, queryBlocksMsg(sync.blocks.length));
    } else {
        syncs.delete(ws);
        replaceChain(sync.blocks); // full validation (txs, UTXOs) + heaviest-chain rule
    }
};

const broadcastLatest = (): void => {
    broadcast(responseLatestMsg());
};

const connectToPeers = (newPeer: string): void => {
    const ws: WebSocket = new WebSocket(newPeer, {maxPayload: MAX_P2P_MESSAGE_BYTES});
    ws.on('open', () => {
        initConnection(ws);
    });
    ws.on('error', () => {
        console.log('connection failed');
    });
};

const broadCastTransactionPool = () => {
    broadcast(responseTransactionPoolMsg());
};

export {connectToPeers, broadcastLatest, broadCastTransactionPool, initP2PServer, getSockets};
