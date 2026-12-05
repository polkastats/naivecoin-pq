// The chain on disk: DATA_DIR/blocks.jsonl, one block per line (JSON). Accepted blocks are appended; a replaced chain
// is written to a temporary file and renamed over the old one, so a crash never leaves half of two chains.
import {appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'fs';
import {join} from 'path';

const dataDir: string = process.env.DATA_DIR || 'node/data';
const blocksFile: string = join(dataDir, 'blocks.jsonl');

// The stored blocks, or null if there are none or the file can't be parsed. A torn last line (a crash while
// appending) is dropped; damage anywhere else makes the whole file unusable.
const loadBlocks = (): unknown[] | null => {
    if (!existsSync(blocksFile)) {
        return null;
    }
    try {
        const lines = readFileSync(blocksFile, 'utf8').split('\n').filter((line) => line.trim() !== '');
        const blocks: unknown[] = [];
        for (let i = 0; i < lines.length; i++) {
            try {
                blocks.push(JSON.parse(lines[i]));
            } catch (e) {
                if (i < lines.length - 1) {
                    throw e;
                }
                console.log('dropping incomplete last line of %s', blocksFile);
            }
        }
        return blocks;
    } catch (e) {
        console.log('could not read %s: %s', blocksFile, e.message);
        return null;
    }
};

const appendBlock = (block: unknown): void => {
    mkdirSync(dataDir, {recursive: true});
    appendFileSync(blocksFile, JSON.stringify(block) + '\n');
};

const saveChain = (blocks: unknown[]): void => {
    mkdirSync(dataDir, {recursive: true});
    const tmp = blocksFile + '.tmp';
    writeFileSync(tmp, blocks.map((b) => JSON.stringify(b)).join('\n') + '\n');
    renameSync(tmp, blocksFile);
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

const savePeers = (peers: string[]): void => {
    mkdirSync(dataDir, {recursive: true});
    writeFileSync(peersFile, JSON.stringify(peers, null, 1) + '\n');
};

export {appendBlock, blocksFile, dataDir, loadBlocks, loadPeers, saveChain, savePeers, setAsideBlocks};
