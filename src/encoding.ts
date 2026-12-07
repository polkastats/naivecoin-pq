// The binary encoding of transactions and blocks (protocol v2). It is the form consensus sees: block hashes commit to
// it, the size limits and fee rates count its bytes, peers send it and the node stores it. JSON with hex strings stays
// the form of the HTTP API and of the objects in memory.
//
// Canonical: every field has a fixed width (big-endian integers; hashes, keys and signatures of fixed size, the
// witness type saying which ones follow), and decoding accepts nothing else and no trailing bytes. Each transaction and
// block has exactly one encoding, so no two nodes can disagree about a hash or a size.
//
// Derived values are not encoded: a transaction's id and a block's hash are recomputed when decoding.
//
//   transaction = u32 nIn | nIn x input | u32 nOut | nOut x output
//   input       = txOutId 32 | txOutIndex u32 | witness type u8 | witness
//   witness     = 0: nothing (coinbase) | 1: ecPub 33, pqPub 1952, ecSig 64, pqSig 3309 | 2: slhPub 32, slhSig 7856
//   output      = address 33 | amount u64
//   block       = index u32 | previousHash 32 | timestamp u64 | difficulty u32 | nonce u64 | u32 nTx | nTx x transaction
//   announcement = work | u32 nBlocks | nBlocks x block    (protocol v4: a peer's latest block and its chain's work)
//   header      = index u32 | previousHash 32 | timestamp u64 | dataHash 32 | difficulty u32 | nonce u64
//                 (88 bytes: exactly what the block hash covers; protocol v5, for headers-first sync)
//   work        = u8 n | n bytes, big-endian, no leading zero byte (0 is n = 0)
//
// Runs in the browser too (the wallet measures its transactions with it): noble and crypto.ts only.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { COLD_SIZES, ColdWitness, getTransactionId, HybridWitness, SIZES } from './crypto.js';

export type Witness = HybridWitness | ColdWitness | null;
export interface EncodedTx {
  id: string;
  txIns: { txOutId: string; txOutIndex: number; witness: Witness }[];
  txOuts: { address: string; amount: number }[];
}
export interface EncodedBlock {
  index: number; hash: string; previousHash: string; timestamp: number; data: EncodedTx[]; difficulty: number;
  nonce: number;
}
export interface EncodedHeader {
  index: number; hash: string; previousHash: string; timestamp: number; dataHash: string; difficulty: number;
  nonce: number;
}

// Each block's data hash, remembered: a header needs it, and computing it encodes every transaction of the block.
// (Blocks are never changed once made.)
const dataHashes = new WeakMap<object, string>();
const dataHashOf = (block: { data: unknown }): string => {
  let hash = dataHashes.get(block);
  if (hash === undefined) {
    hash = transactionsHash(block.data);
    dataHashes.set(block, hash);
  }
  return hash;
};

// The witness type byte: which keys and signatures follow, and therefore how many bytes.
const WITNESS_NONE = 0;
const WITNESS_HYBRID = 1;
const WITNESS_COLD = 2;
const HYBRID_FIELDS = ['ecPub', 'pqPub', 'ecSig', 'pqSig'] as const;
const COLD_FIELDS = ['slhPub', 'slhSig'] as const;

const fail = (why: string): never => {
  throw Error(why);
};

// ---- writing -------------------------------------------------------------------------------------------------------
// Encoders take untrusted values (JSON from the HTTP API) and check every field: anything they can't encode exactly
// throws, with the field's path in the message.

type Out = Uint8Array[];

const putInt = (out: Out, value: unknown, bytes: 1 | 4 | 8, what: string): void => {
  const max = bytes === 8 ? Number.MAX_SAFE_INTEGER : 2 ** (8 * bytes) - 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    fail(`${what}: expected an integer from 0 to ${max}`);
  }
  const b = new Uint8Array(bytes), view = new DataView(b.buffer);
  if (bytes === 1) view.setUint8(0, value as number);
  else if (bytes === 4) view.setUint32(0, value as number);
  else view.setBigUint64(0, BigInt(value as number));
  out.push(b);
};

