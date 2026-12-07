// Address version 01: hybrid ECDSA (secp256k1) + ML-DSA-65 (FIPS 204) signatures. An input is valid only if
// BOTH signatures verify: an attacker must break both schemes.
// Address version 02: SLH-DSA-SHA2-128s (FIPS 205) "cold" addresses, whose security rests on SHA-256 alone.
// Hex strings at the boundary, Uint8Array inside.
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { sha3_256, shake256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, concatBytes, utf8ToBytes, randomBytes } from '@noble/hashes/utils.js';

const DOMAIN = utf8ToBytes('naivecoin-pq-v1|');
export const SIZES = { ecPub: 33, ecSig: 64, pqPub: 1952, pqSig: 3309 };
export const COLD_SIZES = { slhPub: 32, slhSig: 7856 };

export const newSeed = (): string => bytesToHex(randomBytes(32));

// Transaction id = SHA-256 over the inputs' (txOutId + txOutIndex) and outputs' (address + amount), as in the
// original naivecoin. Witnesses are deliberately NOT part of the id (no malleability of ids). It lives here, not in
// transaction.ts, because this file also runs in the browser wallet: node and browser share one id rule.
export interface TxContent {
  txIns: { txOutId: string; txOutIndex: number }[];
  txOuts: { address: string; amount: number }[];
}

export const getTransactionId = (transaction: TxContent): string => {
  const txInContent: string = transaction.txIns
    .map((txIn) => txIn.txOutId + txIn.txOutIndex)
    .reduce((a, b) => a + b, '');
  const txOutContent: string = transaction.txOuts
    .map((txOut) => txOut.address + txOut.amount)
    .reduce((a, b) => a + b, '');
  return bytesToHex(sha256(utf8ToBytes(txInContent + txOutContent)));
};

// One wallet seed, many addresses: address number `index` uses this child seed. Index 0 is the wallet seed itself
// (the wallet's first address, as before fresh addresses); every other index hashes it with a domain tag. There is
// no public derivation as in Bitcoin's BIP 32 (xpub): ML-DSA and SLH-DSA keys can't be derived from a public key, so
// only the seed's owner can compute the wallet's addresses.
export const childSeed = (seedHex: string, index: number): string => {
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff) throw Error('address index must be a u32');
  if (index === 0) return seedHex;
  const i = new Uint8Array(4);
  new DataView(i.buffer).setUint32(0, index);
  return bytesToHex(sha3_256(concatBytes(hexToBytes(seedHex), utf8ToBytes('naivecoin-pq-address'), i)));
};

// One wallet seed, many accounts: account `index` uses this seed in place of the wallet's, and numbers its addresses
// from 0 with childSeed as usual. Account 0 is the wallet seed itself (a wallet from before accounts is its account 0);
// every other hashes it with a domain tag of its own, so no account's seed is any address's child seed.
export const accountSeed = (seedHex: string, index: number): string => {
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff) throw Error('account index must be a u32');
  if (index === 0) return seedHex;
  const i = new Uint8Array(4);
  new DataView(i.buffer).setUint32(0, index);
  return bytesToHex(sha3_256(concatBytes(hexToBytes(seedHex), utf8ToBytes('naivecoin-pq-account'), i)));
};

// One 32-byte seed drives both key pairs.
export function keysFromSeed(seedHex: string) {
  const seed = hexToBytes(seedHex);
  const pq = ml_dsa65.keygen(seed);
  const ecSk = sha3_256(concatBytes(seed, utf8ToBytes('ecdsa')));
  return { ecSk, ecPub: secp256k1.getPublicKey(ecSk), pqSk: pq.secretKey, pqPub: pq.publicKey };
}

// Address = version || SHA3-256(version || public keys), hex: 66 characters. Public keys stay hidden until the
// first spend. The version byte says which scheme protects the coins (crypto-agility); it is hashed too, so the
// key bytes of one scheme can never produce another scheme's address.
export const ADDRESS_VERSIONS: Record<string, string> = {
  '01': 'hybrid secp256k1 ECDSA + ML-DSA-65',
  '02': 'SLH-DSA-SHA2-128s (hash-based, for cold storage)',
};
const V_HYBRID = 0x01;
const V_COLD = 0x02;

const versionedAddress = (version: number, publicKeys: Uint8Array): string => {
  const v = Uint8Array.of(version);
  return bytesToHex(concatBytes(v, sha3_256(concatBytes(v, publicKeys))));
};

export const addressOf = (ecPub: Uint8Array, pqPub: Uint8Array): string =>
  versionedAddress(V_HYBRID, concatBytes(ecPub, pqPub));

export const addressFromSeed = (seedHex: string): string => {
  const k = keysFromSeed(seedHex);
  return addressOf(k.ecPub, k.pqPub);
};

