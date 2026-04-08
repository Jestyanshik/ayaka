import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { files } from './config.js';

const logEvents = new EventEmitter();
const LOG_LINE_RE = /^\[(?<timestamp>[^\]]+)\] \[(?<level>[^\]]+)\] (?<message>.*)$/u;
const humanDateFormatter = new Intl.DateTimeFormat('ru-RU', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

let writeStreamPromise;
let logSequence = 0;

async function ensureLogDirectory() {
  await mkdir(path.dirname(files.botLog), { recursive: true });
}

async function getWriteStream() {
  if (!writeStreamPromise) {
    writeStreamPromise = (async () => {
      await ensureLogDirectory();
      return createWriteStream(files.botLog, {
        flags: 'a',
        encoding: 'utf8',
      });
    })().catch((error) => {
      writeStreamPromise = undefined;
      throw error;
    });
  }

  return writeStreamPromise;
}

function normalizeMessage(message) {
  if (message instanceof Error) {
    return message.stack || message.message;
  }

  if (typeof message === 'string') {
    return message;
  }

  return JSON.stringify(message);
}

function buildLogEntry(message, level = 'INFO') {
  const timestamp = humanDateFormatter.format(new Date()).replace(',', '');
  const normalizedMessage = normalizeMessage(message);

  return {
    id: `${Date.now()}-${++logSequence}`,
    timestamp,
    level: String(level || 'INFO').toUpperCase(),
    message: normalizedMessage,
    formatted: `[${timestamp}] [${String(level || 'INFO').toUpperCase()}] ${normalizedMessage}`,
  };
}

export function logUserAction({
  userId,
  userTag,
  action,
  source,
  target = '',
  details = '',
} = {}) {
  const parts = [
    `USER_ACTION source=${source || 'unknown'}`,
    `action=${action || 'unknown'}`,
    `user=${userTag || 'unknown'} (${userId || 'unknown'})`,
  ];

  if (target) {
    parts.push(`target=${target}`);
  }

  if (details) {
    parts.push(`details=${details}`);
  }

  return logToFile(parts.join(' | '));
}

function parseLogLine(line) {
  const match = line.match(LOG_LINE_RE);
  if (!match?.groups) {
    return null;
  }

  return {
    id: `line-${++logSequence}`,
    timestamp: match.groups.timestamp,
    level: match.groups.level,
    message: match.groups.message,
    formatted: line,
  };
}

async function appendLogLine(line) {
  const stream = await getWriteStream();

  await new Promise((resolve, reject) => {
    stream.write(`${line}\n`, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

export async function readRecentLogs({
  limit = 300,
  maxBytes = 512 * 1024,
} = {}) {
  try {
    await ensureLogDirectory();
    const fileHandle = await open(files.botLog, 'r');

    try {
      const stats = await fileHandle.stat();
      const start = Math.max(0, stats.size - maxBytes);
      const buffer = Buffer.alloc(stats.size - start);

      if (buffer.length > 0) {
        await fileHandle.read(buffer, 0, buffer.length, start);
      }

      const raw = buffer.toString('utf8');
      const lines = raw
        .split(/\r?\n/u)
        .filter(Boolean)
        .slice(-limit);

      return lines
        .map(parseLogLine)
        .filter(Boolean);
    } finally {
      await fileHandle.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

export function subscribeToLogs(listener) {
  logEvents.on('entry', listener);
  return () => {
    logEvents.off('entry', listener);
  };
}

export function logToFile(message, level = 'INFO') {
  const entry = buildLogEntry(message, level);
  const writePromise = appendLogLine(entry.formatted)
    .catch((error) => {
      console.error(`Logger write failed: ${error.message}`);
    });

  if (entry.level === 'ERROR') {
    console.error(entry.formatted);
  } else {
    console.log(entry.formatted);
  }

  logEvents.emit('entry', entry);
  return writePromise.then(() => entry);
}