// Lowercase only: one value, one spelling. (A lookup table checks and converts in one pass: sizes are measured often,
// and a regular expression plus a generic converter made encoding nine times slower than JSON.stringify.)
const HEX_VALUE = new Int8Array(128).fill(-1);
[...'0123456789abcdef'].forEach((c, i) => { HEX_VALUE[c.charCodeAt(0)] = i; });

const putHex = (out: Out, value: unknown, bytes: number, what: string): void => {
  const bad = () => fail(`${what}: expected ${bytes} bytes as ${2 * bytes} lowercase hex characters`);
  if (typeof value !== 'string' || value.length !== 2 * bytes) bad();
  const s = value as string, b = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) {
    const c1 = s.charCodeAt(2 * i), c2 = s.charCodeAt(2 * i + 1);
    const hi = c1 < 128 ? HEX_VALUE[c1] : -1, lo = c2 < 128 ? HEX_VALUE[c2] : -1;
    if (hi < 0 || lo < 0) bad();
    b[i] = hi * 16 + lo;
  }
  out.push(b);
};

const putObject = (value: unknown, what: string): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : fail(`${what}: expected an object`);

const putList = (out: Out, items: unknown, put: (out: Out, item: unknown, what: string) => void, what: string): void => {
  if (!Array.isArray(items)) fail(`${what}: expected a list`);
  putInt(out, (items as unknown[]).length, 4, `${what}.length`);
  (items as unknown[]).forEach((item, i) => put(out, item, `${what}[${i}]`));
};

const putWitness = (out: Out, value: unknown, what: string): void => {
  if (value === null) {
    putInt(out, WITNESS_NONE, 1, what);
    return;
  }
  const w = putObject(value, what);
  const [type, fields, sizes]: [number, readonly string[], Record<string, number>] =
    'ecPub' in w ? [WITNESS_HYBRID, HYBRID_FIELDS, SIZES]
    : 'slhPub' in w ? [WITNESS_COLD, COLD_FIELDS, COLD_SIZES]
    : fail(`${what}: expected null, a hybrid witness {ecPub, pqPub, ecSig, pqSig} or a cold one {slhPub, slhSig}`);
  putInt(out, type, 1, what);
  fields.forEach((field) => putHex(out, w[field], sizes[field], `${what}.${field}`));
};

const putTransaction = (out: Out, value: unknown, what: string): void => {
  const tx = putObject(value, what);
  putList(out, tx.txIns, (o, item, w) => {
    const txIn = putObject(item, w);
    putHex(o, txIn.txOutId, 32, `${w}.txOutId`);
    putInt(o, txIn.txOutIndex, 4, `${w}.txOutIndex`);
    putWitness(o, txIn.witness, `${w}.witness`);
  }, `${what}.txIns`);
  putList(out, tx.txOuts, (o, item, w) => {
    const txOut = putObject(item, w);
    putHex(o, txOut.address, 33, `${w}.address`);
    putInt(o, txOut.amount, 8, `${w}.amount`);
  }, `${what}.txOuts`);
};

const putBlock = (out: Out, value: unknown, what: string): void => {
  const block = putObject(value, what);
  putInt(out, block.index, 4, `${what}.index`);
  putHex(out, block.previousHash, 32, `${what}.previousHash`);
  putInt(out, block.timestamp, 8, `${what}.timestamp`);
  putInt(out, block.difficulty, 4, `${what}.difficulty`);
  putInt(out, block.nonce, 8, `${what}.nonce`);
  putList(out, block.data, putTransaction, `${what}.data`);
};

const putHeader = (out: Out, value: unknown, what: string): void => {
  const block = value as Record<string, unknown>;
  if (block == null || typeof block !== 'object') fail(`${what}: expected a block`);
  putInt(out, block.index, 4, `${what}.index`);
  putHex(out, block.previousHash, 32, `${what}.previousHash`);
  putInt(out, block.timestamp, 8, `${what}.timestamp`);
  putHex(out, dataHashOf(block as { data: unknown }), 32, `${what}.dataHash`);
  putInt(out, block.difficulty, 4, `${what}.difficulty`);
  putInt(out, block.nonce, 8, `${what}.nonce`);
};

