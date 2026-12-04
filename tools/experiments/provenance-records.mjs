import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export function insist(condition, message) {
  if (!condition) throw new Error(message);
}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isNs = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);

function quoted(value) {
  insist(value.isWellFormed(), 'Unpaired Unicode surrogate');
  return JSON.stringify(value);
}

function encode(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return quoted(value);
  if (typeof value === 'number') {
    insist(Number.isSafeInteger(value) && !Object.is(value, -0), 'Unsupported numeric value');
    return String(value);
  }
  if (Array.isArray(value)) return '[' + Array.from(value, encode).join(',') + ']';
  insist(value && [null, Object.prototype].includes(Object.getPrototypeOf(value)), 'Unsupported record value');
  return '{' + Object.keys(value).sort().map(key => quoted(key) + ':' + encode(value[key])).join(',') + '}';
}

export const canonical = value => Buffer.from(encode(value));

const measurementFields = new Set(['elapsed_ms', 'latency_ms', 'error_rate_percent']);

export function parseRecord(bytes, { exact = true } = {}) {
  return parseJsonRecord(bytes, exact, false);
}

// The ledger commits exact JSON.stringify bytes. Only designated measurement
// fields in an outcome can carry fractional JSON numbers.
export function parseLedgerRecord(bytes) {
  return parseJsonRecord(bytes, false, true);
}

function parseJsonRecord(bytes, exact, ledger) {
  let fractionalMeasurement = false;
  const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let position = 0;
  const whitespace = /[\t\n\r ]*/y;
  const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null/y;
  function skip() {
    whitespace.lastIndex = position;
    whitespace.exec(input);
    position = whitespace.lastIndex;
  }
  function take(char) {
    skip();
    if (input[position] !== char) return false;
    position++;
    return true;
  }
  function scalar(measurement = false) {
    skip();
    token.lastIndex = position;
    const match = token.exec(input);
    insist(match, 'Invalid JSON token');
    position = token.lastIndex;
    const value = JSON.parse(match[0]);
    if (typeof value === 'number') {
      const integer = Number.isSafeInteger(value) && String(value) === match[0];
      const fraction = measurement && Number.isFinite(value) && !Number.isInteger(value) &&
        value > 0 && String(value) === match[0];
      insist(integer || fraction, 'Unsupported numeric representation');
      fractionalMeasurement ||= fraction;
    }
    if (typeof value === 'string') quoted(value);
    return value;
  }
  function value(depth, inOutcome = false, measurement = false) {
    insist(depth < 128, 'Record nesting limit');
    if (take('{')) {
      const object = Object.create(null);
      if (!take('}')) {
        do {
          const key = scalar();
          insist(typeof key === 'string' && !Object.hasOwn(object, key) && take(':'), 'Invalid or duplicate object key');
          const nestedOutcome = inOutcome || (ledger && depth === 0 && key === 'outcome');
          object[key] = value(depth + 1, nestedOutcome, inOutcome && measurementFields.has(key));
        } while (take(','));
        insist(take('}'), 'Unclosed object');
      }
      return object;
    }
    if (take('[')) {
      const array = [];
      if (!take(']')) {
        do { array.push(value(depth + 1, inOutcome)); } while (take(','));
        insist(take(']'), 'Unclosed array');
      }
      return array;
    }
    return scalar(measurement);
  }
  const result = value(0);
  skip();
  insist(position === input.length, 'Trailing record data');
  insist(!fractionalMeasurement || ['outcome', 'reconcile'].includes(result?.type),
    'Fractional measurements require an outcome event');
  insist(!exact || canonical(result).equals(bytes), 'Noncanonical record bytes');
  return result;
}

export function identity(type, value) {
  insist(isId(type), 'Invalid identity domain');
  return digest(Buffer.concat([Buffer.from('workflow-provenance/v1/' + type + '\0'), canonical(value)]));
}

export function safeRelative(path) {
  insist(typeof path === 'string' && !isAbsolute(path) && !/[\\\u0000-\u001f]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..'), 'Unsafe evidence path');
  return path;
}

export function verifiedPath(root, relative, { absent = false } = {}) {
  insist(isAbsolute(root) && resolve(root) === root, 'Expected canonical absolute root');
  const file = relative === undefined ? root : join(root, safeRelative(relative));
  let current = sep;
  for (const part of file.split(sep).filter(Boolean)) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if (absent && current === file && error.code === 'ENOENT') return file;
      throw error;
    }
    insist(!stat.isSymbolicLink() && (current === file || stat.isDirectory()), 'Unsafe path component');
  }
  return file;
}

function sameFile(before, after) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => before[key] === after[key]);
}

export function readVerified(root, relative, { durable = false } = {}) {
  const file = verifiedPath(root, relative);
  const before = lstatSync(file, { bigint: true });
  insist(before.isFile() && before.nlink === 1n, 'Evidence must be an unaliased regular file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    insist(sameFile(before, fstatSync(fd, { bigint: true })), 'Evidence was replaced before read');
    const bytes = readFileSync(fd);
    if (durable) fsyncSync(fd);
    verifiedPath(root, relative);
    insist(BigInt(bytes.length) === before.size && sameFile(before, fstatSync(fd, { bigint: true })) &&
      sameFile(before, lstatSync(file, { bigint: true })), 'Evidence changed during read');
    return bytes;
  } finally { closeSync(fd); }
}

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function publishOnce(root, relative, bytes) {
  const target = verifiedPath(root, relative, { absent: true });
  const parent = dirname(target);
  const temp = join(parent, '.pending-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { linkSync(temp, target); } catch (error) {
    if (error.code === 'EEXIST') {
      unlinkSync(temp);
      syncDirectory(parent);
    }
    throw error;
  }
  syncDirectory(parent);
  unlinkSync(temp);
  syncDirectory(parent);
  insist(readVerified(root, relative).equals(bytes), 'Retained bytes differ from publication');
}
