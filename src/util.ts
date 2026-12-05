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

// The longest prefix of items whose JSON fits in maxBytes; always at least one item (each item is
// already bounded: a block by MAX_BLOCK_BYTES, a tx by MAX_TX_BYTES).
const takeWithinBudget = <T>(items: T[], maxBytes: number): T[] => {
    let used = 2; // "[]"
    let n = 0;
    while (n < items.length) {
        const size = Buffer.byteLength(JSON.stringify(items[n]), 'utf8') + 1; // + ","
        if (n > 0 && used + size > maxBytes) {
            break;
        }
        used += size;
        n++;
    }
    return items.slice(0, n);
};

export {hexToBinary, takeWithinBudget};
