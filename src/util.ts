import {createHash} from 'node:crypto';

const hexToBinary = (s: string): string => {
    let ret: string = '';
    const lookupTable = {
        '0': '0000', '1': '0001', '2': '0010', '3': '0011', '4': '0100',
        '5': '0101', '6': '0110', '7': '0111', '8': '1000', '9': '1001',
        'a': '1010', 'b': '1011', 'c': '1100', 'd': '1101',
        'e': '1110', 'f': '1111'
    };
    for (let i: number = 0; i < s.length; i = i + 1) {
        if (lookupTable[s[i]]) {
            ret += lookupTable[s[i]];
        } else {
            return null;
        }
    }
    return ret;
};

// The longest prefix of items whose sizes add up to at most maxBytes; always at least one item (each item is
// already bounded: a block by MAX_BLOCK_BYTES, a tx by MAX_TX_BYTES).
const takeWithinBudget = <T>(items: T[], maxBytes: number, sizeOf: (item: T) => number): T[] => {
    let used = 0;
    let n = 0;
    while (n < items.length) {
        const size = sizeOf(items[n]);
        if (n > 0 && used + size > maxBytes) {
            break;
        }
        used += size;
        n++;
    }
    return items.slice(0, n);
};

// A token bucket: up to `capacity` tokens at once, refilled at `perSecond`. Each call says whether an event costing
// `cost` tokens (default 1) is allowed, and takes them if so.
const tokenBucket = (capacity: number, perSecond: number): ((cost?: number) => boolean) => {
    let tokens = capacity;
    let last = Date.now();
    return (cost = 1) => {
        const now = Date.now();
        tokens = Math.min(capacity, tokens + (now - last) / 1000 * perSecond);
        last = now;
        if (tokens < cost) {
            return false;
        }
        tokens -= cost;
        return true;
    };
};

// A connection that doesn't read makes everything sent to it wait in our memory (WebSocket.bufferedAmount). Sends
// only while at most `limit` bytes wait; past that, drops the connection at once instead and returns false.
interface Sendable {
    bufferedAmount: number;
    send(data: string | Uint8Array): void;
    terminate(): void;
}
const sendWithin = (ws: Sendable, data: string | Uint8Array, limit: number): boolean => {
    if (ws.bufferedAmount > limit) {
        ws.terminate();
        return false;
    }
    ws.send(data);
    return true;
};

// "::ffff:1.2.3.4" (an IPv4 client on an IPv6 socket) -> "1.2.3.4".
const normalizeIp = (ip: string): string => ip.startsWith('::ffff:') ? ip.slice(7) : ip;

const isLoopback = (ip: string): boolean => ip === '::1' || ip.startsWith('127.');

// Whether a host (a name or an IP address, as in a URL) is on a private network: loopback, private and link-local
// ranges, carrier-grade NAT, unique-local IPv6, and names that only resolve inside a network (localhost, *.local,
// *.internal, and single-label names like Docker's service names). An unparsable host counts as private: refused.
// Names that resolve publicly to a private address are not caught: this looks at the text only.
const isPrivateHost = (host: string): boolean => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === '') {
        return true;
    }
    const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    }
    if (h.includes(':')) {
        return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
    }
    return !h.includes('.') || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h);
};

// The group an address belongs to, for per-address limits and bans: an IPv4 address itself, an IPv6 address by its /64.
// One subscriber usually gets a whole /64, 18 quintillion addresses: counted one by one, a single home connection could
// fill every slot and shrug off every ban. "2001:db8:0:1::5" -> "2001:db8:0:1::/64".
const ipGroup = (ip: string): string => {
    if (!ip.includes(':')) {
        return ip; // IPv4 (normalizeIp has already unwrapped "::ffff:1.2.3.4")
    }
    const address = ip.split('%')[0].toLowerCase(); // without a zone id ("fe80::1%eth0")
    const [head, tail] = address.split('::');
    const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
    const words = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return words.slice(0, 4).map((w) => (parseInt(w, 16) || 0).toString(16)).join(':') + '::/64';
};

// The Content-Security-Policy source that allows one inline script: 'sha256-<base64>' of its text as the browser sees
// it. A browser's HTML parser turns every CRLF, and every lone CR, into LF before hashing, so the file's own line endings
// must not count: a Windows checkout (git's autocrlf) has CRLF, and hashing those bytes blocked the wallet's import map.
const inlineScriptHash = (text: string): string =>
    `'sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64')}'`;

export {hexToBinary, inlineScriptHash, ipGroup, isLoopback, isPrivateHost, normalizeIp, sendWithin, takeWithinBudget, tokenBucket};
