// The wallet file: encrypted with the password, authenticated header and data, and a recovery phrase for the seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSeed } from '../src/crypto.js';
import {
    createWallet, KDF_DEFAULTS, openWallet, passwordProblem, phraseToSeed, sealWallet, seedToPhrase, WalletData, WalletFile,
} from '../src/keystore.js';

const FAST = { N: 2 ** 14, r: 8, p: 1 }; // the smallest cost a file may ask for: quick tests
const data = (): WalletData => ({
    seed: newSeed(),
    accounts: [{ index: 0, name: 'Main' }],
    contacts: [{ name: 'Alice', address: '01' + 'ab'.repeat(32), note: 'rent' }],
});
const reopen = (file: WalletFile) => JSON.parse(JSON.stringify(file)); // as stored or downloaded, then read back

test('the recovery phrase is 24 words that spell the seed itself', () => {
    assert.equal(seedToPhrase('00'.repeat(32)), 'abandon '.repeat(23) + 'art', 'the BIP39 test vector');
    const seed = newSeed(), phrase = seedToPhrase(seed);
    assert.equal(phrase.split(' ').length, 24);
    assert.equal(phraseToSeed(phrase), seed);
    assert.equal(phraseToSeed(`  ${phrase.toUpperCase().replace(/ /g, '   ')}\n`), seed, 'case and spacing forgiven');
    const words = phrase.split(' ');
    // A wrong checksum, and nothing else: the last word holds 3 bits of the seed and the 8-bit checksum. 'art' (the test
    // vector's last word) is word 000 01100110, 'abandon' is 000 00000000: the same seed, another checksum. (Swapping in
    // any word for a random phrase's last one changes both, and 1 time in 256 the result is valid again.)
    assert.equal(phraseToSeed('abandon '.repeat(23) + 'abandon'), null, 'checksum');
    assert.equal(phraseToSeed(words.slice(0, 12).join(' ')), null, '24 words, not 12');
    assert.equal(phraseToSeed(words.slice(0, 23).concat('notaword').join(' ')), null);
});

test('passwords: at least 12 characters', () => {
    assert.match(String(passwordProblem('short')), /at least 12/);
    assert.equal(passwordProblem('correct horse battery'), null);
});

test('a wallet file opens with its password, and only with it', async () => {
    const d = data();
    const { file, unlocked } = await createWallet(d, 'correct horse battery', FAST);
    assert.equal(file.type, 'naivecoin-pq-wallet');
    assert.equal(file.version, 1);
    assert.ok(!JSON.stringify(file).includes(d.seed) && !JSON.stringify(file).includes('Alice'), 'nothing in the clear');
    assert.deepEqual(unlocked.data, d);

    const opened = await openWallet(reopen(file), 'correct horse battery');
    assert.ok(opened.ok);
    assert.deepEqual(opened.ok && opened.unlocked.data, d);
    assert.deepEqual(await openWallet(reopen(file), 'correct horse battery!'), { ok: false, error: 'wrong password, or the file was changed' });
});

test('any change to the data or the header is detected; a hostile file gets a reason, never a crash', async () => {
    const { file } = await createWallet(data(), 'correct horse battery', FAST);
    const changed = (edit: (f: any) => void) => { const f = reopen(file); edit(f); return openWallet(f, 'correct horse battery'); };
    const flip = (hex: string) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
    for (const edit of [
        (f: any) => { f.data = flip(f.data); },
        (f: any) => { f.cipher.nonce = flip(f.cipher.nonce); },
        (f: any) => { f.kdf.salt = flip(f.kdf.salt); },
        (f: any) => { f.kdf.N = 2 ** 15; }, // weaker or stronger: the header is authenticated either way
    ]) {
        assert.deepEqual(await changed(edit), { ok: false, error: 'wrong password, or the file was changed' });
    }
    for (const [hostile, error] of [
        [null, /not a Naivecoin-PQ wallet file/], [{}, /not a Naivecoin-PQ wallet file/], ['x', /not a Naivecoin-PQ wallet file/],
        [{ ...reopen(file), version: 2 }, /version 2/],
        [{ ...reopen(file), kdf: { ...file.kdf, N: 2 ** 30 } }, /unsupported key derivation/], // gigabytes of memory
        [{ ...reopen(file), kdf: { ...file.kdf, N: 3 * 2 ** 14 } }, /unsupported key derivation/],
        [{ ...reopen(file), cipher: { name: 'aes-128-ctr', nonce: file.cipher.nonce } }, /unsupported cipher/],
        [{ ...reopen(file), data: 'zz' }, /damaged wallet file/],
    ] as [unknown, RegExp][]) {
        const r = await openWallet(hostile, 'correct horse battery');
        assert.equal(r.ok, false);
        assert.match(!r.ok ? r.error : '', error);
    }
});

test('saving again: a new nonce each time, the same key, no password needed', async () => {
    const { file, unlocked } = await createWallet(data(), 'correct horse battery', FAST);
    const more = { ...unlocked.data, contacts: [...unlocked.data.contacts, { name: 'Bob', address: '02' + 'cd'.repeat(32), note: '' }] };
    const saved = await sealWallet(more, unlocked.key, unlocked.kdf);
    assert.notEqual(saved.cipher.nonce, file.cipher.nonce);
    assert.equal(saved.kdf.salt, file.kdf.salt);
    const opened = await openWallet(reopen(saved), 'correct horse battery');
    assert.deepEqual(opened.ok && opened.unlocked.data.contacts.map((c) => c.name), ['Alice', 'Bob']);
});

test('decrypted data that makes no sense is refused', async () => {
    const { file } = await createWallet({ seed: 'zz', accounts: [], contacts: [] } as WalletData, 'correct horse battery', FAST);
    assert.deepEqual(await openWallet(reopen(file), 'correct horse battery'), { ok: false, error: 'the wallet holds no valid seed' });
});

test('the default cost is OWASP\'s scrypt setting, and a file made with it opens', async () => {
    assert.deepEqual(KDF_DEFAULTS, { N: 2 ** 17, r: 8, p: 1 });
    const { file } = await createWallet(data(), 'correct horse battery');
    assert.equal(file.kdf.N, 2 ** 17);
    assert.ok((await openWallet(reopen(file), 'correct horse battery')).ok);
});
