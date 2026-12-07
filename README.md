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
  `GET /address` and `/balance` report `coldAddress` / `coldBalance` (a fresh cold address, the sum over all of
  them); spend with `"from": "cold"`.
- **Browser wallet** (encrypted wallet file, password, 24-word recovery phrase, import and export, auto-lock, accounts, contacts, checksummed addresses, a review before signing, an offer to combine coins before a payment would need more than 12; a side menu, a drawer on phones; the explorer built in) at `http://localhost:3001/wallet/`: the seed, keys and signing stay in the browser; the
  node only receives signed transactions (`POST /transaction`). Plain HTML, a stylesheet and two ES modules (the wallet, the explorer), no build step.
- **Block explorer**, inside the wallet page (latest blocks, blocks, transactions, addresses, search), on the public API
  too, and open without a wallet. Unlocked, it names your own addresses and your contacts', and a transaction shows its
  confirmations. Old `/explorer/` links, and a bare `/`, lead there.
  `GET /info` sums up the chain; `GET /blocks?from=&limit=` pages through it (at most 100 blocks and 4 MiB; the public
  API serves only pages; `&summary=1` for blocks without their transactions). The public `/transactionPool` leaves out
  witnesses.
- **Inputs** carry `witness: {ecPub, pqPub, ecSig, pqSig}`, like Bitcoin's P2PKH.
- **Binary encoding** (`src/encoding.ts`, since protocol v2): blocks and transactions are hashed, measured, sent between
  peers and stored in one canonical binary form (fixed-width fields, no hex). The HTTP API stays JSON with hex.
- **Wallet** = one 32-byte seed (hex) in `node/wallet/seed` (or the path in `SEED_FILE`); every key derives from it.
  **A fresh address for every payment**: address *i* has child seed `SHA3-256(seed ‖ "naivecoin-pq-address" ‖ i)`
  (index 0 = the seed itself), and payments received, change and mined blocks each go to the first address never
  paid, so unspent coins never sit behind public keys a spend has revealed. `GET /address` gives the current one.
- New genesis block: this chain is incompatible with the original naivecoin.

Costs: each input is 5,395 bytes instead of ~0.25 KB, so a 1 MiB block holds 191 payments instead of ~1,588
(94 when blocks were hex JSON).
See [docs/results.md](docs/results.md) for measurements and [docs/threat-model.md](docs/threat-model.md) for the threat model.

