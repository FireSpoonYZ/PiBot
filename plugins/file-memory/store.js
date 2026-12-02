// plugins/file-memory/store.js
// Per-Bot JSON file store for lightweight file-based memory notes.
// Uses synchronous read-modify-write-rename (matching host-core/bot-soul.js)
// so concurrent in-process calls cannot interleave or lose updates.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_NOTES = 100;
export const MAX_KEY_LENGTH = 100;
export const MAX_TEXT_LENGTH = 2000;
export const MAX_QUERY_LENGTH = 200;
export const MAX_READ_RESPONSE_BYTES = 48 * 1024;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NOTES_FILE = 'notes.json';

function errWithCode(code, message) {
  return Object.assign(new Error(message), { code });
}

function validateKey(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    throw errWithCode('INVALID_ARGUMENT', 'File memory key must be a well-formed string.');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw errWithCode('INVALID_ARGUMENT', 'File memory key must not contain control characters.');
  }
  const key = raw.trim();
  if (key.length < 1 || key.length > MAX_KEY_LENGTH) {
    throw errWithCode('INVALID_ARGUMENT', `File memory key must be 1 to ${MAX_KEY_LENGTH} non-blank characters.`);
  }
  return key;
}

function validateText(raw) {
  if (typeof raw !== 'string' || !raw.isWellFormed()) {
    throw errWithCode('INVALID_ARGUMENT', 'File memory text must be a well-formed string.');
  }
  if (raw.trim().length === 0 || raw.length > MAX_TEXT_LENGTH) {
    throw errWithCode('INVALID_ARGUMENT', `File memory text must be 1 to ${MAX_TEXT_LENGTH} non-blank characters.`);
  }
  return raw;
}

function validateQuery(query) {
  if (query === undefined) return undefined;
  if (typeof query !== 'string' || !query.isWellFormed() || query.length < 1 || query.length > MAX_QUERY_LENGTH) {
    throw errWithCode('INVALID_ARGUMENT', `File memory query must be 1 to ${MAX_QUERY_LENGTH} characters.`);
  }
  return query;
}

function isValidStoredItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return false;
  const keys = Object.keys(item);
  if (keys.length !== 3) return false;
  if (!Object.hasOwn(item, 'key') || !Object.hasOwn(item, 'text') || !Object.hasOwn(item, 'updatedAt')) {
    return false;
  }
  if (
    typeof item.key !== 'string' ||
    !item.key.isWellFormed() ||
    CONTROL_CHAR_RE.test(item.key) ||
    item.key.trim().length === 0 ||
    item.key !== item.key.trim() ||
    item.key.length > MAX_KEY_LENGTH
  ) {
    return false;
  }
  if (
    typeof item.text !== 'string' ||
    !item.text.isWellFormed() ||
    item.text.trim().length === 0 ||
    item.text.length > MAX_TEXT_LENGTH
  ) {
    return false;
  }
  if (typeof item.updatedAt !== 'string' || !item.updatedAt.isWellFormed() || item.updatedAt.trim().length === 0) {
    return false;
  }
  return true;
}

function cloneItem(item) {
  return { key: item.key, text: item.text, updatedAt: item.updatedAt };
}

export function notesFilePath(dataDir, botId) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw errWithCode('INVALID_ARGUMENT', 'File memory dataDir must be a non-empty string.');
  }
  if (typeof botId !== 'string' || botId.trim() === '') {
    throw errWithCode('INVALID_ARGUMENT', 'File memory botId must be a non-empty string.');
  }
  const botHash = createHash('sha256').update(botId).digest('hex');
  return path.join(dataDir, botHash, NOTES_FILE);
}

export function createFileMemoryStore({ dataDir, botId }) {
  const file = notesFilePath(dataDir, botId);

  function loadItems() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return { exists: false, items: [] };
      throw errWithCode('INVALID_STATE', 'File memory storage could not be read.');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw errWithCode('INVALID_STATE', 'File memory storage is corrupted.');
    }
    if (!Array.isArray(parsed) || parsed.length > MAX_NOTES || !parsed.every(isValidStoredItem)) {
      throw errWithCode('INVALID_STATE', 'File memory storage is corrupted.');
    }
    const seenKeys = new Set();
    for (const item of parsed) {
      if (seenKeys.has(item.key)) {
        throw errWithCode('INVALID_STATE', 'File memory storage is corrupted.');
      }
      seenKeys.add(item.key);
    }
    return { exists: true, items: parsed.map(cloneItem) };
  }

  function formatReadResult(matched, exactMatch = null) {
    const full = { items: matched };
    if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= MAX_READ_RESPONSE_BYTES) {
      return full;
    }
    if (exactMatch) {
      const single = { items: [exactMatch] };
      if (Buffer.byteLength(JSON.stringify(single), 'utf8') <= MAX_READ_RESPONSE_BYTES) {
        return single;
      }
    }
    return { items: [], keys: matched.map((item) => item.key) };
  }

  function writeItemsAtomic(items) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `${NOTES_FILE}.tmp-${process.pid}-${randomUUID()}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
      throw errWithCode('INVALID_STATE', 'File memory storage could not be written.');
    }
  }

  function read(query) {
    const checkedQuery = validateQuery(query);
    const { items } = loadItems();
    if (checkedQuery === undefined) {
      return formatReadResult(items.map(cloneItem));
    }
    const trimmed = checkedQuery.trim();
    if (trimmed.length === 0) {
      return formatReadResult(items.map(cloneItem));
    }
    const lower = trimmed.toLowerCase();
    const exactCase = [];
    const exactFold = [];
    const partial = [];
    for (const item of items) {
      const keyLower = item.key.toLowerCase();
      if (item.key === trimmed) {
        exactCase.push(cloneItem(item));
      } else if (keyLower === lower) {
        exactFold.push(cloneItem(item));
      } else if (keyLower.includes(lower) || item.text.toLowerCase().includes(lower)) {
        partial.push(cloneItem(item));
      }
    }
    return formatReadResult([...exactCase, ...exactFold, ...partial], exactCase[0] ?? null);
  }

  function put(rawKey, rawText) {
    const key = validateKey(rawKey);
    const text = validateText(rawText);
    const { items } = loadItems();
    const updatedAt = new Date().toISOString();
    const index = items.findIndex((item) => item.key === key);
    if (index >= 0) {
      items[index] = { key, text, updatedAt };
    } else {
      if (items.length >= MAX_NOTES) {
        throw errWithCode('INVALID_ARGUMENT', 'File memory note limit reached');
      }
      items.push({ key, text, updatedAt });
    }
    writeItemsAtomic(items);
    return { key, saved: true };
  }

  function forget(rawKey) {
    const key = validateKey(rawKey);
    const { exists, items } = loadItems();
    if (!exists) return { key, removed: false };
    const index = items.findIndex((item) => item.key === key);
    if (index === -1) return { key, removed: false };
    items.splice(index, 1);
    writeItemsAtomic(items);
    return { key, removed: true };
  }

  function listKeys() {
    try {
      const { items } = loadItems();
      return items.map((item) => item.key);
    } catch {
      return [];
    }
  }

  return { read, put, forget, listKeys };
}
