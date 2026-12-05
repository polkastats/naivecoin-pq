# Results — what hybrid post-quantum signatures cost

Measured with `npx tsx scripts/measure.ts` on an Intel Core i7-1365U laptop (12 threads, used single-threaded),
Node 22.14, `@noble/post-quantum` 0.7.1, `@noble/curves` 2.4.0. Times are means; medians of three runs are shown
(run-to-run spread was under 15%). Sizes are exact: they are the JSON bytes that go over the wire and into blocks.

## Headline

| | Original naivecoin | naivecoin-pq (hybrid) | Change |
|---|---|---|---|
| 1-input, 2-output tx | 659 B | 11,141 B | **16.9×** |
| Each extra input | 251 B | 10,866 B | **43×** |
| Txs per 1 MiB block (1-in/2-out) | ~1,588 | **94** | **17× fewer** |
| Throughput at 10 s blocks | ~159 tx/s | **~9.4 tx/s** | 17× lower |
| Verify one input | 5.9 ms (ECDSA) | 11.5 ms (ECDSA + ML-DSA) | ~2× |
| Validate a full block | ~9.4 s (est., 1,588 × ECDSA) | **1.1 s** (measured) | faster per block |

**The lesson: size, not CPU, is the binding constraint.** Verification per input only doubles, but each input
gets ~43× bigger, so far fewer fit in a block. Verification cost *per byte* actually drops by ~9× (ML-DSA is
fast to verify; its keys and signatures are just large).

## Primitives

| operation | ms |
|---|---|
| keys + address from seed (ML-DSA keygen + secp256k1 + SHA3) | 1.9 |
| ECDSA sign | 0.6 |
| ML-DSA-65 sign | 5.5 |
| hybrid sign (`signHybrid`, re-derives keys from the seed each call) | 18.5 |
| ECDSA verify | 5.9 |
| ML-DSA-65 verify | 5.0 |
| hybrid verify (`verifyHybrid`: strict decode + SHA3 address check + both signatures) | 11.5 |

ML-DSA-65 verification costs about the same as ECDSA verification in pure JS. Signing is a wallet-side cost and
does not affect consensus.

## Transaction size

Byte budget of one input (binary): ML-DSA public key 1,952 + signature 3,309 + ECDSA compressed key 33 +
compact signature 64 = **5,358 B**. Hex in JSON doubles that, plus field names: **10,866 B per input**.
Outputs shrink slightly: the address is 64 hex characters instead of a 130-hex public key.

| inputs | old JSON bytes | new JSON bytes | growth | fits `MAX_TX_BYTES` | validate ms |
|---|---|---|---|---|---|
| 1 | 659 | 11,141 | 16.9× | yes | 11.3 |
| 2 | 910 | 22,007 | 24.2× | yes | 22.6 |
| 4 | 1,412 | 43,740 | 31.0× | yes | 45.9 |
| 6 | 1,914 | 65,472 | 34.2× | yes | 67.0 |
| 7 | 2,165 | 76,338 | 35.3× | **no** | 90.3 |
| 10 | 2,918 | 108,936 | 37.3× | **no** | 115.1 |

"Old" sizes are the same tx shape in the original format, using a typical 71-byte DER signature.

## Chosen limits (and why)

| Limit | Value | Reasoning |
|---|---|---|
| `MAX_TX_BYTES` (`transaction.ts`) | 64 KiB | Fits **6 inputs** (65,472 B). That covers normal payments; a wallet holding many small UTXOs must consolidate first. Enforced in `validateTransaction`, so it binds the pool **and** mined blocks. |
| `MAX_BLOCK_BYTES` (`blockchain.ts`) | 1 MiB | 94 typical txs, ~1.1 s to validate on a laptop: safely under the 10 s block interval. |
| `MAX_P2P_MESSAGE_BYTES` (`p2p.ts`, ws `maxPayload`) | 16 MiB | Must fit one full block or a full tx pool. Naivecoin syncs the **whole chain in one message**, so a fresh node can only sync chains whose JSON is under 16 MiB. A real chain syncs block ranges. |

Larger values make DoS cheaper; smaller values make the 6-input ceiling hurt. A binary encoding instead of hex
JSON would halve every size here. It's an obvious next step, but out of scope.

## Design rationale

- **Hybrid AND, not OR.** A forger must break secp256k1 **and** ML-DSA-65. ECDSA guards against an undiscovered
  classical break of young lattice crypto (or a bug in an unaudited JS library); ML-DSA guards against Shor.
- **Address = SHA3-256(ecPub ‖ pqPub).** Outputs reveal no public key, so Shor has nothing to work on until the
  owner spends. Inputs carry both keys (like Bitcoin's P2PKH), and the verifier checks that they hash to the
  address before checking signatures.
- **One 32-byte seed** derives both key pairs: a single secret to back up.
- **Domain-separated message** (`"naivecoin-pq-v1|" ‖ txId`): signatures can't be replayed into another protocol
  that signs raw 32-byte hashes with the same keys.
- **Strict decoding:** exact lengths for all four fields, and any decode error returns `false`. Validation never
  throws on peer input. Tested for ±1 byte, non-hex, odd length and wrong JS types on every field.
- **Tx id unchanged:** same SHA-256 rule as before, witnesses excluded, so signature malleability can't change an
  id. A test pins the old genesis id to prove the crypto-js → noble swap is byte-identical.
- **Coinbase:** keeps its special path. It must have `witness = null`.

## Upstream naivecoin bugs found and fixed

These came from the original naivecoin, not from the post-quantum change. Each was fixed in its own commit with
a test that failed before the fix:

| Bug | Impact | Fix |
|---|---|---|
| Output amounts only had to be `typeof 'number'` | A validly signed tx with 50 in and `[+1000 to self, −950 to anyone]` out minted 950 coins | Amounts must be positive and finite |
| `hasValidHash` logged "difficulty not satisfied" but returned `true` | Blocks needed no proof of work | Return `false`; difficulty must be an integer in [0, 256] and nonce a non-negative integer |
| Block hash concatenated the tx array (`"[object Object]"`) | A relaying peer could swap the coinbase to itself, or replace txs, without changing hash or PoW | Header includes SHA-256 of the JSON tx list (witnesses included), computed once per mining attempt |
| Blocks chose their own difficulty | Claim difficulty 0 and collect a 50-coin coinbase per hash | Difficulty must equal `getDifficulty()` of the chain before the block |
| Difficulty adjustment could return −1 | After slow blocks at difficulty 0, `'0'.repeat(-1)` threw and the node could no longer mine | Clamp at 0 |
| `getDifficulty` indexed its argument with the global chain length | Wrong difficulty for any chain but the node's own (needed by the fix above) | Use the argument's length |
| Non-coinbase txs with no inputs were valid | Unlimited free junk txs in every pool and block | At least one input required |

The block hash is no longer identical to upstream's output, by design. The tx id rule is still unchanged.

**Still open (a limitation, not a validation bug):** naivecoin sends the whole chain in one WebSocket message,
so a fresh node can only sync chains whose JSON is under `MAX_P2P_MESSAGE_BYTES` (16 MiB). Fixing that means a
paginated sync protocol, which is new architecture and out of scope.

## Library status

`@noble/curves` is independently audited (Trail of Bits at 2.3.0, Aug 2026; Cure53 earlier) and so is
`@noble/hashes` (Cure53 at 1.0.0, Jan 2022, scope includes SHA-2 and SHA-3). **`@noble/post-quantum` has not been independently
audited** (self-audit at 0.6.1, April 2026, per its README) and does not claim constant-time execution. That's
acceptable for a learning project, not for real value.
