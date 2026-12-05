# Naivecoin-pq

[![CI](https://github.com/polkastats/naivecoin-pq/actions/workflows/ci.yml/badge.svg)](https://github.com/polkastats/naivecoin-pq/actions/workflows/ci.yml)

[Naivecoin](https://lhartikk.github.io/) with **quantum- and classical-resistant transaction signatures**:
every input carries a hybrid **secp256k1 ECDSA + ML-DSA-65 (FIPS 204)** signature, and both must verify.
Still a toy, kept as simple as possible.

**📖 Tutorial: [polkastats.github.io/naivecoin-pq](https://polkastats.github.io/naivecoin-pq/)**: the full life cycle of the
chain, chapter by chapter, and what migrating it to hybrid post-quantum signatures taught us. Sources in [docs/](docs/).

- **Address** = `hex(01 ‖ SHA3-256(01 ‖ ecPub33 ‖ pqPub1952))` (66 hex characters). The version byte `01` names
  the scheme (hybrid ECDSA + ML-DSA-65), so others can be added later. Public keys stay hidden until you spend.
- **Cold addresses** (version `02`): `hex(02 ‖ SHA3-256(02 ‖ slhPub))`, spent with one SLH-DSA-SHA2-128s (FIPS 205)
  signature: hash-only security for coins that rarely move (7,856-byte signatures, ~1–2 s to sign).
  `GET /address` and `/balance` report `coldAddress` / `coldBalance`; spend with `"from": "cold"`.
- **Browser wallet** at `http://localhost:3001/wallet/`: the seed, keys and signing stay in the browser; the
  node only receives signed transactions (`POST /transaction`). Plain HTML + one ES module, no build step.
- **Block explorer** at `/explorer/` (latest blocks, blocks, transactions, addresses, search), on the public API too.
  `GET /info` sums up the chain; `GET /blocks?from=&limit=` pages through it (at most 100 blocks; the public API
  serves only pages).
- **Inputs** carry `witness: {ecPub, pqPub, ecSig, pqSig}`, like Bitcoin's P2PKH.
- **Wallet** = one 32-byte seed (hex) in `node/wallet/seed` (or the path in `SEED_FILE`); both key pairs derive from it.
- New genesis block: this chain is incompatible with the original naivecoin.

Costs: each input is ~10.9 KB of JSON instead of ~0.25 KB, so a 1 MiB block holds 94 txs instead of ~1,588.
See [docs/results.md](docs/results.md) for measurements and [docs/threat-model.md](docs/threat-model.md) for the threat model.

> **Library status:** `@noble/curves` and `@noble/hashes` are independently audited. `@noble/post-quantum` 0.7.1
> is **not independently audited** (self-audit at 0.6.1, April 2026) and does not claim constant-time execution.
> That's fine for learning, not for real value.

## Run

Requires Node 22+.

```
npm install
npm start                      # HTTP on 3001, P2P on 6001
npm test                       # unit tests
npm run test:integration       # local nodes: mine, send, sync, reject tampered/oversized input,
                               # mine a >4 MiB pool across blocks, resolve a fork from the
                               # fork point, and sync a >16 MiB chain
                               # in batches (slow: ~1-2 min)
npm run test:browser           # headless Chrome/Edge drives the browser wallet (CHROME_PATH)
npm run check:docs             # tutorial: every internal link and anchor resolves
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all five on Node 22 and 24 for every pull request
and every push to `master`. `master` is protected: a pull request merges only when both CI jobs pass and it is up
to date with `master`, and nobody (admins included) can push to `master` directly.

Environment: `HTTP_PORT`, `HTTP_HOST` (default `127.0.0.1`: the API is unauthenticated, so only this machine
may call it), `P2P_PORT`, `SEED_FILE`, `DATA_DIR` (default `node/data`: the chain, one block per JSON line; each
node needs its own), `MINE=1` (mine continuously), `P2P_URL` (this node's dialable P2P address, sent in the
handshake), `BAN_SECONDS` (how long a misbehaving peer's IP is banned, default 3600), `PEERS` (comma-separated bootstrap `ws://` URLs; known peers are remembered in `DATA_DIR/peers.json`). A second local node:

```
HTTP_PORT=3002 P2P_PORT=6002 SEED_FILE=node/wallet/seed2 DATA_DIR=node/data2 npm start
```

## API

These are the **admin** API routes (loopback only). `PUBLIC_HTTP_PORT` (and `PUBLIC_HTTP_HOST`, default `0.0.0.0`)
adds a **public** API for everyone: `/block/:hash`, `/transaction/:id`, `/address/:address`, `/transactionPool`,
`POST /transaction`, the faucet and the browser wallet, nothing that spends, mines or reconfigures the node.
`MIN_RELAY_FEE` (default 0) is the smallest fee the pool accepts; `/sendTransaction` takes an optional `"fee"`, and the
pool evicts, and miners prefer, the highest fee per byte. `FAUCET_AMOUNT` turns on a testnet faucet (`POST /faucet {"address"}`, one payout per address and per client every
`FAUCET_INTERVAL` seconds, default 3600); the browser wallet then shows a "Get test coins" button.

##### Get blockchain
```
curl http://localhost:3001/blocks
```

##### Mine a block
```
curl -X POST http://localhost:3001/mineBlock
```

##### Get this node's address
```
curl http://localhost:3001/address
```

##### Send transaction
```
curl -H "Content-type: application/json" --data '{"address": "<66-hex address>", "amount" : 35}' http://localhost:3001/sendTransaction
```

##### Query transaction pool
```
curl http://localhost:3001/transactionPool
```

##### Mine transaction
```
curl -H "Content-type: application/json" --data '{"address": "<66-hex address>", "amount" : 35}' http://localhost:3001/mineTransaction
```

##### Get balance
```
curl http://localhost:3001/balance
```

##### Query information about a specific address
```
curl http://localhost:3001/address/<66-hex address>
```

##### Add peer
```
curl -H "Content-type:application/json" --data '{"peer" : "ws://localhost:6001"}' http://localhost:3001/addPeer
```

##### Query connected peers
```
curl http://localhost:3001/peers
```

## Limits

| | Value | Where |
|---|---|---|
| Max tx size (JSON) | 64 KiB (up to 6 inputs) | `MAX_TX_BYTES`, `src/transaction.ts` |
| Max block size (JSON) | 1 MiB | `MAX_BLOCK_BYTES`, `src/blockchain.ts` |
| Max P2P message | 16 MiB | `MAX_P2P_MESSAGE_BYTES`, `src/p2p.ts` |
| Max blocks / pool txs per P2P response | 4 MiB of JSON | `MAX_BATCH_BYTES`, `src/p2p.ts` |
| Max pool size | 4 MiB of JSON (~4 blocks) | `MAX_POOL_BYTES`, `src/transactionPool.ts` |

Chains of any size sync in batches (`QUERY_BLOCKS` / `RESPONSE_BLOCKS`): see
[P2P chain sync](docs/results.md#p2p-chain-sync-paginated).
