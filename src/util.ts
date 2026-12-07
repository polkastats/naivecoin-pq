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

export {hexToBinary, isLoopback, normalizeIp, sendWithin, takeWithinBudget, tokenBucket};
