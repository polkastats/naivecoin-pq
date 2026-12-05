# Results — what hybrid post-quantum signatures cost

Measured with `npx tsx scripts/measure.ts` on an Intel Core i7-1365U laptop (12 threads, used single-threaded),
Node 22.14, `@noble/post-quantum` 0.7.1, `@noble/curves` 2.4.0. Times are means; medians of three runs are shown
(run-to-run spread was under 15%). Sizes are exact: they are the JSON bytes that go over the wire and into blocks.

## Headline

| | Original naivecoin | naivecoin-pq (hybrid) | Change |
|---|---|---|---|
| 1-input, 2-output tx | 659 B | 11,145 B | **16.9×** |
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
Outputs shrink slightly: the address is 66 hex characters (version byte + hash) instead of a 130-hex public key.

| inputs | old JSON bytes | new JSON bytes | growth | fits `MAX_TX_BYTES` | validate ms |
|---|---|---|---|---|---|
| 1 | 659 | 11,145 | 16.9× | yes | 11.3 |
| 2 | 910 | 22,011 | 24.2× | yes | 22.6 |
| 4 | 1,412 | 43,744 | 31.0× | yes | 45.9 |
| 6 | 1,914 | 65,476 | 34.2× | yes | 67.0 |
| 7 | 2,165 | 76,342 | 35.3× | **no** | 90.3 |
| 10 | 2,918 | 108,940 | 37.3× | **no** | 115.1 |

"Old" sizes are the same tx shape in the original format, using a typical 71-byte DER signature.

## Chosen limits (and why)

| Limit | Value | Reasoning |
|---|---|---|
| `MAX_TX_BYTES` (`transaction.ts`) | 64 KiB | Fits **6 inputs** (65,476 B). That covers normal payments; a wallet holding many small UTXOs must consolidate first. Enforced in `validateTransaction`, so it binds the pool **and** mined blocks. |
| `MAX_BLOCK_BYTES` (`blockchain.ts`) | 1 MiB | 94 typical txs, ~1.1 s to validate on a laptop: safely under the 10 s block interval. |
| `MAX_POOL_BYTES` (`transactionPool.ts`) | 4 MiB | About 4 blocks of waiting payments; equal to `MAX_BATCH_BYTES`, so the whole pool fits in one gossip message. A full pool refuses new txs (no fees, so nothing to rank for eviction). `/mineBlock` fills each block within `MAX_BLOCK_BYTES`, oldest first. |
| `MAX_P2P_MESSAGE_BYTES` (`p2p.ts`, ws `maxPayload`) | 16 MiB | Hard cap on any incoming message; bigger ones close the connection (code 1009). |
| `MAX_BATCH_BYTES` (`p2p.ts`) | 4 MiB | Payload budget of one `RESPONSE_BLOCKS` or `RESPONSE_TRANSACTION_POOL`: above `MAX_BLOCK_BYTES` (a batch always carries a whole block), well under the message cap (room for JSON escaping). The chain syncs in batches, so its size is unbounded. |

Larger values make DoS cheaper; smaller values make the 6-input ceiling hurt. A binary encoding instead of hex
JSON would halve every size here. It's an obvious next step, but out of scope.

## Design rationale

- **Hybrid AND, not OR.** A forger must break secp256k1 **and** ML-DSA-65. ECDSA guards against an undiscovered
  classical break of young lattice crypto (or a bug in an unaudited JS library); ML-DSA guards against Shor.
