// The wallet file: one JSON document, the same in the browser wallet's storage and as the file it exports. Everything
// the wallet knows (the seed, account names, contacts) is in `data`, encrypted under a key derived from the password:
//
//   { "type": "naivecoin-pq-wallet", "version": 1,
//     "kdf":    { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<32 bytes hex>" },
//     "cipher": { "name": "aes-256-gcm", "nonce": "<12 bytes hex>" },
//     "data":   "<ciphertext and tag, hex>" }
//
// scrypt (N = 2^17, r = 8, p = 1: OWASP's recommendation, 128 MiB) makes each password guess cost about half a second;
// AES-256-GCM detects any change to the data, and to the header too, which is its additional authenticated data: a
// file can't be edited to weaker parameters. A new nonce every time the file is written. Like Ethereum's keystore,
// modernised: that one holds a single key, with an unauthenticated cipher and a separate MAC.
//
// The backup is the recovery phrase: 24 BIP39 words that encode the 32-byte seed itself (not BIP39's own seed
// derivation), so every existing seed and address stays valid.
//
// Runs in the browser too (src/main.ts serves it to wallet/). AES-GCM is WebCrypto's, which browsers offer only to
// secure pages (HTTPS or localhost): the wallet requires one anyway. Untrusted input never throws: results say why.
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

export const WALLET_TYPE = 'naivecoin-pq-wallet';
export const WALLET_VERSION = 1;
export const MIN_PASSWORD_LENGTH = 12;
export const KDF_DEFAULTS = { N: 2 ** 17, r: 8, p: 1 };

export interface Account { index: number; name: string }
export interface Contact { name: string; address: string; note: string }
export interface WalletData { seed: string; accounts: Account[]; contacts: Contact[] }
export interface WalletFile {
  type: string; version: number;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; nonce: string };
  data: string;
}
// An unlocked wallet: its data, and the key and header to save it again without asking for the password.
export interface Unlocked { data: WalletData; key: CryptoKey; kdf: WalletFile['kdf'] }

const isHex = (s: unknown, bytes: number): s is string => typeof s === 'string' && new RegExp(`^[0-9a-f]{${2 * bytes}}$`).test(s);

// ---- the recovery phrase -------------------------------------------------------------------------------------------

export const seedToPhrase = (seedHex: string): string => entropyToMnemonic(hexToBytes(seedHex), wordlist);

// The seed a phrase spells, or null. Forgiving about case and spacing, strict about the words and their checksum.
export const phraseToSeed = (phrase: string): string | null => {
  const words = String(phrase).trim().toLowerCase().split(/\s+/).join(' ');
  if (words.split(' ').length !== 24 || !validateMnemonic(words, wordlist)) {
    return null;
  }
  return bytesToHex(mnemonicToEntropy(words, wordlist));
};

// ---- passwords -----------------------------------------------------------------------------------------------------

// Why a new password isn't good enough, or null. Length is what counts against guessing; a passphrase of a few
// unrelated words is long and easy to remember.
export const passwordProblem = (password: string): string | null =>
  typeof password !== 'string' || [...password].length < MIN_PASSWORD_LENGTH
    ? `use at least ${MIN_PASSWORD_LENGTH} characters: a few unrelated words make a good password`
    : null;

const deriveKey = async (password: string, kdf: WalletFile['kdf']): Promise<CryptoKey> => {
  const raw = await scryptAsync(utf8ToBytes(password.normalize('NFKC')), hexToBytes(kdf.salt),
    { N: kdf.N, r: kdf.r, p: kdf.p, dkLen: 32 });
  return globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
};