// Addresses as people copy and type them carry a checksum in the case of their letters, as Ethereum's EIP-55 does:
// letter i of the 64 hex characters after the version byte is a capital if hex digit i of SHA3-256(the lowercase
// address) is 8 or more. A wallet shows that form; a mixed-case address whose case doesn't match is refused. An address
// has about 24 letters, so a mistyped character slips through about once in 16 million. The chain and the node's rules
// only ever see the plain lowercase address, which is still accepted as it is: it simply has no checksum.
export const checksumAddress = (address: string): string => {
  const lower = address.toLowerCase(), hash = bytesToHex(sha3_256(utf8ToBytes(lower)));
  return lower.slice(0, 2) + [...lower.slice(2)].map((c, i) => (c >= 'a' && parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
};

// The plain (lowercase) address an input spells, or null: a version byte 01 or 02 and 64 hex characters, in any case;
// mixed case must carry the right checksum. Never throws.
export const parseAddress = (input: unknown): string | null => {
  const s = String(input ?? '').trim();
  if (!/^0[12][0-9a-fA-F]{64}$/.test(s)) return null;
  const lower = s.toLowerCase();
  return s === lower || s === s.toUpperCase() || checksumAddress(lower) === s ? lower : null;
};

// Cold keys: SLH-DSA-SHA2-128s from the same seed (one backup covers both). Security rests on SHA-256 alone, no
// lattices and no curves. The price: 7,856-byte signatures that take about a second to make.
function coldKeysFromSeed(seedHex: string) {
  return slh_dsa_sha2_128s.keygen(shake256(concatBytes(hexToBytes(seedHex), utf8ToBytes('slh-dsa')), { dkLen: 48 }));
}

// Key generation takes ~0.2 s, so the address (never the secret key) is remembered per seed.
const coldAddresses = new Map<string, string>();
export const coldAddressFromSeed = (seedHex: string): string => {
  let address = coldAddresses.get(seedHex);
  if (address === undefined) {
    address = versionedAddress(V_COLD, coldKeysFromSeed(seedHex).publicKey);
    coldAddresses.set(seedHex, address);
  }
  return address;
};

// Domain separation: these keys never sign a bare tx id.
const msgFor = (txId: string) => concatBytes(DOMAIN, hexToBytes(txId));

export interface HybridWitness { ecPub: string; pqPub: string; ecSig: string; pqSig: string; }

export function signHybrid(seedHex: string, txId: string): HybridWitness {
  const k = keysFromSeed(seedHex), m = msgFor(txId);
  return {
    ecPub: bytesToHex(k.ecPub), pqPub: bytesToHex(k.pqPub),
    ecSig: bytesToHex(secp256k1.sign(m, k.ecSk)),   // 64 B compact, low-S enforced
    pqSig: bytesToHex(ml_dsa65.sign(m, k.pqSk)),
  };
}

export interface ColdWitness { slhPub: string; slhSig: string; }

export function signCold(seedHex: string, txId: string): ColdWitness {
  const k = coldKeysFromSeed(seedHex);
  return { slhPub: bytesToHex(k.publicKey), slhSig: bytesToHex(slh_dsa_sha2_128s.sign(msgFor(txId), k.secretKey)) };
}

// The address an input spends from, as its witness spells it: the hash of the public keys it carries (an explorer shows
// who paid). Not a check: only verifyWitness says the keys are that address's and the signatures good. Null for a
// coinbase (no witness) or keys of the wrong size. Never throws.
export function addressOfWitness(witness: unknown): string | null {
  try {
    const w = witness as Partial<HybridWitness & ColdWitness>;
    if (typeof w?.slhPub === 'string') {
      const slhPub = hexToBytes(w.slhPub);
      return slhPub.length === COLD_SIZES.slhPub ? versionedAddress(V_COLD, slhPub) : null;
    }
    const ecPub = hexToBytes(w.ecPub as string), pqPub = hexToBytes(w.pqPub as string);
    return ecPub.length === SIZES.ecPub && pqPub.length === SIZES.pqPub ? addressOf(ecPub, pqPub) : null;
  } catch { return null; }
}

// Spending: the version of the address being spent picks the verifier. Unknown version: invalid.
// Never throws.
export function verifyWitness(address: string, txId: string, witness: unknown): boolean {
  if (typeof address !== 'string') return false;
  switch (address.slice(0, 2)) {
    case '01': return verifyHybrid(address, txId, witness as HybridWitness);
    case '02': return verifyCold(address, txId, witness as ColdWitness);
    default: return false;
  }
}

// Never throws: any decoding problem means "invalid".
export function verifyCold(address: string, txId: string, w: ColdWitness): boolean {
  try {
    const slhPub = hexToBytes(w.slhPub), slhSig = hexToBytes(w.slhSig);
    if (slhPub.length !== COLD_SIZES.slhPub || slhSig.length !== COLD_SIZES.slhSig) return false;
    if (versionedAddress(V_COLD, slhPub) !== address) return false;
    return slh_dsa_sha2_128s.verify(slhSig, msgFor(txId), slhPub);
  } catch { return false; }
}

// Never throws: any decoding problem means "invalid".
export function verifyHybrid(address: string, txId: string, w: HybridWitness): boolean {
  try {
    const ecPub = hexToBytes(w.ecPub), pqPub = hexToBytes(w.pqPub);
    const ecSig = hexToBytes(w.ecSig), pqSig = hexToBytes(w.pqSig);
    if (ecPub.length !== SIZES.ecPub || pqPub.length !== SIZES.pqPub ||
        ecSig.length !== SIZES.ecSig || pqSig.length !== SIZES.pqSig) return false;
    if (addressOf(ecPub, pqPub) !== address) return false;
    const m = msgFor(txId);
    return secp256k1.verify(ecSig, m, ecPub) && ml_dsa65.verify(pqSig, m, pqPub); // BOTH must pass
  } catch { return false; }
}