> **Library status:** `@noble/curves` and `@noble/hashes` are independently audited. `@noble/post-quantum` 0.7.1
> is **not independently audited** (self-audit at 0.6.1, April 2026) and does not claim constant-time execution.
> `@scure/bip39` 2.4.0 (the browser wallet's recovery phrase) was audited by Cure53 at 1.0.0 (January 2022) and
> self-audited at 2.2.0 (April 2026).
> That's fine for learning, not for real value.

## Run

Requires Node 22+.

```
npm install
npm start                      # HTTP on 3001, P2P on 6001
npm test                       # unit tests
npm run test:integration       # local nodes: mine, send, sync, reject tampered/oversized input,
                               # mine a >4 MiB pool across blocks, resolve a fork from the
                               # fork point, and sync a >5 MiB chain
                               # in batches (slow: a few minutes)
npm run test:browser           # headless Chrome/Edge drives the browser wallet (CHROME_PATH)
npm run check:docs             # tutorial: every internal link and anchor resolves
```

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all five on Node 22 and 24, and builds and smoke-tests
the Docker image (one container, then a three-node compose network), for every pull request and every push to
`master`. `master` is protected: a pull request merges only when the required CI jobs pass and it is up to date with
`master`, and nobody (admins included) can push to `master` directly.

Settings (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `HTTP_PORT` | `3001` | Admin API port |
| `HTTP_HOST` | `127.0.0.1` | Admin API interface. It spends the node's coins: keep it on loopback |
| `HTTP_ALLOWED_HOSTS` | `localhost,127.0.0.1,::1` | Host names the admin API answers for; others get 403, so a web page can't reach it by DNS rebinding (`*`: any) |
| `PUBLIC_HTTP_PORT` | unset | Public API port (wallet, explorer, faucet, reads, transaction submission); off if unset |
| `PUBLIC_HTTP_HOST` | `0.0.0.0` | Public API interface |
| `TRUST_PROXY` | unset | Behind a reverse proxy (for HTTPS): the proxies whose `X-Forwarded-For` to believe (`loopback`, `uniquelocal`, addresses, subnets, or a hop count), so rate limits and the faucet see each client's address instead of the proxy's |
| `P2P_PORT` | `6001` | Port peers connect to (WebSocket) |
| `P2P_URL` | unset | This node's address as others can dial it, e.g. `ws://node.example.org:6001`; sent in the handshake |
| `PEERS` | unset | Bootstrap peers, comma-separated `ws://` URLs; learned peers are kept in `DATA_DIR/peers.json` |
| `SEED_FILE` | `node/wallet/seed` | The wallet seed (created if missing); the only secret |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug` or `trace`, optionally per module: `info,p2p=debug`. `--log-level` on the command line overrides it |
| `DATA_DIR` | `node/data` | The chain (`blocks.bin`) and the peer list; each node needs its own |
| `MINE` | unset | `1`: mine continuously |
| `AUTO_CONSOLIDATE` | unset | `1`: when the node holds more than 8 hot coins, merge up to 12 into one (for miners) |
| `MIN_RELAY_FEE` | `0` | Smallest fee the pool accepts; the node's own payments pay at least this |
| `FAUCET_AMOUNT` | unset | Run a faucet paying this many coins |
| `FAUCET_INTERVAL` | `3600` | Seconds between payouts to one address, or to one client (an IPv4 address or an IPv6 /64) |
| `FAUCET_BUDGET` | `100` | Payouts per `FAUCET_INTERVAL` for all clients together |
| `BAN_SECONDS` | `3600` | How long a misbehaving peer's IP stays banned |

A second local node:

```
HTTP_PORT=3002 P2P_PORT=6002 SEED_FILE=node/wallet/seed2 DATA_DIR=node/data2 npm start
```

## Join the testnet

A node is one container (`Dockerfile`): the chain, the peer list and the wallet seed live in the `/data` volume; P2P
listens on 6001 and the public API on `PUBLIC_HTTP_PORT`; the admin API stays on `127.0.0.1` inside the container.

```
docker build -t naivecoin-pq .

# Join: dial a bootstrap node, tell others where to find you, serve the wallet (and its explorer) on :8080.
docker run -d --name naivecoin -v naivecoin:/data -p 6001:6001 -p 8080:8080 --log-opt max-size=10m --log-opt max-file=3 \
  -e PEERS=ws://<bootstrap-host>:6001 -e P2P_URL=ws://<your-host>:6001 -e PUBLIC_HTTP_PORT=8080 \
  -e MIN_RELAY_FEE=1 naivecoin-pq

# Run a bootstrap node: the same, without PEERS, plus MINE=1 and a faucet.
docker run -d --name bootstrap -v bootstrap:/data -p 6001:6001 -p 8080:8080 --log-opt max-size=10m --log-opt max-file=3 \
  -e P2P_URL=ws://<your-host>:6001 -e PUBLIC_HTTP_PORT=8080 -e MINE=1 -e FAUCET_AMOUNT=10 -e MIN_RELAY_FEE=1 naivecoin-pq

# The admin API, from inside the container (the image has no curl):
docker exec naivecoin node -e "fetch('http://127.0.0.1:3001/balance').then(r => r.text()).then(console.log)"
```

Keep the host's clock in sync (NTP): blocks more than a minute ahead of a node's clock are refused, so a node whose
clock is off by a minute can't follow the chain, or has its blocks refused. Docker Desktop and WSL2 clocks drift after
the machine sleeps. The node warns when its clock differs from a peer's by more than 30 s, and when it refuses an early
block.

Then open `http://<host>:8080/wallet/` (a bare `http://<host>:8080/` leads there too): the wallet, with the explorer in
its menu. `docker compose up --build` starts a local three-node testnet (`docker-compose.yml`): node1 bootstraps,
mines and runs a faucet. Open `http://localhost:8081/wallet/` (8082 and 8083 for the other two nodes).

**Consensus changes** (new rules, a new genesis) are coordinated, not negotiated: the change bumps the handshake's
protocol version or the genesis block, it is announced (an issue in this repository), and every operator updates and
restarts. Nodes on the old version disconnect from new ones with a clear log line instead of forking quietly, and a node
whose stored chain no longer validates sets it aside (`blocks.bin.invalid-*`) and starts again from genesis. The
binary encoding (#66) was such a change: protocol 2 and a new genesis. Addresses and seeds stay the same; only the chain
starts over (an old `blocks.jsonl` is simply ignored). So was the proportional difficulty retarget (#68, protocol 3):
the old chain breaks the new rule, so nodes set it aside and start again from the same genesis. Protocol 4 (#80:
announcements carry the chain's total work, and a node syncs from a peer with more work, not more blocks) and protocol 5
(#74: headers-first sync) changed only messages: the chain carries over, but every node must update. Protocol 6 (#86:
slow-block relief) changed a rule: a stored chain with a 2-minute gap between blocks breaks it and is set aside.

## Logs

One line per event, in the style of geth and Substrate: time, level, module, what happened, then `key=value` details.

```
2026-12-06 12:03:31.006  INFO miner   Mined new block                      number=1 hash=9088bfb1…bd5da7 txs=1 bytes=146 difficulty=0 elapsed=0.0s
2026-12-06 12:03:32.028  INFO txpool  Submitted transaction                id=e6021913…ae8e4e to=01970ae0…6a0f96 amount=7 fee=1 bytes=5485
```

`info` (the default) shows startup, mined and imported blocks, chain switches, peers, sync progress, transactions this
node submitted and a status line every minute. `debug` adds why blocks and transactions were rejected, `trace` every P2P
message. Pick the level at start: `LOG_LEVEL=debug npm start`, or `npm start -- --log-level info,p2p=debug` (modules:
node, chain, miner, tx, txpool, p2p, sync, http, storage, wallet, faucet). Details:
[Reading the logs](https://polkastats.github.io/naivecoin-pq/10-running-and-testing.html#reading-the-logs).

## API

These are the **admin** API routes (loopback only). `PUBLIC_HTTP_PORT` (and `PUBLIC_HTTP_HOST`, default `0.0.0.0`)
adds a **public** API for everyone: `/block/:hash`, `/transaction/:id`, `/address/:address`, `POST /addresses`
(up to 100 addresses: ever paid?, unspent outputs), `/transactionPool`, `POST /transaction`, the faucet and the browser
wallet, nothing that spends, mines or reconfigures the node.
`MIN_RELAY_FEE` (default 0) is the smallest fee the pool accepts; `/sendTransaction` takes an optional `"fee"`, and the
pool evicts, and miners prefer, the highest fee per byte. `FAUCET_AMOUNT` turns on a testnet faucet (`POST /faucet {"address"}`, one payout per address and per client every
`FAUCET_INTERVAL` seconds, default 3600, and `FAUCET_BUDGET` payouts in all, default 100); the browser wallet then shows a "Get test coins" button.

##### Get blockchain
```
curl http://localhost:3001/blocks
```

##### Mine a block
```
curl -X POST http://localhost:3001/mineBlock
```

##### Get this node's address
A fresh one, never paid before; once a payment to it arrives, the next.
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
| Max tx size (binary) | 64 KiB (up to 12 hybrid inputs) | `MAX_TX_BYTES`, `src/transaction.ts` |
| Max block size (binary) | 1 MiB (~191 payments) | `MAX_BLOCK_BYTES`, `src/blockchain.ts` |
| Max P2P message | 5 MiB | `MAX_P2P_MESSAGE_BYTES`, `src/p2p.ts` |
| Max blocks / pool txs per P2P response | 4 MiB (binary) | `MAX_BATCH_BYTES`, `src/p2p.ts` |
| Max pool size | 4 MiB (binary, ~4 blocks) | `MAX_POOL_BYTES`, `src/transactionPool.ts` |

Chains of any size sync headers first (`QUERY_HEADERS` / `RESPONSE_HEADERS`), then the blocks of the chain with the
most work in batches (`QUERY_BLOCKS` / `RESPONSE_BLOCKS`): see
[P2P chain sync](docs/results.md#p2p-chain-sync-paginated).
