# CLAUDE.md — naivecoin-pq

Add **quantum + classical resistance** to
[lhartikk/naivecoin](https://github.com/lhartikk/naivecoin), keeping it **as simple as possible (KISS)**.

---

## 1. Goal and scope

- Make every transaction signature secure against **quantum attackers** (Shor breaks ECDSA)
  **and** against a **classical break of the new post-quantum scheme**: hybrid signatures, and both must verify.
- Stay a toy: readable code, minimal dependencies, no new architecture.
- Measure and document the costs (tx size, verify time, txs per block). The trade-offs are the lesson.

**Non-goals:** changing PoW, the difficulty algorithm, chain selection, P2P encryption, migrating the old chain,
production hardening, or performance tuning. (Exceptions, on request: the difficulty retarget is proportional to the
timing error, Bitcoin-style, at most ±2 bits per 10 blocks, #68; and slow-block relief, #86: a block whose timestamp is
2 minutes or more after its parent's may claim 1 bit less, one more per doubling of the gap, for that block only.
Don't change the difficulty rules further without asking.)

---

## 2. The upstream codebase we started from (verified)

This describes upstream naivecoin before this project. Phases 0–6 are done: for the current state, see the
README, `docs/results.md` and the tutorial in `docs/`.

TypeScript, about 1,200 lines in `src/`:

| File | Lines | Role |
|---|---|---|
| `blockchain.ts` | 299 | Blocks, PoW (SHA-256 via crypto-js), difficulty adjustment, genesis block, chain replacement |
| `transaction.ts` | 344 | UTXO model, tx id, ECDSA signing/verification (`elliptic`), validation |
| `p2p.ts` | 191 | WebSocket JSON gossip (`ws`), no authentication, no size limits |
| `main.ts` | 141 | Express HTTP API |
| `wallet.ts` | 136 | Hex private key in a file (`node/wallet/private_key`, env `PRIVATE_KEY`) |
| `transactionPool.ts` | 71 | Mempool |
| `util.ts` | 19 | Helpers |

Old toolchain: TypeScript ^2.4, Node >= 8.5, `elliptic` ^6.4, `crypto-js` ^3.1, `ws` ^3, `express` ~4.11.
**The repo has no tests.**

Key facts:
- **Address = raw uncompressed secp256k1 public key** (`04` + X + Y, 130 hex characters).
  The public key is exposed on-chain as soon as someone receives coins, the worst case for a quantum attack.
- Signing: `signTxIn` signs `transaction.id` with `ec.keyFromPrivate(...).sign(...)` and stores it as DER hex
  in `TxIn.signature`.
- Verification: `validateTxIn` uses `ec.keyFromPublic(utxo.address).verify(transaction.id, txIn.signature)`.
- `getTransactionId` = SHA-256 over txIn (`txOutId + txOutIndex`) and txOut (`address + amount`) contents.
  **Signatures are not part of the id**, which is good (malleability can't change ids). Keep it that way.
- `isValidAddress` (bottom of `transaction.ts`) expects the 130-hex-character `04…` format.
- The genesis block in `blockchain.ts` hard-codes an old-format address, so it must be regenerated.

---

## 3. Threat model

| Component | Quantum | Classical | Action |
|---|---|---|---|
| ECDSA signatures | Broken (Shor) | `elliptic` has had CVEs | **Hybrid ECDSA + ML-DSA-65**, both verified; move to noble libraries |
| Address = public key | Key exposed before any spend | — | **Address = SHA3-256(ecPub ‖ pqPub)** |
| SHA-256 (tx id, PoW) | Grover leaves about 128-bit security, which is fine | Fine | Keep |
| PoW | Grover speedup is theoretical | 51% attacks (out of scope) | Keep |
| P2P | Public data, encryption not needed | **DoS from oversized messages** (much bigger txs now) | Size limits, safe JSON parsing |
| Amounts as JS floats | — | Precision bugs | **Done** (#5): positive safe integers in the smallest unit |

---

## 4. Design (decided, don't redesign without asking)

1. **Hybrid signature per input**: secp256k1 ECDSA (compact 64 B, low-S) **and** ML-DSA-65 (FIPS 204).
   An input is valid only if **both** verify.
2. **Address** = `hex(01 ‖ SHA3-256(01 ‖ ecPub33 ‖ pqPub1952))` → 66 hex characters (version byte `01` = hybrid, added in #25).
   Outputs store only the address. **Inputs carry both public keys**, like Bitcoin's P2PKH.
3. **Wallet** stores a **single 32-byte seed** (hex).
   - ML-DSA keys: `ml_dsa65.keygen(seed)`
   - ECDSA key: `SHA3-256(seed ‖ "ecdsa")`
   - **Fresh address per payment** (#72): address *i* uses child seed `SHA3-256(seed ‖ "naivecoin-pq-address" ‖ u32be(i))`,
     index 0 = the seed itself. Received payments, change and coinbases go to the first address the chain (history,
     not just UTXOs) and the pool never paid; an address's coins are spent together when they fit; gap limit 5.
4. **Signed message** = `utf8("naivecoin-pq-v1|") ‖ bytes(txId)` (domain separation).
5. **Strict decoding**: exact byte lengths for every public key and signature. Any decode error means invalid, never a throw.
6. **Size limits**: `MAX_TX_BYTES` and `MAX_BLOCK_BYTES` (suggested 64 KB per tx and 1 MB per block;
   measure first and document the choice) plus `ws` `maxPayload`.
7. **Libraries**: replace `elliptic` and `crypto-js` with
   `@noble/curves`, `@noble/hashes`, `@noble/post-quantum` (pure TypeScript, small, auditable).
   `@noble/curves` is audited. **Check the current audit status of `@noble/post-quantum`** and note it in the README;
   that's acceptable for a learning project.
8. **New genesis block** (new chain). No migration from the old format.
9. **Binary encoding** (#66, protocol v2): `src/encoding.ts` is the one canonical form consensus sees. Block hashes,
   size limits and fee rates count it, peers send blocks and transactions in it, and the chain is stored in it
   (`blocks.bin`). Fixed-width fields, a witness type byte, no trailing bytes. The tx id and block hash are
   recomputed, not sent, and the coinbase spends the null outpoint (32 zero bytes). JSON with hex stays at the HTTP API.

Sizes (ML-DSA-65): public key 1,952 B, signature 3,309 B. ECDSA: compressed public key 33 B, compact signature 64 B.
Each input grows from about 200 B to **about 5.4 KB**.

---

## 5. Reference implementation: `src/crypto.ts`

Tested against `@noble/post-quantum` 0.7.1, `@noble/curves` 2.4.0, `@noble/hashes` 2.4.0.

```ts
// src/crypto.ts
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, concatBytes, utf8ToBytes, randomBytes } from '@noble/hashes/utils.js';

const DOMAIN = utf8ToBytes('naivecoin-pq-v1|');
export const SIZES = { ecPub: 33, ecSig: 64, pqPub: 1952, pqSig: 3309 };

export const newSeed = () => bytesToHex(randomBytes(32));

export function keysFromSeed(seedHex: string) {
  const seed = hexToBytes(seedHex);
  const pq = ml_dsa65.keygen(seed);
  const ecSk = sha3_256(concatBytes(seed, utf8ToBytes('ecdsa')));
  return { ecSk, ecPub: secp256k1.getPublicKey(ecSk), pqSk: pq.secretKey, pqPub: pq.publicKey };
}

export const addressOf = (ecPub: Uint8Array, pqPub: Uint8Array) =>
  bytesToHex(sha3_256(concatBytes(ecPub, pqPub)));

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
```

### API gotchas
- Current noble argument order is **`sign(msg, secretKey)`** and **`verify(sig, msg, publicKey)`**.
  Older tutorials and blog posts use the reverse order.
- noble v2 imports need the **`.js` suffix** (`@noble/curves/secp256k1.js`).
- noble packages are **ESM-only**, so the project must move to ESM (see Phase 1).
- `secp256k1.sign` in noble v2 prehashes the message with SHA-256 by default and returns 64-byte compact
  signatures with low-S enforced. Keep the defaults.

---

## 6. Changes per file

| File | Change | Lines |
|---|---|---|
| `src/crypto.ts` (new) | Section 5 | ~50 |
| `src/transaction.ts` | `TxIn.signature: string` → `TxIn.witness: HybridWitness`. `validateTxIn` → `verifyHybrid(utxo.address, tx.id, txIn.witness)`. `signTxIn(tx, i, seed, utxos)` → `signHybrid`, after checking that the seed's address matches the referenced UTXO. `getPublicKey` → `getAddressFromSeed`. `isValidAddress` → `/^[0-9a-f]{64}$/`. Update `isValidTxInStructure`. Remove `elliptic` and `crypto-js` (use noble `sha256` for the tx id, **same algorithm, same encoding**). | ~80–100 |
| `src/wallet.ts` | Store a seed instead of a private key. `getPublicFromWallet` → `getAddressFromWallet`. `initWallet` uses `newSeed()`. | ~30 |
| `src/blockchain.ts` | New genesis transaction/address. Block hash with noble `sha256` (same output as before). Enforce `MAX_BLOCK_BYTES` in block validation. | ~30 |
| `src/transactionPool.ts` | Reject txs over `MAX_TX_BYTES`. | ~5 |
| `src/p2p.ts` | `new WebSocket.Server({ port, maxPayload })`. Wrap `JSON.parse` in try/catch and validate the message shape. | ~15 |
| `src/main.ts` | Rename endpoints and fields that expose "public key" to "address". | ~10 |
| `package.json`, `tsconfig.json` | Toolchain upgrade (Phase 1). | ~20 |
| `test/` (new) | Section 8. | ~150 |

Total: about 300–400 lines changed.

---

## 7. Work plan (do in order, commit after each phase)

| Phase | Task | Estimate | Done when |
|---|---|---|---|
| 0 | Read the code. Write `docs/threat-model.md` (one page, from section 3). | 0.5 d | Doc exists |
| 1 | **Toolchain upgrade**: TypeScript 5.x, Node 20+, `"type": "module"`, `module`/`moduleResolution: "NodeNext"`, `.js` extensions in relative imports, bump `ws`, `express`, `@types/*`; replace `tslint` with nothing or eslint. **No behavior change.** | 0.5–1 d | Node starts, mines, two nodes sync, exactly as before |
| 2 | Add `src/crypto.ts` + unit tests. | 0.5 d | Tests green |
| 3 | Transaction format + validation + signing (`transaction.ts`). | 1 d | Unit tests for valid and invalid inputs pass |
| 4 | Wallet seed, new genesis, size limits, P2P hardening. | 0.5–1 d | Fresh chain boots |
| 5 | Integration test: 2–3 local nodes; mine → send → sync → reject tampered tx. | 1 d | Test script green |
| 6 | `docs/results.md`: measured tx size, verify time per input and per block, txs per block at `MAX_BLOCK_BYTES`, design rationale. | 0.5 d | Doc exists |

**Total: about 5–6 days** at learning pace.

---

## 8. Tests that must exist

Use `node:test` + `tsx`, or vitest. Keep it minimal.

Unit (`crypto.ts`, `transaction.ts`):
- Valid hybrid signature → accepted.
- **ECDSA valid + ML-DSA invalid → rejected.**
- **ML-DSA valid + ECDSA invalid → rejected.**
- Correct signatures but public keys that don't hash to the UTXO address → rejected.
- Wrong lengths (each of the four fields, ±1 byte) → rejected, **no throw**.
- Non-hex or odd-length hex → rejected, no throw.
- Signature for txId A reused on txId B → rejected.
- Same seed → same address (deterministic). Different seeds → different addresses.
- Coinbase transaction still valid (it has no witness; keep its special-case path).
- Oversized tx → rejected by the pool. Oversized block → rejected by validation.

Integration:
- Node A mines → sends to node B's address → B sees the balance after sync.
- A tampered tx broadcast over P2P is rejected and doesn't crash the node.
- A malformed or oversized WebSocket message doesn't crash the node.

---

## 9. Conventions

- KISS: no new abstractions beyond `crypto.ts`. No classes added unless the existing code already uses them.
- Hex strings at API and JSON boundaries, `Uint8Array` inside `crypto.ts`.
- Validation functions return `false` and log. They **never throw on untrusted input**.
- Log through `src/log.ts` (`logger(module)`): `info` for what an operator follows, `debug` for why something was
  rejected, `trace` for wire traffic. Plain-language message plus `key=value` fields; ids and sizes, never whole objects.
- Don't change the tx id rules beyond the hash library swap (it must still exclude witnesses).
- Don't commit wallet seed files. Add `node/wallet/` to `.gitignore`.
- Small commits, one per phase. Commit messages explain *why*.

---

## 10. Stretch goals (only after phases 0–6)

1. ~~**Address version byte** (`01` = hybrid v1) for crypto-agility.~~ Done (#25): address =
   `hex(01 ‖ SHA3-256(01 ‖ ecPub ‖ pqPub))`, 66 hex characters; `verifyWitness` dispatches on the version.
2. ~~**SLH-DSA** (`@noble/post-quantum/slh-dsa.js`) as an alternative scheme for "cold" addresses:
   security rests on hash functions only, signatures roughly 8–17 KB.~~ Done (#29): address version `02`,
   SLH-DSA-SHA2-128s, keys from the wallet seed, `"from": "cold"` in `/sendTransaction`.
3. ~~**Integer amounts** instead of JS floats.~~ Done (#5).
4. Tighter timestamp validation; authentication on the HTTP API (it already listens on `127.0.0.1` only, #11).
5. ~~A small browser wallet (the noble libraries run in the browser).~~ Done (#31): `wallet/`, served at `/wallet/`,
   signs in the browser and posts to `POST /transaction`.

---

## 11. Background (why this exercise)

This came out of a wider look at quantum-resistant EVM chains:
- A new PQ L1 (Rust/Reth + PoW): about 18–24 months and 7–10 engineers.
- A PQ L2 on Ethereum (EEZ-compatible): about 12–15 months and 4–6 engineers. An L2's quantum security
  is capped by Ethereum's own (ECDSA, BLS, KZG, and BN254 SNARK wrappers).
- "Option 0": PQ smart accounts (ERC-4337/7702 + ML-DSA/Falcon verifiers) on existing chains.
  That space is already active (ZKNOX, EF Kohaku, Ledger's ML-DSA SDK, Silence Labs, LimeChain FlyFlow).
  The open gaps are migration tooling and PQ treasury/Safe modules, not new verifiers.

Naivecoin is the sandbox for learning the core mechanics hands-on: hybrid signatures, hashed
addresses carrying public keys in inputs, size blow-up, and strict decoding.
