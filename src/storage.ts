// The chain on disk: DATA_DIR/blocks.bin, one record per block: its length (u32, big-endian), then the block's binary
// encoding (encoding.ts). Accepted blocks are appended; a replaced chain is written to a temporary file and renamed
// over the old one, so a crash never leaves half of two chains.
import {appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync} from 'fs';
import {join} from 'path';
import {decodeBlock, encodeBlock} from './encoding.js';
import {logger} from './log.js';

const log = logger('storage');

const dataDir: string = process.env.DATA_DIR || 'node/data';
const blocksFile: string = join(dataDir, 'blocks.bin');

const record = (block: unknown): Buffer => {
    const bytes = encodeBlock(block);
    const out = Buffer.alloc(4 + bytes.length);
    out.writeUInt32BE(bytes.length, 0);
    out.set(bytes, 4);
    return out;
};

// The stored blocks, or null if there is no file or it can't be read. Records are read up to the first one that is
// incomplete or doesn't decode, and the rest is dropped: a crash while appending leaves exactly that, a torn last
// record. (Damage further up drops more; the blocks read are validated like a peer's, and peers fill in the rest.)
const loadBlocks = (): unknown[] | null => {
    if (!existsSync(blocksFile)) {
        return null;
    }
    let file: Buffer;
    try {
        file = readFileSync(blocksFile);
    } catch (e) {
        log.error('Could not read the chain file', {file: blocksFile, error: e.message});
        return null;
    }
    const blocks: unknown[] = [];
    let at = 0;
    while (at < file.length) {
        try {
            if (at + 4 > file.length) {
                throw Error('incomplete length');
            }
            const end = at + 4 + file.readUInt32BE(at);
            if (end > file.length) {
                throw Error('incomplete record');
            }
            blocks.push(decodeBlock(file.subarray(at + 4, end)));
            at = end;
        } catch (e) {
            log.warn('Dropped an unreadable end of the chain file', {file: blocksFile, bytes: file.length - at, reason: e.message});
            break;
        }
    }
    return blocks;
};

// Both writes throw if the disk is full (or the file can't be written), and leave the file as it was: a failed append
// is cut back to its old length, since a torn record in the middle would hide every block appended after it; a failed
// rewrite leaves the old file in place. The caller changes nothing in memory unless the write succeeded.
const appendBlock = (block: unknown): void => {
    mkdirSync(dataDir, {recursive: true});
    const size = existsSync(blocksFile) ? statSync(blocksFile).size : 0;
    try {
        appendFileSync(blocksFile, record(block));
    } catch (e) {
        try {
            truncateSync(blocksFile, size);
        } catch {
            // nothing more to do: on start, the loader drops a torn last record anyway
        }
        throw e;
    }
};

const saveChain = (blocks: unknown[]): void => {
    mkdirSync(dataDir, {recursive: true});
    const tmp = blocksFile + '.tmp';
    try {
        writeFileSync(tmp, Buffer.concat(blocks.map(record)));
        renameSync(tmp, blocksFile);
    } catch (e) {
        rmSync(tmp, {force: true});
        throw e;
    }
};

// Keep a damaged file for inspection instead of deleting it.
const setAsideBlocks = (): string => {
    const aside = `${blocksFile}.invalid-${Date.now()}`;
    renameSync(blocksFile, aside);
    return aside;
};

// Peers we know how to dial: DATA_DIR/peers.json, a JSON array of ws:// URLs. Unreadable means "none".
const peersFile: string = join(dataDir, 'peers.json');

const loadPeers = (): string[] => {
    try {
        const peers = JSON.parse(readFileSync(peersFile, 'utf8'));
        return Array.isArray(peers) ? peers.filter((p) => typeof p === 'string') : [];
    } catch (e) {
        return [];
    }
};

// Only a convenience (a restarted node finds its peers without PEERS): a failed write is logged and otherwise ignored.
const savePeers = (peers: string[]): void => {
    try {
        mkdirSync(dataDir, {recursive: true});
        writeFileSync(peersFile, JSON.stringify(peers, null, 1) + '\n');
    } catch (e) {
        log.debug('Could not save the peer list', {file: peersFile, error: e.message});
    }
};

export {appendBlock, blocksFile, dataDir, loadBlocks, loadPeers, saveChain, savePeers, setAsideBlocks};
