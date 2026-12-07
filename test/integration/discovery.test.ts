// Integration: nodes find each other through a bootstrap peer, reconnect after it restarts, and remember peers.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, makeNode, post, rawPeer, startNode, stopNode, TestNode, waitFor } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'naivecoin-pq-discovery-'));
const [A, B, C] = ['A', 'B', 'C'].map((name, i) => makeNode(name, 3141 + i, 6141 + i, dir));
const D = makeNode('D', 3144, 6144, dir); // on a public network: no private PEERS or P2P_URL
const url = (n: TestNode) => `ws://localhost:${n.p2p}`;
A.env = { P2P_URL: url(A) };
B.env = { P2P_URL: url(B), PEERS: url(A) };
C.env = { P2P_URL: url(C), PEERS: url(A) };

after(async () => {
    for (const n of [A, B, C, D]) { await stopNode(n); }
    rmSync(dir, { recursive: true, force: true });
});

const peers = async (n: TestNode) => (await get(n, '/peers')).length;
const knownPeers = (n: TestNode): string[] => {
    const f = join(n.dataDir, 'peers.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
};

test('B and C bootstrap from A, and C finds B through A', { timeout: 60000 }, async () => {
    await startNode(A);
    await startNode(B);
    await waitFor('B connected to A', async () => (await peers(A)) === 1 && (await peers(B)) === 1);
    await startNode(C);
    // C asks A for peers; A knows B's address from B's HELLO; C dials B.
    await waitFor('C connected to A and B', async () => (await peers(C)) === 2 && (await peers(B)) === 2, 20000);
    assert.ok(knownPeers(C).includes(url(B)), 'C remembers B');
    assert.ok(knownPeers(A).includes(url(B)) && knownPeers(A).includes(url(C)), 'A remembers both');

    // A block mined by B reaches C.
    assert.equal((await post(B, '/mineBlock')).status, 200);
    await waitFor('block reaches C', async () => (await get(C, '/blocks')).length === 2);
});

test('B and C redial their bootstrap peer after it restarts', { timeout: 90000 }, async () => {
    await stopNode(A);
    await waitFor('A gone', async () => (await peers(B)) === 1 && (await peers(C)) === 1);
    await startNode(A);
    await waitFor('both reconnected to A', async () => (await peers(A)) === 2, 40000, 500);
    assert.equal((await get(A, '/blocks')).length, 2, 'A kept the block it had stored before the restart');
});

test('a restarted node without PEERS finds its peers from peers.json', { timeout: 60000 }, async () => {
    await stopNode(C);
    C.env = { P2P_URL: url(C) }; // no bootstrap peers this time
    await startNode(C);
    await waitFor('C reconnected from its address book', async () => (await peers(C)) === 2, 20000);
    assert.match(C.log, /P2P listening/);
});

test('a node on a public network ignores private addresses from gossip, and each peer may propose only 32', async () => {
    await startNode(D);
    const ws = await rawPeer(D);
    await waitFor('handshake', async () => ws.messages.some((m) => m.type === 7));
    // Documentation addresses (TEST-NET): public, but nothing answers there.
    const proposed = ['ws://10.0.0.1:6001', 'ws://localhost:6001', 'ws://169.254.169.254:80', 'ws://203.0.113.1:6001'];
    ws.send(JSON.stringify({ type: 9, data: JSON.stringify(proposed) }));
    await waitFor('private ones ignored', async () => /Ignored a private peer address learned from the network/.test(D.log));
    const more = Array.from({ length: 32 }, (_, i) => `ws://198.51.100.${i + 1}:6001`);
    ws.send(JSON.stringify({ type: 9, data: JSON.stringify(more) }));
    await waitFor('peers saved', async () => knownPeers(D).length === 32);
    const known = knownPeers(D);
    assert.ok(known.includes('ws://203.0.113.1:6001'));
    assert.ok(!known.some((u) => /10\.0\.0\.1|localhost|169\.254/.test(u)), known.join(' '));
    assert.equal(known.filter((u) => u.startsWith('ws://198.51.100.')).length, 31, 'the 33rd proposal from one peer is dropped');
    // The operator may still add a private peer.
    assert.equal((await post(D, '/addPeer', { peer: `ws://localhost:${A.p2p}` })).status, 200);
    await waitFor('operator peer saved', async () => knownPeers(D).includes(`ws://localhost:${A.p2p}`));
    ws.close();
});

