import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { finished } from 'node:stream/promises';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const LABELS = { debug: 'DEBUG', info: 'INFO', warn: 'WARN', error: 'ERROR' };
const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  scope: '\x1b[35m',
};

function formatValue(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function timestamp(date = new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

export function createLogger(options = {}) {
  const levelName = String(options.level ?? 'info').toLowerCase();
  const threshold = LEVELS[levelName] ?? LEVELS.info;
  const showTimestamps = options.timestamps ?? true;
  const useColors =
    process.env.NO_COLOR !== undefined
      ? false
      : options.colors === 'auto' || options.colors === undefined
        ? Boolean(process.stdout.isTTY)
        : Boolean(options.colors);
  const filePath = options.file ? String(options.file) : '';
  let fileStream;
  let fileDone;
  let fileEnabled = Boolean(filePath);

  if (fileEnabled) {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
    } catch {}
  }

  function disableFileLogging(err) {
    fileEnabled = false;
    process.stderr.write(`[logger] file logging disabled: ${err.message}\n`);
  }

  function paint(code, text) {
    return useColors ? `${code}${text}${ANSI.reset}` : text;
  }

  function write(level, scope, args) {
    if (LEVELS[level] < threshold) return;

    const message = args.map(formatValue).join(' ');
    const timeText = showTimestamps ? timestamp() : '';
    const scopeText = `[${scope}]`.padEnd(10);
    const streamLine =
      `${timeText ? `${paint(ANSI.dim, timeText)} ` : ''}` +
      `${paint(ANSI[level], LABELS[level].padEnd(5))} ` +
      `${paint(ANSI.scope, scopeText)} ${message}`;

    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(`${streamLine}\n`);

    if (fileEnabled && !fileStream) {
      try {
        fileStream = createWriteStream(filePath, { flags: 'a' });
        fileDone = finished(fileStream, { cleanup: true }).catch(disableFileLogging);
      } catch (err) {
        disableFileLogging(err);
      }
    }
    if (fileEnabled && fileStream?.writable) {
      fileStream.write(`${timeText ? `${timeText} ` : ''}${LABELS[level].padEnd(5)} ${scopeText} ${message}\n`);
    }
  }

  const logger = {
    debug: (scope, ...args) => write('debug', scope, args),
    info: (scope, ...args) => write('info', scope, args),
    warn: (scope, ...args) => write('warn', scope, args),
    error: (scope, ...args) => write('error', scope, args),
    async close() {
      fileEnabled = false;
      if (fileStream?.writable) fileStream.end();
      await fileDone;
    },
    child: (scope) => ({
      debug: (...args) => write('debug', scope, args),
      info: (...args) => write('info', scope, args),
      warn: (...args) => write('warn', scope, args),
      error: (...args) => write('error', scope, args),
    }),
  };

  return logger;
}