// The header, as the bytes AES-GCM authenticates along with the data.
const headerBytes = (kdf: WalletFile['kdf'], nonce: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(utf8ToBytes(JSON.stringify([WALLET_TYPE, WALLET_VERSION, kdf.name, kdf.N, kdf.r, kdf.p, kdf.salt, 'aes-256-gcm', nonce])));

// ---- writing -------------------------------------------------------------------------------------------------------

// The wallet file for `data` under `key`, with a fresh nonce.
export const sealWallet = async (data: WalletData, key: CryptoKey, kdf: WalletFile['kdf']): Promise<WalletFile> => {
  const nonce = bytesToHex(randomBytes(12));
  const sealed = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: hexToBytes(nonce), additionalData: headerBytes(kdf, nonce) }, key, utf8ToBytes(JSON.stringify(data)));
  return { type: WALLET_TYPE, version: WALLET_VERSION, kdf, cipher: { name: 'aes-256-gcm', nonce }, data: bytesToHex(new Uint8Array(sealed)) };
};

// A new wallet file: a new salt, a key from the password. Returns the key too, so later saves skip the slow scrypt.
export const createWallet = async (data: WalletData, password: string, params = KDF_DEFAULTS):
    Promise<{ file: WalletFile, unlocked: Unlocked }> => {
  const kdf: WalletFile['kdf'] = { name: 'scrypt', ...params, salt: bytesToHex(randomBytes(32)) };
  const key = await deriveKey(password, kdf);
  return { file: await sealWallet(data, key, kdf), unlocked: { data, key, kdf } };
};

// ---- reading -------------------------------------------------------------------------------------------------------

// Why a file isn't a wallet file this code can open, or null. Bounds on N keep a hostile file from asking for
// gigabytes of memory.
const fileProblem = (f: any): string | null => {
  if (f == null || typeof f !== 'object' || f.type !== WALLET_TYPE) return 'not a Naivecoin-PQ wallet file';
  if (f.version !== WALLET_VERSION) return `wallet file version ${String(f.version).slice(0, 10)}: this wallet reads version ${WALLET_VERSION}`;
  const k = f.kdf, c = f.cipher;
  if (k == null || k.name !== 'scrypt' || !Number.isInteger(k.N) || k.N < 2 ** 14 || k.N > 2 ** 18 || (k.N & (k.N - 1)) !== 0
      || k.r !== 8 || k.p !== 1 || !isHex(k.salt, 32)) return 'unsupported key derivation settings';
  if (c == null || c.name !== 'aes-256-gcm' || !isHex(c.nonce, 12)) return 'unsupported cipher settings';
  if (typeof f.data !== 'string' || !/^([0-9a-f]{2}){17,}$/.test(f.data)) return 'damaged wallet file';
  return null;
};

// The decrypted data must make sense too: a seed, accounts, contacts. (It was encrypted by a wallet, but an old or
// foreign one might have written something else.)
const dataProblem = (d: any): string | null => {
  if (d == null || typeof d !== 'object' || !isHex(d.seed, 32)) return 'the wallet holds no valid seed';
  if (!Array.isArray(d.accounts) || !d.accounts.every((a: any) =>
      a != null && Number.isSafeInteger(a.index) && a.index >= 0 && typeof a.name === 'string')) return 'damaged account list';
  if (!Array.isArray(d.contacts) || !d.contacts.every((c: any) =>
      c != null && typeof c.name === 'string' && typeof c.address === 'string' && typeof c.note === 'string')) return 'damaged contact list';
  return null;
};

// Open a wallet file (parsed JSON, from storage or an imported file) with its password.
export const openWallet = async (file: unknown, password: string): Promise<{ ok: true, unlocked: Unlocked } | { ok: false, error: string }> => {
  const problem = fileProblem(file);
  if (problem !== null) return { ok: false, error: problem };
  const f = file as WalletFile;
  let plain: ArrayBuffer;
  let key: CryptoKey;
  try {
    key = await deriveKey(String(password), f.kdf);
    plain = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: hexToBytes(f.cipher.nonce), additionalData: headerBytes(f.kdf, f.cipher.nonce) }, key, hexToBytes(f.data));
  } catch {
    return { ok: false, error: 'wrong password, or the file was changed' }; // GCM can't tell the two apart, by design
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return { ok: false, error: 'damaged wallet data' };
  }
  const bad = dataProblem(data);
  return bad === null ? { ok: true, unlocked: { data: data as WalletData, key, kdf: f.kdf } } : { ok: false, error: bad };
};
