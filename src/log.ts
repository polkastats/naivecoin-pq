// Leveled logging in the style of geth and Substrate nodes: one line per event, a message in plain language, then
// key=value fields.
//
//   2026-12-06 11:38:17.123  INFO chain    Imported new block                  number=215 hash=000006f5…b08993 txs=1
//
// Levels, most to least severe: error, warn, info, debug, trace. LOG_LEVEL (environment) or --log-level (command line)
// sets them when the node starts: one level for everything ("debug"), optionally followed by per-module levels, as in
// Substrate's -l ("info,p2p=debug,sync=trace"). The default is info.
//
// What goes where: info is what an operator wants to see (startup, blocks, chain switches, peers, sync progress,
// transactions this node submitted, a periodic status line). debug says why something was rejected. trace is every
// message on the wire. warn and error mean someone should look.

export type Level = 'error' | 'warn' | 'info' | 'debug' | 'trace';
const LEVELS: Level[] = ['error', 'warn', 'info', 'debug', 'trace'];
export const MODULES = ['node', 'chain', 'miner', 'tx', 'txpool', 'p2p', 'sync', 'http', 'storage', 'wallet', 'faucet'] as const;
export type Module = typeof MODULES[number];

export type Fields = Record<string, unknown>;

interface Config { level: number; modules: Map<string, number> }

// "debug" or "info,p2p=debug,sync=trace". Null if anything in it is unknown.
export const parseLogLevel = (spec: string): Config | null => {
    const config: Config = {level: LEVELS.indexOf('info'), modules: new Map()};
    for (const part of spec.split(',').map((p) => p.trim().toLowerCase()).filter((p) => p !== '')) {
        const [name, value] = part.includes('=') ? part.split('=', 2) : [null, part];
        const level = LEVELS.indexOf(value as Level);
        if (level < 0 || (name !== null && !(MODULES as readonly string[]).includes(name))) {
            return null;
        }
        if (name === null) {
            config.level = level;
        } else {
            config.modules.set(name, level);
        }
    }
    return config;
};

// --log-level=debug or --log-level debug, else LOG_LEVEL, else info.
const specFromStartup = (): string => {
    const args = process.argv.slice(2);
    const i = args.findIndex((a) => a === '--log-level' || a.startsWith('--log-level='));
    if (i >= 0) {
        return args[i].includes('=') ? args[i].slice('--log-level='.length) : (args[i + 1] ?? '');
    }
    return process.env.LOG_LEVEL ?? 'info';
};

let config: Config = parseLogLevel('info');
let configProblem: string | null = null;
export const configureLogging = (spec: string): void => {
    const parsed = parseLogLevel(spec);
    configProblem = parsed === null ? spec : null;
    config = parsed ?? parseLogLevel('info');
};
configureLogging(specFromStartup());

const COLORS: Record<Level, string> = {error: '31', warn: '33', info: '32', debug: '36', trace: '90'};
const useColor = (process.stdout.isTTY ?? false) && process.env.NO_COLOR === undefined;

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
const timestamp = (d: Date): string =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;

// A field value as one token: plain if it can be, quoted if it has spaces, quotes or '='; never longer than 200
// characters, so a stray object can't flood the log.
const formatValue = (value: unknown): string => {
    let text = value instanceof Error ? value.message
        : typeof value === 'string' ? value
        : typeof value === 'object' && value !== null ? JSON.stringify(value)
        : String(value);
    if (text.length > 200) {
        text = text.slice(0, 200) + '…';
    }
    return /^[^\s"=]+$/.test(text) ? text : JSON.stringify(text);
};

export const formatLine = (date: Date, level: Level, module: string, message: string, fields: Fields = {}): string => {
    const context = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${formatValue(v)}`);
    const tag = level.toUpperCase().padStart(5);
    const head = `${timestamp(date)} ${useColor ? `\x1b[${COLORS[level]}m${tag}\x1b[0m` : tag} ${module.padEnd(7)} `;
    return (context.length > 0 ? head + message.padEnd(36) + ' ' + context.join(' ') : head + message).trimEnd();
};

export const levelEnabled = (module: string, level: Level): boolean =>
    LEVELS.indexOf(level) <= (config.modules.get(module) ?? config.level);

export interface Logger {
    error: (message: string, fields?: Fields) => void;
    warn: (message: string, fields?: Fields) => void;
    info: (message: string, fields?: Fields) => void;
    debug: (message: string, fields?: Fields) => void;
    trace: (message: string, fields?: Fields) => void;
}

export const logger = (module: Module): Logger => {
    const at = (level: Level) => (message: string, fields?: Fields): void => {
        if (!levelEnabled(module, level)) {
            return;
        }
        const line = formatLine(new Date(), level, module, message, fields) + '\n';
        (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line);
    };
    return {error: at('error'), warn: at('warn'), info: at('info'), debug: at('debug'), trace: at('trace')};
};

// A long hex hash or id, shortened for a log line: 000006f5…b08993.
export const short = (hex: unknown): string =>
    typeof hex === 'string' && hex.length > 16 ? `${hex.slice(0, 8)}…${hex.slice(-6)}` : String(hex);

// Said once at startup, after the logger exists.
export const logConfigProblem = (): void => {
    if (configProblem !== null) {
        logger('node').warn('Unknown log level, using info', {
            value: configProblem, levels: LEVELS.join('|'), modules: MODULES.join('|'),
        });
    }
};
