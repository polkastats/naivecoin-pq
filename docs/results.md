# Results — what hybrid post-quantum signatures cost

Measured with `npx tsx scripts/measure.ts` on an Intel Core i7-1365U laptop (12 threads, used single-threaded),
Node 22.14, `@noble/post-quantum` 0.7.1, `@noble/curves` 2.4.0. Times are means; medians of three runs are shown
(run-to-run spread was under 15%). Sizes are exact: they are the bytes of the binary encoding (protocol v2, #66) that go
over the wire, into blocks and onto disk. Until then they were JSON with hex strings; the tables show both where it
helps.

## Headline

| | Original naivecoin | naivecoin-pq (hybrid) | Change |
|---|---|---|---|
| 1-input, 2-output tx | 659 B | 5,485 B (hex JSON: 11,145) | **8.3×** |
| Each extra input | 251 B | 5,395 B (hex JSON: 10,866) | **21×** |
| Txs per 1 MiB block (1-in/2-out) | ~1,588 | **191** (hex JSON: 94) | **8.3× fewer** |
| Throughput at 10 s blocks | ~159 tx/s | **~19 tx/s** | 8.3× lower |
| Verify one input | 5.9 ms (ECDSA) | 11.5 ms (ECDSA + ML-DSA) | ~2× |
| Validate a full block | ~9.4 s (est., 1,588 × ECDSA) | **~2.2 s** (191 × 11.5 ms) | faster per block |

**The lesson: size, not CPU, is the binding constraint.** Verification per input only doubles, but each input
gets ~21× bigger, so far fewer fit in a block. Verification cost *per byte* actually drops by ~11× (ML-DSA is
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

Byte budget of one input: ML-DSA public key 1,952 + signature 3,309 + ECDSA compressed key 33 + compact signature
64 = **5,358 B** of witness, plus txOutId 32 + txOutIndex 4 + witness type 1 = **5,395 B per input**. Hex in JSON
(protocol v1) doubled the witness, plus field names: 10,866 B per input. An output is 41 bytes (33-byte address,
8-byte amount); a coinbase transaction 86 bytes (296 as hex JSON).

| inputs | old JSON bytes | binary bytes | growth | fits `MAX_TX_BYTES` | hex JSON bytes (v1) | validate ms |
|---|---|---|---|---|---|---|
| 1 | 659 | 5,485 | 8.3× | yes | 11,145 | 11.3 |
| 2 | 910 | 10,880 | 12.0× | yes | 22,011 | 22.6 |
| 4 | 1,412 | 21,670 | 15.3× | yes | 43,744 | 45.9 |
| 6 | 1,914 | 32,460 | 17.0× | yes | 65,476 | 67.0 |
| 10 | 2,918 | 54,040 | 18.5× | yes | 108,940 | 115.1 |
| 12 | 3,422 | 64,830 | 18.9× | yes | 130,672 | ~140 |
| 13 | 3,674 | 70,225 | 19.1× | **no** | 141,538 | ~150 |

"Old" sizes are the same tx shape in the original format, using a typical 71-byte DER signature. Validation time
doesn't depend on the encoding: it's signature checks, about 11 ms per input (12 and 13 inputs extrapolated).

## Binary encoding (#66)

`src/encoding.ts` is the one canonical form of transactions and blocks: block hashes commit to it, size limits and
fee rates count it, P2P messages 2, 4, 6 and 11 carry it (binary WebSocket frames; small control messages stay JSON), and
the chain file `blocks.bin` stores it. The HTTP API stays JSON with hex; a JSON transaction is encoded and decoded
before it enters the pool, so fields the encoding lacks are dropped.

```
transaction = u32 nIn | nIn x input | u32 nOut | nOut x output
input       = txOutId 32 | txOutIndex u32 | witness type u8 | witness
witness     = 0: nothing (coinbase) | 1: ecPub 33, pqPub 1952, ecSig 64, pqSig 3309 | 2: slhPub 32, slhSig 7856
output      = address 33 | amount u64
block       = index u32 | previousHash 32 | timestamp u64 | difficulty u32 | nonce u64 | u32 nTx | nTx x transaction
header      = index u32 | previousHash 32 | timestamp u64 | SHA-256(encoded txs) 32 | difficulty u32 | nonce u64
block hash  = SHA-256(header)
```

- **Canonical:** fixed-width big-endian integers (no varints, so no non-minimal spellings), field sizes implied by the
  witness type (no length prefixes), no trailing bytes, lowercase hex at the JSON boundary. A property test corrupts
  encodings at random: every result fails to decode or re-encodes to the same bytes.
- **Derived values aren't encoded:** the tx id (same rule as before) and the block hash are recomputed on decode, so a
  peer can't send a hash that lies about a block's contents.
- **The coinbase spends the null outpoint** (32 zero bytes, as in Bitcoin) and genesis has a zero `previousHash`:
  fixed-width fields have no empty string.
- **A hard fork:** new genesis, `PROTOCOL_VERSION` 2. Addresses and seeds are unchanged; the chain restarted.
- **Cost:** encoding a 1-in/2-out transaction takes ~45 µs, about 3× `JSON.stringify` (same run; ~150 µs vs ~45 µs in
  a slower run), small next to 6–16 ms of signature checks per input. The pool used to re-measure transactions on
  every sort comparison (quadratic); it now measures each once.
- **Not done:** a Merkle tree, segregated witness storage, compression.

## Chosen limits (and why)

| Limit | Value | Reasoning |
|---|---|---|
All sizes are binary bytes.

| Limit | Value | Reasoning |
|---|---|---|
| `MAX_TX_BYTES` (`transaction.ts`) | 64 KiB | Fits **12 inputs** (64,830 B; 6 when it counted hex JSON). That covers normal payments; a wallet holding many small UTXOs must consolidate first, which the wallets do past 8 hot coins (#128). Enforced in `validateTransaction`, so it binds the pool **and** mined blocks. |
| `MAX_BLOCK_BYTES` (`blockchain.ts`) | 1 MiB | 191 typical txs (1,047,781 B), ~2.2 s to validate on a laptop (191 × 11.5 ms; measured 1.1–3.1 s depending on the laptop's power state): safely under the 10 s block interval. |
| `POOL_EXPIRY_MS` (`transactionPool.ts`) | 1 hour | A transaction waits at most this long, then is dropped and its coins are free again; before, one that no miner took waited forever (#83). A waiting transaction can also be replaced by one spending the same coins with at least its fee plus max(1, `MIN_RELAY_FEE`). |
| `MAX_POOL_BYTES` (`transactionPool.ts`) | 4 MiB | About 4 blocks (~770 payments) waiting; equal to `MAX_BATCH_BYTES`, so the whole pool fits in one message to a peer that asks. A full pool evicts what pays the least per byte, or refuses. `/mineBlock` fills each block within `MAX_BLOCK_BYTES`, highest fee per byte first. |
| `MAX_P2P_MESSAGE_BYTES` (`p2p.ts`, ws `maxPayload`) | 5 MiB | Hard cap on any incoming message: the biggest batch plus headroom (16 MiB with JSON, for escaping). Bigger ones close the connection (code 1009). |
| `MAX_BATCH_BYTES` (`p2p.ts`) | 4 MiB | Budget of one `RESPONSE_BLOCKS` or `RESPONSE_TRANSACTION_POOL`: above `MAX_BLOCK_BYTES` (a batch always carries a whole block). The chain syncs in batches, so its size is unbounded. |

Larger values make DoS cheaper; smaller values make the input ceiling hurt. The binary encoding halved every size, and
the limits were kept: capacity doubled and so did full-block validation time, still a fifth of the block interval.
Halving the limits would have kept capacity and halved bandwidth and disk instead.

## Design rationale

- **Hybrid AND, not OR.** A forger must break secp256k1 **and** ML-DSA-65. ECDSA guards against an undiscovered
  classical break of young lattice crypto (or a bug in an unaudited JS library); ML-DSA guards against Shor.
- **Address = version ‖ SHA3-256(version ‖ ecPub ‖ pqPub).** Outputs reveal no public key, so Shor has nothing to
  work on until the owner spends. Inputs carry both keys (like Bitcoin's P2PKH), and the verifier checks that they
  hash to the address before checking signatures.
- **Version byte** (`01` = hybrid, `02` = SLH-DSA cold, below). It picks the verifier
  (`verifyWitness`), so a scheme can be added without moving old coins. It is hashed as well as prefixed (domain separation). Outputs to unknown versions are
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
- **Coinbase:** keeps its special path. It must have `witness = null` and spend the null outpoint.
- **Binary encoding:** one canonical byte form for everything hashed or measured; see above.
- **Slow-block relief** (#86, protocol 6): a block whose timestamp is 2 minutes or more after its parent's needs 1 bit
  less, one more per doubling of the gap, for that block only (the next one is held to the base again). Simulated
  (medians of 400 runs): after a 100× drop in hash power the next 10 blocks take 58 min instead of 2.6 h; after a
  1000× drop, 3.1 h instead of 27 h. A miner can fake at most 60 s of a gap (the future-timestamp limit), so claiming
  relief takes 60 s of real silence and gains 1 bit on one block.
- **Difficulty retarget** (#68, protocol 3): every 10 blocks, in proportion to the timing error as in Bitcoin, in whole
  bits (each doubles the work): log2(expected / taken) rounded toward zero, clamped to ±2 (Bitcoin's 4×), never
  below 0. Integer arithmetic only, since `Math.log2` may differ between engines. Upstream moved one bit at most, so a
  new chain spent ~210 near-instant blocks climbing to difficulty 21 (measured on the testnet); now ~110.

## Upstream naivecoin bugs found and fixed

These came from the original naivecoin, not from the post-quantum change. Each fix has a test that fails if the fix is reverted
(the whole-pool bug only became visible once blocks had a size limit):

| Bug | Impact | Fix |
|---|---|---|
| Output amounts only had to be `typeof 'number'` | A validly signed tx with 50 in and `[+1000 to self, −950 to anyone]` out minted 950 coins | Amounts must be positive |
| Amounts were floats | `50 + 3e-15 === 50`: a 50-coin input could pay 50 plus any number of 3e-15 outputs, minting coins and spamming the UTXO set | Amounts must be safe integers in the smallest unit (`Number.isSafeInteger`); the wallet refuses anything else |
| `hasValidHash` logged "difficulty not satisfied" but returned `true` | Blocks needed no proof of work | Return `false`; difficulty must be an integer in [0, 256] and nonce a non-negative integer |
| Block hash concatenated the tx array (`"[object Object]"`) | A relaying peer could swap the coinbase to itself, or replace txs, without changing hash or PoW | Header includes SHA-256 of the tx list (witnesses included), computed once per mining attempt; since #66 a binary header over the binary encoding |
| Blocks chose their own difficulty | Claim difficulty 0 and collect a 50-coin coinbase per hash | Difficulty must equal `getDifficulty()` of the chain before the block |
| Difficulty adjustment could return −1 | After slow blocks at difficulty 0, `'0'.repeat(-1)` threw and the node could no longer mine | Clamp at 0 |
| `getDifficulty` indexed its argument with the global chain length | Wrong difficulty for any chain but the node's own (needed by the fix above) | Use the argument's length |
| Non-coinbase txs with no inputs were valid | Unlimited free junk txs in every pool and block | At least one input required |
| `/mineBlock` took the whole pool; the pool had no limit | With hybrid txs and `MAX_BLOCK_BYTES`, a pool of ~95 payments made every mined block invalid: mining stopped, and the pool never drained | Fill blocks within `MAX_BLOCK_BYTES`; `MAX_POOL_BYTES` |
| Sync started only for a higher block number, though the heaviest chain wins | A heavier chain with fewer blocks was never requested: partitions could stay split | Announcements carry the chain's total work; sync when it beats ours (#80, protocol 4) |
| Each accepted gossip tx re-broadcast the whole pool | Quadratic traffic: ~1.5 GB per peer for a full pool | Relay only the transactions new to us (#78) |
| `getUnspentTxOuts()` deep-copied the UTXO set; inputs were found by scanning it | Every relayed tx cost a copy: 73 ms at 20,000 unspent outputs, 323 ms at 100,000 | Hand out the set itself (frozen: it is never changed in place); an outpoint index per set (#78) |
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
| `HELLO` (7) | `{protocol, genesis, nodeId, time, url?}` | Handshake, first in both directions; nothing else is processed before it. Wrong protocol or genesis, or our own node id: disconnect (#35) |
| `QUERY_PEERS` (8) / `RESPONSE_PEERS` (9) | — / `string[]` | Peer exchange: up to 32 dialable `ws://` URLs (#36) |
| `QUERY_LATEST` (0) | — | Ask for the peer's tip |
| `RESPONSE_BLOCKCHAIN` (2) | binary: our chain's total work, then `[latestBlock]` | Announce a tip and the work behind it (#80) |
| `QUERY_HEADERS` (10) | `{"from": n}` or `{"locator": [{index, hash}, …]}` | Ask for headers from index `n`, or from just after the last block in common (#74) |
| `RESPONSE_HEADERS` (11) | binary: up to 2,000 88-byte headers | Headers only, checked before any block is asked for |
| `QUERY_BLOCKS` (5) | `{"from": n}` or `{"locator": [{index, hash}, …]}` | Ask for blocks from index `n`, or from just after the last block in common (#27) |
| `RESPONSE_BLOCKS` (6) | binary: `[block n, n+1, …]` | As many blocks as fit in `MAX_BATCH_BYTES`, at least one; empty if nothing to send |
| `QUERY_TRANSACTION_POOL` (3) / `RESPONSE_TRANSACTION_POOL` (4) | — / binary: `Transaction[]` | Pool gossip, capped at `MAX_BATCH_BYTES` |

Type 1 (`QUERY_ALL`, whole chain) is gone, and receivers drop it as unknown. "Binary" messages are binary WebSocket
frames: the type byte, then a u32 count and the encoded blocks, transactions or headers (an announcement: the work,
then one block). The others are JSON text frames.

When a peer announces more total work than our chain has, the node downloads that peer's chain, headers first,
starting at the fork point:

0. The first `QUERY_HEADERS` carries a **block locator**: our blocks from the tip backwards, the last 10 one by
   one, then exponentially sparser, ending at genesis (about 10 + log₂(height) entries, at most 128 accepted). The
   peer answers from just after the first entry it also holds; the blocks are then asked for by index (`QUERY_BLOCKS`). Our own blocks up to there become the prefix of
   the download. A fresh node's locator is just genesis.

1. Each block is checked **as it arrives** against the downloaded prefix: contiguous index, linked
   `previousHash`, size, timestamp, hash matches contents, PoW meets the difficulty the prefix requires. These
   checks are cheap. They stop a peer from streaming endless junk: every block costs real work, and timestamps
   can't run ahead of the clock.
2. Headers first (protocol 5, #74): the peer's 88-byte headers are checked as they stream in, keeping only the last
   11, and blocks are requested only if the headers carry more work than our chain (the peer announces its work,
   protocol 4, #80). A chain that extends ours is added block by block, nothing held; for a fork,
   `replaceChain` checks the candidate is heavier, rewinds our UTXO
   set to the fork point with per-block undo data (the outputs each block spent), and fully validates only the blocks
   after the fork (#40).
3. An invalid block aborts the sync with that peer. Unsolicited, stale or out-of-order batches are ignored. A new
   announcement from the peer resumes a stalled download by re-requesting the next batch.

Measured (`test/integration/sync.test.ts`): a fresh node syncs a 42-block, 6.5 MB chain (over the 5 MiB message
cap) in 2 batches. (With hex JSON: 53 blocks, 18.2 MB, over the then 16 MiB cap, in 5 batches.) With batches large
enough to hold the whole chain (the old behavior), the same test fails with the connection closed.

Measured (`test/integration/fork.test.ts`): a peer serving a fork 2 blocks below the node's tip is answered with
one batch holding only the blocks after the fork point.

Measured (#79), validating a whole chain as on start (coinbase-only blocks 6 s apart, `isValidChain`):

| Blocks | Before (a chain copy and a new UTXO set and index per block) | After (one Map, 11-block window) |
|---|---|---|
| 4,900 | 13.7 s | 0.39 s |
| 9,800 | 72.4 s | 0.56 s |
| 14,700 | 164.5 s | 0.76 s |

Trade-offs, kept for simplicity: undo data lives in memory and is rebuilt by validating the stored chain on start.
Downloads run one batch at a time per peer, and the downloaded chain is held in memory, like the node's own chain.

## Cold addresses (SLH-DSA-SHA2-128s, address version 02)

Measured in one run of `scripts/measure.ts` (times vary between runs; compare within a run):

| | hot (hybrid, `01`) | cold (SLH-DSA, `02`) |
|---|---|---|
| 1-in/2-out tx | 5,485 B | 8,015 B |
| each extra input | 5,395 B | 7,925 B |
| inputs within `MAX_TX_BYTES` | 12 | 8 (63,490 B; 9 = 71,415 B) |
| payments per 1 MiB block | 191 | 130 |
| sign one input | 7.8 ms | 1,760 ms (keygen ~205 ms of it) |
| verify one input | 3.6 ms | 2.2 ms |

Parameter set chosen from SHA2-128s / SHA2-128f / SHAKE-128s: 128s has the smallest signatures (7,856 B vs 17,088 B
for 128f) and its slow signing doesn't matter for coins that rarely move; the SHAKE variant was ~6x slower in
`@noble/post-quantum` 0.7.1. NIST category 1 (ML-DSA-65: category 3). Keys derive from the wallet seed:
`keygen(SHAKE-256(seed ‖ "slh-dsa", 48 bytes))`. No ECDSA half: it would only guard against a SHA-256 break, which
would sink the whole chain anyway.

## Browser wallet

Served by the node at `/wallet/` (same origin as the API, so the API needs no CORS and no other site can drive it).
The page imports the node's compiled `crypto.ts`, `encoding.ts` (to measure a payment in binary bytes) and `keystore.ts`
(the wallet file), and the noble and `@scure/bip39` libraries through an import map, with no bundler. It keeps an
encrypted wallet file in local storage (scrypt N=2^17 + AES-256-GCM, a password of at least 12 characters, a 24-word
recovery phrase, auto-lock after 10 minutes; #108–#112), builds and signs transactions itself, and posts only the signed transaction
(`POST /transaction`). `getTransactionId` moved into `crypto.ts` so both sides share one id rule. Inputs at one
address share one signature, which matters for cold payments (one SLH-DSA signature per address, not per input).

## Fresh addresses

Each address is paid once (#72): address *i* comes from child seed `SHA3-256(seed ‖ "naivecoin-pq-address" ‖ i)`
(index 0 is the seed itself). Received payments, change and every mined block go to the first address never paid,
by the chain's history or the pool.

| | Cost |
|---|---|
| Derive a hot address (ML-DSA-65 keygen + secp256k1) | ~4 ms |
| Derive a cold address (SLH-DSA-SHA2-128s keygen) | ~0.27 s |
| On chain | Nothing: an output is 41 bytes whether its address is new or reused |
| A miner after N own blocks | N hot addresses; deriving them all again would take ~4 ms × N, so the node caches them next to the seed |
| Restore from the seed | Look addresses up until 5 in a row were never paid (gap limit) |

ML-DSA and SLH-DSA have no public-key derivation, so unlike Bitcoin's BIP 32 there is no xpub: computing the
wallet's addresses needs the seed.

## Library status

`@noble/curves` is independently audited (Trail of Bits at 2.3.0, Aug 2026; Cure53 earlier) and so is
`@noble/hashes` (Cure53 at 1.0.0, Jan 2022, scope includes SHA-2 and SHA-3). **`@noble/post-quantum` has not been independently
audited** (self-audit at 0.6.1, April 2026, per its README) and does not claim constant-time execution. That's
acceptable for a learning project, not for real value. `@scure/bip39`, for the browser wallet's recovery phrase, was
audited by Cure53 at 1.0.0 (January 2022) and self-audited at 2.2.0 (April 2026); it depends only on `@noble/hashes`.
The wallet file uses scrypt from `@noble/hashes` and AES-256-GCM from the browser's WebCrypto.
