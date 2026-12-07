# Threat model — naivecoin-pq

Goal: transaction authorization that survives **both** a quantum attacker (Shor breaks ECDSA)
**and** a classical break of the new post-quantum scheme. Everything else stays a toy.

## Attackers

| Attacker | Capability | In scope? |
|---|---|---|
| Quantum (CRQC) | Runs Shor: recovers a secp256k1 private key from its public key. Runs Grover: square-root speedup on hash preimages / PoW. | Yes |
| Classical cryptanalyst | Finds a break in ML-DSA (young lattice scheme) or exploits a library bug. | Yes |
| Network peer | Sends arbitrary WebSocket messages: malformed JSON or binary frames, huge payloads, tampered txs/blocks/headers, lies about its chain's work. | Yes (DoS + validation) |
| HTTP client | Anyone who reaches the public API: floods it, drains the faucet, asks for huge answers. | Yes (rate limits, budgets, bounded answers) |
| Malicious web page | Uses a visitor's browser against a node on their machine (DNS rebinding). | Yes (`HTTP_ALLOWED_HOSTS`) |
| Majority miner | 51% hash power, reorgs. | No (PoW unchanged) |
| Local attacker | Reads the node's seed file (plain on disk) or the browser's storage, times signing on the same machine. | No (the browser wallet's file is encrypted with a password; the node's seed is not) |

## Components

| Component | Quantum | Classical | Action |
|---|---|---|---|
| ECDSA signatures | **Broken** (Shor) | `elliptic` has had CVEs | **Hybrid ECDSA + ML-DSA-65**, both must verify; move to noble libraries |
| Address = raw public key | Key is exposed as soon as coins are received, before any spend | — | **Address = version ‖ SHA3-256(version ‖ ecPub ‖ pqPub)**; keys revealed only when spending |
| Address reuse | After the first spend, coins still at the address sit behind exposed keys | Links all payments of a wallet | **A fresh address for every payment** (received, change, mined), the first never paid; an address's coins spent together |
| ML-DSA (lattices) | Believed secure, but young | A classical lattice break | Hybrid with ECDSA; for coins that rarely move, **cold addresses** (version `02`, SLH-DSA-SHA2-128s) rest on SHA-256 alone |
| SHA-256 (tx id, block hash, PoW) | Grover leaves ~128-bit preimage security | Fine | Keep |
| PoW | Grover speedup is theoretical (huge circuit depth) | 51% attacks | Keep (out of scope) |
| P2P transport | Data is public, no confidentiality needed | **DoS via oversized / malformed / too many messages** (each input is ~21× bigger now: 5,395 B instead of 251 B) | `maxPayload`, `MAX_TX_BYTES`, `MAX_BLOCK_BYTES`, safe JSON parsing; chain sync headers first (PoW and total work checked on 88-byte headers, only the last 11 kept; blocks only for a chain with more work than ours, a chain extending ours added as it arrives) in batches (`MAX_BATCH_BYTES`); per-peer message rate limit, verification budget counted in inputs (charged only after the cheap checks), invalid mined blocks remembered and penalized, misbehaviour score with IP bans, private addresses from gossip never dialed (unless the node is on a private network); at most 32 address proposals per peer, and addresses that worked never pushed out of a full address book; 4 inbound connections and bans per address group (an IPv4 address or an IPv6 /64), and a full node drops its youngest unproven peer for a newcomer; peers that don't read what we send are dropped past 8 MiB queued; per-client rate limit on the public HTTP API (a client: an IPv4 address or an IPv6 /64); bounded answers (block summaries for lists, 4 MiB pages, the public pool without witnesses); a faucet budget per interval |
| Amounts as JS floats | — | Rounding let a tx create coins (`50 + 3e-15 === 50`) | **Done**: amounts are positive safe integers in the smallest unit |

## Why hybrid, and why AND

- ECDSA alone: dead once a CRQC exists ("harvest now, forge later" against every exposed key).
- ML-DSA alone: standardized in 2024 (FIPS 204), much less cryptanalysis than ECDSA, and the JS
  implementation is not independently audited.
- **ECDSA AND ML-DSA**: an attacker must break *both*. Security is the max of the two, at the cost of
  size (each input ≈ 5.4 KB instead of ≈ 250 B).

## Why hash the address

With address = public key, every received output publishes the key that guards it — a quantum attacker
has unlimited time to run Shor. With address = SHA3-256(keys), the keys appear only in the spending
input; the attacker's window shrinks to "between broadcast and inclusion". Reusing an address after
spending would re-open the window for the ECDSA half (the ML-DSA half would still hold), so the wallet pays each
address only once: payments received, change and mining rewards each go to a fresh address derived from the seed,
and when it spends from an address it spends all of that address's coins if they fit in one transaction.

## Decoding rules (classical robustness)

- Every public key and signature has an exact byte length (ecPub 33, ecSig 64, pqPub 1952, pqSig 3309).
- Any decode error (non-hex, odd length, wrong length) ⇒ invalid. Validation returns `false`; it never throws.
- Signed message = `"naivecoin-pq-v1|" ‖ txId` (domain separation from any other use of the keys).
- The tx id excludes witnesses, so signature malleability cannot change ids.

## Known limitations (accepted)

- `@noble/post-quantum` is not constant-time and not independently audited (self-audit at 0.6.1).
- Browser wallet: the wallet is stored encrypted (scrypt and AES-256-GCM, password of 12+ characters), decrypted only
  in memory while unlocked, and locks itself after 10 minutes. The page is served by the node itself, so a malicious
  node operator could serve a page that steals it; use only a node you run. It works only in a secure context (HTTPS or
  localhost): over plain HTTP from another machine, anyone on the network path could change it. A strict
  Content-Security-Policy keeps injected scripts from running or sending anything elsewhere.
- No P2P authentication or encryption; no HTTP API authentication. Operators who serve others use the separate
  public API (`PUBLIC_HTTP_PORT`), which has no route that spends, mines or reconfigures the node. The API listens on `127.0.0.1` by default
  (`HTTP_HOST` opts in to other interfaces), so only local users can spend the node's coins, and it answers only
  requests addressed to `localhost`, `127.0.0.1` or `::1` (`HTTP_ALLOWED_HOSTS`), so a web page can't reach it through
  DNS rebinding.
- A full disk stops a node from taking new blocks (they are written before they are taken in memory, so the chain and
  the UTXO set never disagree); container logs are capped, and lines any peer can trigger are rate-limited.
- Nodes need clocks within a minute of each other (blocks further ahead are refused). A node whose clock is off can't
  follow the chain or has its blocks refused; it warns its operator, and early blocks cost a peer no points.
- A payer can still pay an address twice (the wallet then spends both coins together). Restoring a wallet from its
  seed finds addresses only up to a gap of 5 never-paid ones in a row. There is no watch-only derivation from a
  public key (no BIP 32 xpub for ML-DSA or SLH-DSA).