- **Address = version ‖ SHA3-256(version ‖ ecPub ‖ pqPub).** Outputs reveal no public key, so Shor has nothing to
  work on until the owner spends. Inputs carry both keys (like Bitcoin's P2PKH), and the verifier checks that they
  hash to the address before checking signatures.
- **Version byte** (`01` = hybrid). It picks the verifier (`verifyWitness`), so a second scheme can be added later
  without moving old coins. It is hashed as well as prefixed (domain separation). Outputs to unknown versions are
  refused, so they can't burn coins; the price is that adding a version is a hard fork.
- **One 32-byte seed** derives both key pairs: a single secret to back up.
- **Fees** (#42): outputs may pay less than inputs; the coinbase claims exactly reward + fees. Pool policy: a minimum
  (`MIN_RELAY_FEE`, default 0), eviction of the lowest fee per byte when full, miners pick the highest fee per byte.
  Whole-coin fees are coarse (1 coin = 2% of a block reward) but make spam cost something.
- **Domain-separated message** (`"naivecoin-pq-v1|" ‖ txId`): signatures can't be replayed into another protocol
  that signs raw 32-byte hashes with the same keys.
- **Strict decoding:** exact lengths for all four fields, and any decode error returns `false`. Validation never
  throws on peer input. Tested for ±1 byte, non-hex, odd length and wrong JS types on every field.
- **Tx id unchanged:** same SHA-256 rule as before, witnesses excluded, so signature malleability can't change an
  id. A test pins the old genesis id to prove the crypto-js → noble swap is byte-identical.
- **Coinbase:** keeps its special path. It must have `witness = null`.

## Upstream naivecoin bugs found and fixed

These came from the original naivecoin, not from the post-quantum change. Each fix has a test that fails if the fix is reverted
(the whole-pool bug only became visible once blocks had a size limit):

| Bug | Impact | Fix |
|---|---|---|
| Output amounts only had to be `typeof 'number'` | A validly signed tx with 50 in and `[+1000 to self, −950 to anyone]` out minted 950 coins | Amounts must be positive |
| Amounts were floats | `50 + 3e-15 === 50`: a 50-coin input could pay 50 plus any number of 3e-15 outputs, minting coins and spamming the UTXO set | Amounts must be safe integers in the smallest unit (`Number.isSafeInteger`); the wallet refuses anything else |
| `hasValidHash` logged "difficulty not satisfied" but returned `true` | Blocks needed no proof of work | Return `false`; difficulty must be an integer in [0, 256] and nonce a non-negative integer |
| Block hash concatenated the tx array (`"[object Object]"`) | A relaying peer could swap the coinbase to itself, or replace txs, without changing hash or PoW | Header includes SHA-256 of the JSON tx list (witnesses included), computed once per mining attempt |
| Blocks chose their own difficulty | Claim difficulty 0 and collect a 50-coin coinbase per hash | Difficulty must equal `getDifficulty()` of the chain before the block |
| Difficulty adjustment could return −1 | After slow blocks at difficulty 0, `'0'.repeat(-1)` threw and the node could no longer mine | Clamp at 0 |
| `getDifficulty` indexed its argument with the global chain length | Wrong difficulty for any chain but the node's own (needed by the fix above) | Use the argument's length |
| Non-coinbase txs with no inputs were valid | Unlimited free junk txs in every pool and block | At least one input required |
| `/mineBlock` took the whole pool; the pool had no limit | With hybrid txs and `MAX_BLOCK_BYTES`, a pool of ~95 payments made every mined block invalid: mining stopped, and the pool never drained | Fill blocks within `MAX_BLOCK_BYTES`; `MAX_POOL_BYTES` |
| Each accepted gossip tx re-broadcast the whole pool | Quadratic traffic: ~1.5 GB per peer for a full pool | Broadcast once per received batch |
| Timestamps only had to be within 60 s of the parent | A miner could drift timestamps backwards block by block and skew difficulty | Median time past of 11 blocks (#43) |
| Duplicate inputs were only checked per block | The pool accepted a tx spending one UTXO twice; `/mineBlock` then built invalid blocks forever, on every node it was gossiped to | Reject duplicate inputs in `isValidTransactionStructure` |
| The unauthenticated HTTP API listened on every interface | Anyone on the network could spend the node's coins (`/sendTransaction`) or stop it (`/stop`) | Listen on `127.0.0.1` by default; `HTTP_HOST` opts in |
| A chain switch dropped the abandoned blocks' transactions | A payment mined on the losing side of a race vanished | Re-offer them to the pool after the switch (#41) |
| HTTP API status codes | Unknown blocks/transactions and missing `data` answered 200; a bad `/addPeer` URL answered 500 with an HTML stack trace (local paths) | 404/400 with plain messages; the error handler runs after the routes |

The block hash is no longer identical to upstream's output, by design. The tx id rule is still unchanged.

Upstream also synced the **whole chain in one WebSocket message**, so once the chain's JSON passed 16 MiB
(~17 full hybrid blocks) no new node could join and forks could not be resolved. That's replaced by paginated
sync (issue #1), described next.

## P2P chain sync (paginated)

| Message | Data | Purpose |
|---|---|---|
| `HELLO` (7) | `{protocol, genesis, nodeId, url?}` | Handshake, first in both directions; nothing else is processed before it. Wrong protocol or genesis, or our own node id: disconnect (#35) |
| `QUERY_PEERS` (8) / `RESPONSE_PEERS` (9) | — / `string[]` | Peer exchange: up to 32 dialable `ws://` URLs (#36) |
| `QUERY_LATEST` (0) | — | Ask for the peer's tip |
| `RESPONSE_BLOCKCHAIN` (2) | `[latestBlock]` | Announce a tip (exactly one block) |
| `QUERY_BLOCKS` (5) | `{"from": n}` or `{"locator": [{index, hash}, …]}` | Ask for blocks from index `n`, or from just after the last block in common (#27) |
| `RESPONSE_BLOCKS` (6) | `[block n, n+1, …]` | As many blocks as fit in `MAX_BATCH_BYTES`, at least one; empty if nothing to send |
| `QUERY_TRANSACTION_POOL` (3) / `RESPONSE_TRANSACTION_POOL` (4) | — / `Transaction[]` | Pool gossip, capped at `MAX_BATCH_BYTES` |

Type 1 (`QUERY_ALL`, whole chain) is gone, and receivers drop it as unknown.

When a peer announces a tip that doesn't extend ours, the node downloads that peer's chain batch by batch,
starting at the fork point:

0. The first `QUERY_BLOCKS` carries a **block locator**: our blocks from the tip backwards, the last 10 one by
   one, then exponentially sparser, ending at genesis (about 10 + log₂(height) entries, at most 128 accepted). The
   peer answers from just after the first entry it also holds. Our own blocks up to there become the prefix of
   the download. A fresh node's locator is just genesis.

1. Each block is checked **as it arrives** against the downloaded prefix: contiguous index, linked
   `previousHash`, size, timestamp, hash matches contents, PoW meets the difficulty the prefix requires. These
   checks are cheap. They stop a peer from streaming endless junk: every block costs real work, and timestamps
   can't run ahead of the clock.
2. When the download reaches the announced height, `replaceChain` checks the candidate is heavier, rewinds our UTXO
   set to the fork point with per-block undo data (the outputs each block spent), and fully validates only the blocks
   after the fork (#40).
3. An invalid block aborts the sync with that peer. Unsolicited, stale or out-of-order batches are ignored. A new
   announcement from the peer resumes a stalled download by re-requesting the next batch.

Measured (`test/integration/sync.test.ts`): a fresh node syncs a 53-block, 18.2 MB chain (over the 16 MiB message
cap) in 5 batches. With batches large enough to hold the whole chain (the old behavior), the same test fails
with the connection closed.

Measured (`test/integration/fork.test.ts`): a peer serving a fork 2 blocks below the node's tip is answered with
one batch holding only the blocks after the fork point.

Trade-offs, kept for simplicity: undo data lives in memory and is rebuilt by validating the stored chain on start.
Downloads run one batch at a time per peer, and the downloaded chain is held in memory, like the node's own chain.

## Cold addresses (SLH-DSA-SHA2-128s, address version 02)

Measured in one run of `scripts/measure.ts` (times vary between runs; compare within a run):

| | hot (hybrid, `01`) | cold (SLH-DSA, `02`) |
|---|---|---|
| 1-in/2-out tx | 11,145 B | 16,185 B |
| each extra input | ~10,870 B | ~15,900 B |
| inputs within `MAX_TX_BYTES` | 6 | 4 (63,904 B; 5 = 79,810 B) |
| payments per 1 MiB block | 94 | 64 |
| sign one input | 7.8 ms | 1,760 ms (keygen ~205 ms of it) |
| verify one input | 3.6 ms | 2.2 ms |

Parameter set chosen from SHA2-128s / SHA2-128f / SHAKE-128s: 128s has the smallest signatures (7,856 B vs 17,088 B
for 128f) and its slow signing doesn't matter for coins that rarely move; the SHAKE variant was ~6x slower in
`@noble/post-quantum` 0.7.1. NIST category 1 (ML-DSA-65: category 3). Keys derive from the wallet seed:
`keygen(SHAKE-256(seed ‖ "slh-dsa", 48 bytes))`. No ECDSA half: it would only guard against a SHA-256 break, which
would sink the whole chain anyway.

## Browser wallet

Served by the node at `/wallet/` (same origin as the API, so the API needs no CORS and no other site can drive it).
The page imports the node's compiled `crypto.ts` and the noble libraries through an import map, with no bundler. It
keeps the seed in local storage, builds and signs transactions itself, and posts only the signed transaction
(`POST /transaction`). `getTransactionId` moved into `crypto.ts` so both sides share one id rule. All inputs spend
one address, so a single signature serves every input: one SLH-DSA signature for a multi-input cold payment.

## Library status

`@noble/curves` is independently audited (Trail of Bits at 2.3.0, Aug 2026; Cure53 earlier) and so is
`@noble/hashes` (Cure53 at 1.0.0, Jan 2022, scope includes SHA-2 and SHA-3). **`@noble/post-quantum` has not been independently
audited** (self-audit at 0.6.1, April 2026, per its README) and does not claim constant-time execution. That's
acceptable for a learning project, not for real value.