// A chain's total work: a non-negative integer of up to 64 bytes, in as few bytes as it takes.
const MAX_WORK_BYTES = 64;
const putWork = (out: Out, work: unknown, what: string): void => {
  if (typeof work !== 'bigint' || work < 0n) fail(`${what}: expected a non-negative bigint`);
  const hex = work === 0n ? '' : (work as bigint).toString(16);
  const bytes = hexToBytes(hex.length % 2 ? '0' + hex : hex);
  if (bytes.length > MAX_WORK_BYTES) fail(`${what}: over ${MAX_WORK_BYTES} bytes`);
  putInt(out, bytes.length, 1, `${what} length`);
  out.push(bytes);
};

// One allocation for the whole result (a block is thousands of small pieces).
const join = (out: Out): Uint8Array => {
  const bytes = new Uint8Array(out.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of out) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

const encoder = (put: (out: Out, value: unknown, what: string) => void, what: string) =>
  (value: unknown): Uint8Array => {
    const out: Out = [];
    put(out, value, what);
    return join(out);
  };

// ---- reading -------------------------------------------------------------------------------------------------------
// Decoders take untrusted bytes (from peers, from disk) and throw on anything that isn't exactly one encoding.

interface Reader { bytes: Uint8Array; at: number }

const take = (r: Reader, n: number): Uint8Array => {
  if (r.at + n > r.bytes.length) fail('unexpected end of data');
  r.at += n;
  return r.bytes.subarray(r.at - n, r.at);
};

const getInt = (r: Reader, bytes: 1 | 4 | 8, what: string): number => {
  const b = take(r, bytes), view = new DataView(b.buffer, b.byteOffset, bytes);
  if (bytes === 1) return view.getUint8(0);
  if (bytes === 4) return view.getUint32(0);
  const value = view.getBigUint64(0);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : fail(`${what}: above the largest safe integer`);
};

const getHex = (r: Reader, bytes: number): string => bytesToHex(take(r, bytes));

// No allocation from the count: a bogus count of 4 billion fails at the first item that isn't there.
const getList = <T>(r: Reader, get: (r: Reader) => T): T[] => {
  const n = getInt(r, 4, 'count'), items: T[] = [];
  for (let i = 0; i < n; i++) items.push(get(r));
  return items;
};

const getWitness = (r: Reader): Witness => {
  const type = getInt(r, 1, 'witness type');
  if (type === WITNESS_NONE) return null;
  if (type === WITNESS_HYBRID) {
    return { ecPub: getHex(r, SIZES.ecPub), pqPub: getHex(r, SIZES.pqPub), ecSig: getHex(r, SIZES.ecSig), pqSig: getHex(r, SIZES.pqSig) };
  }
  if (type === WITNESS_COLD) return { slhPub: getHex(r, COLD_SIZES.slhPub), slhSig: getHex(r, COLD_SIZES.slhSig) };
  return fail(`unknown witness type ${type}`);
};

const getTransaction = (r: Reader): EncodedTx => {
  const txIns = getList(r, () => ({ txOutId: getHex(r, 32), txOutIndex: getInt(r, 4, 'txOutIndex'), witness: getWitness(r) }));
  const txOuts = getList(r, () => ({ address: getHex(r, 33), amount: getInt(r, 8, 'amount') }));
  return { id: getTransactionId({ txIns, txOuts }), txIns, txOuts };
};

const getBlock = (r: Reader): EncodedBlock => {
  const index = getInt(r, 4, 'index'), previousHash = getHex(r, 32), timestamp = getInt(r, 8, 'timestamp');
  const difficulty = getInt(r, 4, 'difficulty'), nonce = getInt(r, 8, 'nonce');
  const start = r.at;
  const data = getList(r, getTransaction);
  const dataHash = bytesToHex(sha256(r.bytes.subarray(start, r.at)));
  const hash = blockHasher(index, previousHash, timestamp, dataHash, difficulty)(nonce);
  const block = { index, hash, previousHash, timestamp, data, difficulty, nonce };
  dataHashes.set(block, dataHash);
  return block;
};

// The hash is SHA-256 of the 88 bytes themselves: a header can't claim another hash.
const getHeader = (r: Reader): EncodedHeader => {
  const start = r.at;
  const index = getInt(r, 4, 'index'), previousHash = getHex(r, 32), timestamp = getInt(r, 8, 'timestamp');
  const dataHash = getHex(r, 32), difficulty = getInt(r, 4, 'difficulty'), nonce = getInt(r, 8, 'nonce');
  return { index, hash: bytesToHex(sha256(r.bytes.subarray(start, r.at))), previousHash, timestamp, dataHash, difficulty, nonce };
};

const getWork = (r: Reader): bigint => {
  const n = getInt(r, 1, 'work length');
  if (n > MAX_WORK_BYTES) fail(`work: over ${MAX_WORK_BYTES} bytes`);
  const bytes = take(r, n);
  if (n > 0 && bytes[0] === 0) fail('work: leading zero byte');
  return n === 0 ? 0n : BigInt('0x' + bytesToHex(bytes));
};

const decoder = <T>(get: (r: Reader) => T) => (bytes: Uint8Array): T => {
  const r: Reader = { bytes, at: 0 };
  const value = get(r);
  if (r.at !== bytes.length) fail(`${bytes.length - r.at} trailing bytes`);
  return value;
};

// ---- hashing -------------------------------------------------------------------------------------------------------

// The block hash: SHA-256 over an 88-byte header that commits to the transactions through their hash.
//   index u32 | previousHash 32 | timestamp u64 | SHA-256(encoded transactions) 32 | difficulty u32 | nonce u64
// Returns a function of the nonce, so mining builds the header once and only rewrites its last 8 bytes.
export const blockHasher = (index: number, previousHash: string, timestamp: number, dataHash: string,
                            difficulty: number): ((nonce: number) => string) => {
  const out: Out = [];
  putInt(out, index, 4, 'index');
  putHex(out, previousHash, 32, 'previousHash');
  putInt(out, timestamp, 8, 'timestamp');
  putHex(out, dataHash, 32, 'data hash');
  putInt(out, difficulty, 4, 'difficulty');
  putInt(out, 0, 8, 'nonce');
  const header = join(out), view = new DataView(header.buffer);
  return (nonce: number): string => {
    if (!Number.isSafeInteger(nonce) || nonce < 0) fail('nonce: expected a safe integer >= 0');
    view.setBigUint64(80, BigInt(nonce));
    return bytesToHex(sha256(header));
  };
};

// ---- the API -------------------------------------------------------------------------------------------------------

export const encodeTransaction = encoder(putTransaction, 'transaction');
export const encodeTransactions = encoder((out, txs, what) => putList(out, txs, putTransaction, what), 'transactions');
export const encodeBlock = encoder(putBlock, 'block');
export const encodeBlocks = encoder((out, blocks, what) => putList(out, blocks, putBlock, what), 'blocks');

export const decodeTransaction = decoder(getTransaction);
export const decodeTransactions = decoder((r) => getList(r, getTransaction));
export const decodeBlock = decoder(getBlock);
export const decodeBlocks = decoder((r) => getList(r, getBlock));

export const encodeHeaders = encoder((out, blocks, what) => putList(out, blocks, putHeader, what), 'headers');
export const decodeHeaders = decoder((r) => getList(r, getHeader));

export interface Announcement { work: bigint; blocks: EncodedBlock[] }
export const encodeAnnouncement = (work: bigint, blocks: unknown[]): Uint8Array => {
  const out: Out = [];
  putWork(out, work, 'work');
  putList(out, blocks, putBlock, 'blocks');
  return join(out);
};
export const decodeAnnouncement = decoder((r): Announcement => ({ work: getWork(r), blocks: getList(r, getBlock) }));

// What the transactions of a block commit to: the hash of their encoding (count included).
export const transactionsHash = (txs: unknown): string => bytesToHex(sha256(encodeTransactions(txs)));
