// Hybrid ECDSA (secp256k1) + ML-DSA-65 (FIPS 204) signatures.
// An input is valid only if BOTH signatures verify: an attacker must break both schemes.
// Hex strings at the boundary, Uint8Array inside.
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, concatBytes, utf8ToBytes, randomBytes } from '@noble/hashes/utils.js';

const DOMAIN = utf8ToBytes('naivecoin-pq-v1|');
export const SIZES = { ecPub: 33, ecSig: 64, pqPub: 1952, pqSig: 3309 };

export const newSeed = (): string => bytesToHex(randomBytes(32));

// One 32-byte seed drives both key pairs.
export function keysFromSeed(seedHex: string) {
  const seed = hexToBytes(seedHex);
  const pq = ml_dsa65.keygen(seed);
  const ecSk = sha3_256(concatBytes(seed, utf8ToBytes('ecdsa')));
  return { ecSk, ecPub: secp256k1.getPublicKey(ecSk), pqSk: pq.secretKey, pqPub: pq.publicKey };
}

// Address = SHA3-256(ecPub33 || pqPub1952): public keys stay hidden until the first spend.
export const addressOf = (ecPub: Uint8Array, pqPub: Uint8Array): string =>
  bytesToHex(sha3_256(concatBytes(ecPub, pqPub)));

export const addressFromSeed = (seedHex: string): string => {
  const k = keysFromSeed(seedHex);
  return addressOf(k.ecPub, k.pqPub);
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
