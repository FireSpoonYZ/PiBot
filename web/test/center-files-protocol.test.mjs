import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CENTER_FILES_SSE_EVENT,
  CENTER_FILE_DEFAULT_MAX_BYTES,
  CENTER_FILE_DEFAULT_QUOTA_BYTES,
  CENTER_FILE_KINDS,
  CENTER_FILE_MAX_BODY_PARTS,
  CENTER_FILE_MAX_BODY_PARTS_REFS,
  CENTER_FILE_MAX_NAME_BYTES,
  CENTER_FILE_MCP_MAX_BYTES,
  CENTER_FILE_MCP_PART_MAX_BYTES,
  CENTER_FILE_PRESENTATION_KIND,
  CENTER_FILE_PREVIEW_KINDS,
  extractCenterFileRefs,
  flattenBodyParts,
  isUuid,
  normalizeBodyParts,
  safeDownloadFileName,
  validateCenterFileName,
} from '../../center-contract/files.js';
import {
  extractCenterFileRefs as webExtractCenterFileRefs,
  flattenBodyParts as webFlattenBodyParts,
  isUuid as webIsUuid,
  normalizeBodyParts as webNormalizeBodyParts,
  partsToPlainText as webPartsToPlainText,
  readBodyParts as webReadBodyParts,
  safeDownloadFileName as webSafeDownloadFileName,
  validateCenterFileName as webValidateCenterFileName,
} from '../src/center-files/bodyParts.ts';
import {
  CENTER_FILES_SSE_EVENT as WEB_CENTER_FILES_SSE_EVENT,
  CENTER_FILE_DEFAULT_MAX_BYTES as WEB_CENTER_FILE_DEFAULT_MAX_BYTES,
  CENTER_FILE_DEFAULT_QUOTA_BYTES as WEB_CENTER_FILE_DEFAULT_QUOTA_BYTES,
  CENTER_FILE_KINDS as WEB_CENTER_FILE_KINDS,
  CENTER_FILE_MAX_BODY_PARTS as WEB_CENTER_FILE_MAX_BODY_PARTS,
  CENTER_FILE_MAX_BODY_PARTS_REFS as WEB_CENTER_FILE_MAX_BODY_PARTS_REFS,
  CENTER_FILE_MAX_NAME_BYTES as WEB_CENTER_FILE_MAX_NAME_BYTES,
  CENTER_FILE_MCP_MAX_BYTES as WEB_CENTER_FILE_MCP_MAX_BYTES,
  CENTER_FILE_MCP_PART_MAX_BYTES as WEB_CENTER_FILE_MCP_PART_MAX_BYTES,
  CENTER_FILE_PRESENTATION_KIND as WEB_CENTER_FILE_PRESENTATION_KIND,
  CENTER_FILE_PREVIEW_KINDS as WEB_CENTER_FILE_PREVIEW_KINDS,
} from '../src/center-files/types.ts';
import { openPendingStore } from '../../host-core/pending-store.js';
import {
  ALL_LIVE_EXTENSIONS,
  LIVE_EXT_CENTER_FILES,
  NO_LIVE_EXTENSIONS,
  formatLiveExtensionsHeader,
  intersectLiveExtensions,
  normalizeLiveSnapshot,
  parseLiveExtensionsHeader,
  projectLiveSnapshotForPeer,
} from '../../host-core/remote-live-protocol.js';
import {
  HOST_CENTER_FILES_DATA_PREFIX,
  projectLiveState,
} from '../../host-core/runtime-live-projection.js';
import {
  readPrimaryHistory,
  stripAttachmentData,
} from '../../host-core/runtime-history.js';
import { parseHistoryEntries } from '../src/chatTurnModel.ts';

const LIB_ID = '11111111-1111-4111-8111-111111111111';
const FILE_ID_A = '22222222-2222-4222-8222-222222222222';
const FILE_ID_B = '33333333-3333-4333-8333-333333333333';
const FILE_ID_C = '44444444-4444-4444-8444-444444444444';
const SHA256_A = 'a'.repeat(64);
const SHA256_B = 'b'.repeat(64);
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1cAAAAASUVORK5CYII=';

function makePublishedPresentation(overrides = {}) {
  return {
    kind: CENTER_FILE_PRESENTATION_KIND,
    version: 1,
    libraryId: LIB_ID,
    fileId: FILE_ID_B,
    name: 'export-report.pdf',
    kindCategory: 'pdf',
    mime: 'application/pdf',
    sizeBytes: 2048,
    sha256: SHA256_A,
    previewKind: 'none',
    ...overrides,
  };
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test('center-contract/files.js validates display names, sanitizes download names, normalizes/flattens bodyParts, and enforces caps & UUIDs', () => {
  // 1) isUuid
  assert.equal(isUuid(LIB_ID), true);
  assert.equal(isUuid(LIB_ID.toUpperCase()), true);
  assert.equal(isUuid('not-a-uuid'), false);
  assert.equal(isUuid('11111111-1111-4111-8111-11111111111z'), false);
  assert.equal(isUuid(null), false);

  // 2) validateCenterFileName: trims, NFC-normalizes, enforces UTF-8 byte cap, rejects unsafe chars
  assert.equal(validateCenterFileName('  e\u0301tude.txt  '), '\u00e9tude.txt');
  assert.equal(validateCenterFileName('季度报告-2026年 (最终版).pdf'), '季度报告-2026年 (最终版).pdf');
  assert.equal(validateCenterFileName('a'.repeat(CENTER_FILE_MAX_NAME_BYTES)).length, CENTER_FILE_MAX_NAME_BYTES);
  assert.equal(validateCenterFileName('中'.repeat(85)), '中'.repeat(85)); // 85 * 3 = 255 UTF-8 bytes

  for (const invalidName of [
    '',
    '   ',
    '.',
    '..',
    ' . ',
    ' .. ',
    'dir/file.txt',
    'dir\\file.txt',
    '../escape.txt',
    'nul\x00byte.txt',
    'line\nbreak.txt',
    'ctrl\x1fchar.txt',
    'del\x7fchar.txt',
    'bidi\u202etxt.exe',
    'isolate\u2066name.txt',
    'bad\uD800surrogate.txt',
    'a'.repeat(CENTER_FILE_MAX_NAME_BYTES + 1),
    '中'.repeat(86), // 258 UTF-8 bytes (> 255)
    null,
    123,
  ]) {
    assert.throws(
      () => validateCenterFileName(invalidName),
      (err) => err?.code === 'INVALID_ARGUMENT',
      `expected validateCenterFileName to reject ${JSON.stringify(invalidName)}`,
    );
  }

  // 3) safeDownloadFileName: strips unsafe OS chars, trailing dots/spaces, Windows reserved names, and caps UTF-8 length
  assert.equal(safeDownloadFileName('a<b>c:d"e/f\\g|h?i*j.txt'), 'a_b_c_d_e_f_g_h_i_j.txt');
  assert.equal(safeDownloadFileName('  report.txt...  '), 'report.txt');
  assert.equal(safeDownloadFileName('CON'), '_CON');
  assert.equal(safeDownloadFileName('con.txt'), '_con.txt');
  assert.equal(safeDownloadFileName('PRN'), '_PRN');
  assert.equal(safeDownloadFileName('AUX.log'), '_AUX.log');
  assert.equal(safeDownloadFileName('NUL'), '_NUL');
  assert.equal(safeDownloadFileName('COM1'), '_COM1');
  assert.equal(safeDownloadFileName('lpt9.pdf'), '_lpt9.pdf');
  assert.equal(safeDownloadFileName('CONSOLE.txt'), 'CONSOLE.txt');
  assert.equal(safeDownloadFileName(''), 'file');
  assert.equal(safeDownloadFileName('   ...   '), 'file');
  assert.equal(safeDownloadFileName('.'), 'file');
  assert.equal(safeDownloadFileName('..'), 'file');

  const longDownload = safeDownloadFileName(`${'汉'.repeat(100)}.pdf`);
  assert.ok(Buffer.byteLength(longDownload, 'utf8') <= CENTER_FILE_MAX_NAME_BYTES);
  assert.ok(longDownload.endsWith('.pdf'));
  assert.equal(longDownload.isWellFormed(), true);

  const loneSurrogateDownload = safeDownloadFileName('bad\uD800name.txt');
  assert.equal(loneSurrogateDownload.isWellFormed(), true);

  assert.throws(
    () => safeDownloadFileName(null),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // 4) flattenBodyParts & normalizeBodyParts & extractCenterFileRefs
  const rawParts = [
    { type: 'text', text: '' },
    { type: 'text', text: 'Please check ' },
    { type: 'text', text: 'file ' },
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'e\u0301tude.pdf' },
    { type: 'text', text: '' },
    { type: 'text', text: ' today' },
  ];
  const expectedText = 'Please check file @\u00e9tude.pdf today';
  const normalized = normalizeBodyParts(rawParts, expectedText);
  assert.deepEqual(normalized, [
    { type: 'text', text: 'Please check file ' },
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: '\u00e9tude.pdf' },
    { type: 'text', text: ' today' },
  ]);
  assert.equal(flattenBodyParts(normalized), expectedText);
  assert.deepEqual(extractCenterFileRefs(normalized), [
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: '\u00e9tude.pdf' },
  ]);
  assert.deepEqual(extractCenterFileRefs(null), []);
  assert.deepEqual(extractCenterFileRefs(undefined), []);

  // Mismatched expectedText rejected
  assert.throws(
    () => normalizeBodyParts(rawParts, 'wrong flattened text'),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // Max refs cap (16 allowed, 17 rejected)
  const makeRef = (n) => ({
    type: 'centerFile',
    libraryId: LIB_ID,
    fileId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    nameAtInsert: `file-${n}.txt`,
  });
  const sixteenRefs = Array.from({ length: CENTER_FILE_MAX_BODY_PARTS_REFS }, (_, i) => makeRef(i + 1));
  assert.equal(normalizeBodyParts(sixteenRefs).length, CENTER_FILE_MAX_BODY_PARTS_REFS);

  const seventeenRefs = [...sixteenRefs, makeRef(17)];
  assert.throws(
    () => normalizeBodyParts(seventeenRefs),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // Max parts cap (64 allowed, 65 rejected)
  const sixtyFourParts = Array.from({ length: CENTER_FILE_MAX_BODY_PARTS }, (_, i) => ({
    type: 'text',
    text: `p${i}`,
  }));
  assert.equal(normalizeBodyParts(sixtyFourParts).length, 1); // merged adjacent text parts after checking <= 64 input parts
  const sixtyFiveParts = [...sixtyFourParts, { type: 'text', text: 'overflow' }];
  assert.throws(
    () => normalizeBodyParts(sixtyFiveParts),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // Invalid UUIDs, bad names, extra keys, and unknown part types rejected
  for (const badParts of [
    [{ type: 'centerFile', libraryId: 'bad-uuid', fileId: FILE_ID_A, nameAtInsert: 'a.txt' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: 'not-a-uuid', nameAtInsert: 'a.txt' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: '../bad.txt' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'a.txt', extra: 1 }],
    [{ type: 'text', text: 'hi', extra: 1 }],
    [{ type: 'unknown', text: 'hi' }],
    'not-an-array',
  ]) {
    assert.throws(
      () => normalizeBodyParts(badParts),
      (err) => err?.code === 'INVALID_ARGUMENT',
      `expected normalizeBodyParts to reject ${JSON.stringify(badParts)}`,
    );
  }
});

test('web/src/center-files/bodyParts.ts and types.ts share single wire contract parity with center-contract/files.js', () => {
  // 1) Shared functions and constants are re-exported directly from center-contract/files.js
  assert.equal(webIsUuid, isUuid);
  assert.equal(webValidateCenterFileName, validateCenterFileName);
  assert.equal(webSafeDownloadFileName, safeDownloadFileName);
  assert.equal(webFlattenBodyParts, flattenBodyParts);
  assert.equal(webNormalizeBodyParts, normalizeBodyParts);
  assert.equal(webExtractCenterFileRefs, extractCenterFileRefs);

  assert.equal(WEB_CENTER_FILE_DEFAULT_MAX_BYTES, CENTER_FILE_DEFAULT_MAX_BYTES);
  assert.equal(WEB_CENTER_FILE_DEFAULT_QUOTA_BYTES, CENTER_FILE_DEFAULT_QUOTA_BYTES);
  assert.equal(WEB_CENTER_FILE_MCP_MAX_BYTES, CENTER_FILE_MCP_MAX_BYTES);
  assert.equal(WEB_CENTER_FILE_MCP_PART_MAX_BYTES, CENTER_FILE_MCP_PART_MAX_BYTES);
  assert.equal(WEB_CENTER_FILE_MAX_BODY_PARTS_REFS, CENTER_FILE_MAX_BODY_PARTS_REFS);
  assert.equal(WEB_CENTER_FILE_MAX_BODY_PARTS, CENTER_FILE_MAX_BODY_PARTS);
  assert.equal(WEB_CENTER_FILE_MAX_NAME_BYTES, CENTER_FILE_MAX_NAME_BYTES);
  assert.equal(WEB_CENTER_FILE_KINDS, CENTER_FILE_KINDS);
  assert.equal(WEB_CENTER_FILE_PREVIEW_KINDS, CENTER_FILE_PREVIEW_KINDS);
  assert.equal(WEB_CENTER_FILE_PRESENTATION_KIND, CENTER_FILE_PRESENTATION_KIND);
  assert.equal(WEB_CENTER_FILES_SSE_EVENT, CENTER_FILES_SSE_EVENT);

  // 2) 64 vs 65 adjacent text parts (checked BEFORE merging adjacent text)
  const sixtyFourTextParts = Array.from({ length: CENTER_FILE_MAX_BODY_PARTS }, (_, i) => ({
    type: 'text',
    text: `p${i}`,
  }));
  const sixtyFiveTextParts = [...sixtyFourTextParts, { type: 'text', text: 'overflow' }];
  const expectedMerged64 = [{ type: 'text', text: sixtyFourTextParts.map((p) => p.text).join('') }];

  assert.deepEqual(webNormalizeBodyParts(sixtyFourTextParts), normalizeBodyParts(sixtyFourTextParts));
  assert.deepEqual(webNormalizeBodyParts(sixtyFourTextParts), expectedMerged64);
  assert.deepEqual(webReadBodyParts(sixtyFourTextParts), expectedMerged64);

  assert.throws(
    () => normalizeBodyParts(sixtyFiveTextParts),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => webNormalizeBodyParts(sixtyFiveTextParts),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.equal(webReadBodyParts(sixtyFiveTextParts), undefined);

  // 3) Unexpected extra fields on text and centerFile parts rejected identically
  const extraFieldFixtures = [
    [{ type: 'text', text: 'hello', extra: 1 }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'spec.pdf', extra: true }],
  ];
  for (const fixture of extraFieldFixtures) {
    assert.throws(
      () => normalizeBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => webNormalizeBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.equal(webReadBodyParts(fixture), undefined);
  }

  // 4) Unpaired UTF-16 surrogates rejected in text, nameAtInsert, expectedText, and filenames
  const surrogatePartFixtures = [
    [{ type: 'text', text: 'bad\uD800text' }],
    [{ type: 'text', text: 'bad\uDC00text' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'bad\uD800.txt' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'bad\uDC00.txt' }],
  ];
  for (const fixture of surrogatePartFixtures) {
    assert.throws(
      () => normalizeBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => webNormalizeBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => flattenBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => webFlattenBodyParts(fixture),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.equal(webReadBodyParts(fixture), undefined);
  }
  assert.throws(
    () => normalizeBodyParts([{ type: 'text', text: 'ok' }], 'bad\uD800'),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => webNormalizeBodyParts([{ type: 'text', text: 'ok' }], 'bad\uD800'),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.equal(webReadBodyParts([{ type: 'text', text: 'ok' }], 'bad\uD800'), undefined);

  // 5) Filename edge cases (trimming, NFC normalization, padded dot segments, surrogates, byte cap)
  for (const [rawName, expectedName] of [
    ['  e\u0301tude.txt  ', '\u00e9tude.txt'],
    ['  report.pdf  ', 'report.pdf'],
    ['中'.repeat(85), '中'.repeat(85)],
  ]) {
    assert.equal(validateCenterFileName(rawName), expectedName);
    assert.equal(webValidateCenterFileName(rawName), expectedName);
  }
  for (const invalidName of [
    '',
    '   ',
    '.',
    '..',
    ' . ',
    ' .. ',
    '\treport.pdf',
    'dir/file.txt',
    'dir\\file.txt',
    'bidi\u202etxt.exe',
    'bad\uD800name.txt',
    'bad\uDC00name.txt',
    '中'.repeat(86),
    null,
  ]) {
    assert.throws(
      () => validateCenterFileName(invalidName),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => webValidateCenterFileName(invalidName),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
  }
  for (const rawDownload of [
    '  report.txt...  ',
    'CON',
    'con.txt',
    'bad\uD800name.txt',
    `${'汉'.repeat(100)}.pdf`,
  ]) {
    const expected = safeDownloadFileName(rawDownload);
    const actual = webSafeDownloadFileName(rawDownload);
    assert.equal(actual, expected);
    assert.equal(actual.isWellFormed(), true);
  }
  assert.throws(
    () => webSafeDownloadFileName(null),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // 6) Tolerant readBodyParts preserves valid historical payloads and returns undefined on invalid inputs
  const validRaw = [
    { type: 'text', text: 'See ' },
    { type: 'text', text: '' },
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: '  e\u0301tude.pdf  ' },
  ];
  const expectedFlattened = 'See @\u00e9tude.pdf';
  const readValid = webReadBodyParts(validRaw, expectedFlattened);
  assert.deepEqual(readValid, normalizeBodyParts(validRaw, expectedFlattened));
  assert.equal(webPartsToPlainText(readValid), expectedFlattened);
  assert.equal(webPartsToPlainText(null), '');
  assert.equal(webPartsToPlainText(undefined), '');
  assert.equal(webPartsToPlainText([]), '');

  for (const malformed of [
    null,
    undefined,
    'plain string',
    {},
    123,
    [{ type: 'unknown', text: 'x' }],
    [{ type: 'centerFile', libraryId: 'not-a-uuid', fileId: FILE_ID_A, nameAtInsert: 'a.txt' }],
    [{ type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: ' .. ' }],
  ]) {
    assert.equal(webReadBodyParts(malformed), undefined);
  }
  assert.equal(webReadBodyParts(validRaw, 'mismatched text'), undefined);
});

test('host-core/pending-store.js uses schema user_version === 2, migrates v1 -> v2, round-trips body_parts_json, and distinguishes identical text with different fileIds', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-pending-bodyparts-'));
  const freshDir = path.join(rootDir, 'fresh');
  const legacyDir = path.join(rootDir, 'legacy-v1');
  let store = null;
  try {
    // 1) Fresh store sets user_version === 2 and round-trips body_parts_json across restart
    store = openPendingStore(freshDir, 'dev-client');
    const bodyPartsA = [
      { type: 'text', text: 'Review ' },
      { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'spec.pdf' },
    ];
    const bodyPartsB = [
      { type: 'text', text: 'Review ' },
      { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_B, nameAtInsert: 'spec.pdf' },
    ];
    const roomPartsA = [
      { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'spec.pdf' },
    ];
    const roomPartsB = [
      { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_B, nameAtInsert: 'spec.pdf' },
    ];

    const primaryRec = store.enqueue({
      kind: 'primary',
      targetDeviceId: 'dev-host',
      botId: 'bot-1',
      requestId: 'req-file-1',
      text: 'Review @spec.pdf',
      bodyParts: bodyPartsA,
    });
    assert.deepEqual(primaryRec.bodyParts, bodyPartsA);

    // Idempotent re-enqueue with identical key, text, and fileId returns the same record
    const primaryDup = store.enqueue({
      kind: 'primary',
      targetDeviceId: 'dev-host',
      botId: 'bot-1',
      requestId: 'req-file-1',
      text: 'Review @spec.pdf',
      bodyParts: bodyPartsA,
    });
    assert.equal(primaryDup.id, primaryRec.id);

    // Identical text with a DIFFERENT fileId must collide via fingerprint -> REQUEST_CONFLICT
    assert.throws(
      () => store.enqueue({
        kind: 'primary',
        targetDeviceId: 'dev-host',
        botId: 'bot-1',
        requestId: 'req-file-1',
        text: 'Review @spec.pdf',
        bodyParts: bodyPartsB,
      }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );

    // Identical text WITHOUT bodyParts also differs in fingerprint -> REQUEST_CONFLICT
    assert.throws(
      () => store.enqueue({
        kind: 'primary',
        targetDeviceId: 'dev-host',
        botId: 'bot-1',
        requestId: 'req-file-1',
        text: 'Review @spec.pdf',
      }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );

    // Room kind round-trip and fingerprint conflict check
    const roomRec = store.enqueue({
      kind: 'room',
      targetDeviceId: 'dev-host',
      scopeId: 'room-1',
      messageId: 'msg-file-1',
      text: '@spec.pdf',
      bodyParts: roomPartsA,
    });
    assert.deepEqual(roomRec.bodyParts, roomPartsA);
    assert.throws(
      () => store.enqueue({
        kind: 'room',
        targetDeviceId: 'dev-host',
        scopeId: 'room-1',
        messageId: 'msg-file-1',
        text: '@spec.pdf',
        bodyParts: roomPartsB,
      }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );

    // Mismatched bodyParts vs text rejected
    assert.throws(
      () => store.enqueue({
        kind: 'primary',
        targetDeviceId: 'dev-host',
        botId: 'bot-1',
        requestId: 'req-mismatch',
        text: 'Review @other.pdf',
        bodyParts: bodyPartsA,
      }),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );

    store.close();
    store = null;

    // Inspect SQLite user_version and raw body_parts_json column directly
    const db = new DatabaseSync(path.join(freshDir, 'client-pending.sqlite'));
    try {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
      const storedRow = db.prepare('SELECT body_parts_json FROM pending_rows WHERE id = ?').get(primaryRec.id);
      assert.deepEqual(JSON.parse(storedRow.body_parts_json), bodyPartsA);
    } finally {
      db.close();
    }

    // Reopen and verify full round-trip through get() and list()
    store = openPendingStore(freshDir, 'dev-client');
    assert.deepEqual(store.get(primaryRec.id).bodyParts, bodyPartsA);
    assert.deepEqual(store.get(roomRec.id).bodyParts, roomPartsA);
    const listed = store.list({ limit: 10 }).items;
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.find((r) => r.id === primaryRec.id)?.bodyParts, bodyPartsA);
    assert.deepEqual(listed.find((r) => r.id === roomRec.id)?.bodyParts, roomPartsA);
    store.close();
    store = null;

    // 2) Migrating a legacy schema v1 database upgrades user_version to 2 and adds body_parts_json
    fs.mkdirSync(legacyDir, { recursive: true });
    {
      const legacyDb = new DatabaseSync(path.join(legacyDir, 'client-pending.sqlite'));
      try {
        legacyDb.exec(`
          CREATE TABLE pending_identity (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            device_id TEXT NOT NULL
          );
          CREATE TABLE pending_rows (
            id TEXT PRIMARY KEY,
            device_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('primary', 'room')),
            target_device_id TEXT NOT NULL,
            bot_id TEXT,
            scope_id TEXT,
            request_id TEXT,
            message_id TEXT,
            text TEXT NOT NULL,
            reply_to TEXT,
            fingerprint TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'unconfirmed', 'accepted', 'rejected')),
            receipt_json TEXT,
            last_error_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX idx_pending_primary_key ON pending_rows(target_device_id, bot_id, request_id)
            WHERE kind = 'primary';
          CREATE UNIQUE INDEX idx_pending_room_key ON pending_rows(target_device_id, scope_id, message_id)
            WHERE kind = 'room';
          INSERT INTO pending_identity (id, device_id) VALUES (1, 'dev-client');
          PRAGMA user_version = 1;
        `);
      } finally {
        legacyDb.close();
      }
    }

    store = openPendingStore(legacyDir, 'dev-client');
    const migratedRec = store.enqueue({
      kind: 'primary',
      targetDeviceId: 'dev-host',
      botId: 'bot-1',
      requestId: 'req-v1-to-v2',
      text: 'Review @spec.pdf',
      bodyParts: bodyPartsA,
    });
    assert.deepEqual(migratedRec.bodyParts, bodyPartsA);
    store.close();
    store = null;

    const upgradedDb = new DatabaseSync(path.join(legacyDir, 'client-pending.sqlite'));
    try {
      assert.equal(upgradedDb.prepare('PRAGMA user_version').get().user_version, 2);
    } finally {
      upgradedDb.close();
    }
  } finally {
    store?.close();
    removeDirSafe(rootDir);
  }
});

test('host-core/remote-live-protocol.js center-files-v1 extension preserves bodyParts & center-file-published for capable peers and strips them cleanly for legacy peers', () => {
  // 1) Extension header parsing, formatting, and intersection
  assert.equal(LIVE_EXT_CENTER_FILES, 'center-files-v1');
  assert.equal(ALL_LIVE_EXTENSIONS.centerFiles, true);
  assert.equal(Boolean(NO_LIVE_EXTENSIONS.centerFiles), false);

  const parsedExt = parseLiveExtensionsHeader('durable-waits-v1, center-files-v1');
  assert.equal(parsedExt.durableWaits, true);
  assert.equal(parsedExt.centerFiles, true);
  assert.equal(formatLiveExtensionsHeader({ centerFiles: true }), 'center-files-v1');
  assert.equal(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, { centerFiles: true }).centerFiles, true);
  assert.equal(Boolean(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, NO_LIVE_EXTENSIONS).centerFiles), false);

  // 2) Build a realistic live state via projectLiveState with user bodyParts, top-level & codemode
  //    center-file-published cards, a live completed tool slot, and a non-file todo presentation.
  const userBodyParts = [
    { type: 'text', text: 'Check ' },
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'design.png' },
  ];
  const topPublished = makePublishedPresentation({ fileId: FILE_ID_B, name: 'summary.pdf', sha256: SHA256_A });
  const nestedPublished = makePublishedPresentation({ fileId: FILE_ID_C, name: 'chart.png', kindCategory: 'image', mime: 'image/png', previewKind: 'image', sha256: SHA256_B });
  const todoPresentation = {
    kind: 'todo',
    version: 1,
    installationId: 'todo-inst',
    tasks: [{ id: 1, subject: 'Ship Center Files', status: 'in_progress' }],
  };

  const view = {
    entries: [
      {
        id: 10,
        kind: 'host.user-message',
        data: {
          userText: 'Check @design.png',
          bodyParts: userBodyParts,
        },
        model: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Check @design.png' },
              {
                type: 'text',
                text: HOST_CENTER_FILES_DATA_PREFIX + JSON.stringify({
                  files: [{ libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'design.png' }],
                }),
              },
            ],
            timestamp: 1_730_000_000_000,
          },
        ],
      },
      {
        id: 11,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call_pub', name: 'center_file_upload_workspace', arguments: { path: 'summary.pdf' } },
              { type: 'toolCall', id: 'call_cm', name: 'codemode', arguments: { code: '...' } },
              { type: 'toolCall', id: 'call_todo', name: 'todo_write', arguments: {} },
            ],
            timestamp: 1_730_000_000_200,
          },
        ],
      },
      {
        id: 12,
        kind: 'pi.tool_result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call_pub',
            toolName: 'center_file_upload_workspace',
            isError: false,
            content: [{ type: 'text', text: '{"ok":true}' }],
            details: { presentation: topPublished },
          },
        ],
      },
      {
        id: 13,
        kind: 'pi.tool_result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call_cm',
            toolName: 'codemode',
            isError: false,
            content: [{ type: 'text', text: 'done' }],
            details: {
              calls: [
                { id: 1, name: 'center_file_upload_workspace', status: 'ok', presentation: nestedPublished },
                // Untrusted tool attempting to forge center-file-published must be dropped by projection
                { id: 2, name: 'bash', status: 'ok', presentation: nestedPublished },
              ],
            },
          },
        ],
      },
      {
        id: 14,
        kind: 'pi.tool_result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call_todo',
            toolName: 'todo_write',
            isError: false,
            content: [{ type: 'text', text: 'updated' }],
            details: { presentation: todoPresentation },
          },
        ],
      },
    ],
    docs: {
      'pi.live': {
        run: null,
        tools: [
          {
            callId: 'slot_pub',
            name: 'center_file_upload_workspace',
            status: 'done',
            output: 'uploaded',
            summary: { isError: false },
            details: { presentation: topPublished },
          },
        ],
        nestedTools: [],
      },
      'pi.inbox': { items: [] },
    },
  };

  const state = projectLiveState(view);
  const snapshot = {
    type: 'snapshot',
    botId: 'bot-files',
    conversationId: 'conv-files',
    sequence: 1,
    state,
  };
  const target = { kind: 'primary', botId: 'bot-files' };

  // Verify projection stripped untrusted bash presentation while preserving trusted ones
  assert.deepEqual(state.history[0].messages[0].bodyParts, userBodyParts);
  assert.equal(state.history[0].messages[0].text, 'Check @design.png');
  assert.deepEqual(state.history[2].messages[0].presentation, topPublished);
  assert.deepEqual(state.history[3].messages[0].nestedCalls[0].presentation, nestedPublished);
  assert.equal('presentation' in state.history[3].messages[0].nestedCalls[1], false);
  assert.deepEqual(state.tools[0].presentation, topPublished);

  // 3) Capable peer (with center-files-v1): preserves bodyParts & center-file-published & validates cleanly
  const forCapable = projectLiveSnapshotForPeer(snapshot, ALL_LIVE_EXTENSIONS);
  const normalizedCapable = normalizeLiveSnapshot(structuredClone(forCapable), target, {
    liveExtensions: ALL_LIVE_EXTENSIONS,
  });
  assert.deepEqual(normalizedCapable.state.history[0].messages[0].bodyParts, userBodyParts);
  assert.deepEqual(normalizedCapable.state.history[2].messages[0].presentation, topPublished);
  assert.deepEqual(normalizedCapable.state.history[3].messages[0].nestedCalls[0].presentation, nestedPublished);
  assert.deepEqual(normalizedCapable.state.history[4].messages[0].presentation, todoPresentation);
  assert.deepEqual(normalizedCapable.state.tools[0].presentation, topPublished);

  // UI turn model parses both user bodyParts and deduplicated publishedFiles (top-level + codemode nested)
  const capableTurns = parseHistoryEntries(normalizedCapable.state.history, 0);
  assert.equal(capableTurns.length, 2);
  assert.deepEqual(capableTurns[0].bodyParts, userBodyParts);
  assert.deepEqual(
    capableTurns[1].publishedFiles?.map((item) => item.fileId),
    [FILE_ID_B, FILE_ID_C],
  );

  // 4) Legacy peer (without center-files-v1): strips bodyParts & center-file-published without mutating input
  const legacyExtensions = { durableWaits: true, hostSources: true, googleSetupRevision: true };
  const snapshotBeforeDowngrade = structuredClone(snapshot);
  const forLegacy = projectLiveSnapshotForPeer(snapshot, legacyExtensions);
  assert.deepEqual(snapshot, snapshotBeforeDowngrade, 'projectLiveSnapshotForPeer must not mutate input');

  assert.equal('bodyParts' in forLegacy.state.history[0].messages[0], false);
  assert.equal(forLegacy.state.history[0].messages[0].text, 'Check @design.png');
  assert.equal('presentation' in forLegacy.state.history[2].messages[0], false);
  assert.equal('presentation' in forLegacy.state.history[3].messages[0].nestedCalls[0], false);
  assert.deepEqual(forLegacy.state.history[4].messages[0].presentation, todoPresentation);
  assert.equal('presentation' in forLegacy.state.tools[0], false);

  // Downgraded snapshot passes strict legacy wire validation
  const normalizedLegacy = normalizeLiveSnapshot(structuredClone(forLegacy), target, {
    liveExtensions: legacyExtensions,
  });
  assert.equal('bodyParts' in normalizedLegacy.state.history[0].messages[0], false);
  assert.equal('presentation' in normalizedLegacy.state.history[2].messages[0], false);

  const legacyTurns = parseHistoryEntries(normalizedLegacy.state.history, 0);
  assert.equal(legacyTurns[0].bodyParts, undefined);
  assert.equal(legacyTurns[0].text, 'Check @design.png');
  assert.equal(legacyTurns[1].publishedFiles, undefined);

  // 5) Unstripped frames MUST be rejected by legacy peers and forged frames MUST be rejected even with center-files-v1
  assert.throws(
    () => normalizeLiveSnapshot(structuredClone(snapshot), target, { liveExtensions: legacyExtensions }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  const forgedToolFrame = structuredClone(snapshot);
  forgedToolFrame.state.history[2].messages[0].toolName = 'bash';
  assert.throws(
    () => normalizeLiveSnapshot(forgedToolFrame, target, { liveExtensions: ALL_LIVE_EXTENSIONS }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  const failedPublishFrame = structuredClone(snapshot);
  failedPublishFrame.state.history[2].messages[0].isError = true;
  assert.throws(
    () => normalizeLiveSnapshot(failedPublishFrame, target, { liveExtensions: ALL_LIVE_EXTENSIONS }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  const forgedAssistantBodyParts = structuredClone(snapshot);
  forgedAssistantBodyParts.state.history[1].messages[0].bodyParts = userBodyParts;
  assert.throws(
    () => normalizeLiveSnapshot(forgedAssistantBodyParts, target, { liveExtensions: ALL_LIVE_EXTENSIONS }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
});

test('host-core/runtime-history.js strips base64 image blocks from toolResult (direct and nested Code Mode) and injected Center Files data blocks before UI history projection', async () => {
  const userBodyParts = [
    { type: 'text', text: 'Inspect ' },
    { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'photo.png' },
  ];
  const userEntry = {
    id: 1,
    kind: 'host.user-message',
    data: {
      userText: 'Inspect @photo.png',
      bodyParts: userBodyParts,
    },
    model: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect @photo.png' },
          {
            type: 'text',
            text: HOST_CENTER_FILES_DATA_PREFIX + JSON.stringify({
              files: [{ libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'photo.png' }],
            }),
          },
        ],
      },
    ],
  };

  // Direct center_file_read_image toolResult carrying base64 image in both content and structuredOutput
  const directImageToolEntry = {
    id: 2,
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'call_read_img',
        toolName: 'center_file_read_image',
        isError: false,
        content: [
          { type: 'text', text: JSON.stringify({ fileId: FILE_ID_A, name: 'photo.png', width: 1, height: 1 }) },
          { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
        ],
        structuredOutput: {
          isError: false,
          content: [
            { type: 'text', text: 'metadata' },
            { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
          ],
        },
      },
    ],
  };

  // Nested Code Mode toolResult carrying base64 image blocks inside content, details.calls, and structuredOutput
  const codemodeImageToolEntry = {
    id: 3,
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'call_codemode_img',
        toolName: 'codemode',
        isError: false,
        content: [
          { type: 'text', text: 'codemode completed' },
          { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
        ],
        details: {
          calls: [
            {
              id: 1,
              name: 'center_file_read_image',
              status: 'ok',
              result: {
                content: [
                  { type: 'text', text: 'nested meta', data: 'non-image-data-preserved' },
                  { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
                ],
              },
            },
          ],
        },
        structuredOutput: {
          nested: [
            {
              blocks: [
                { type: 'image', mimeType: 'image/png', data: PNG_1X1_BASE64 },
              ],
            },
          ],
        },
      },
    ],
  };

  // 1) Direct stripAttachmentData checks (without mutating durable source entries)
  const strippedUser = stripAttachmentData(userEntry);
  assert.equal(strippedUser.model[0].content.length, 1);
  assert.equal(strippedUser.model[0].content[0].text, 'Inspect @photo.png');
  assert.deepEqual(strippedUser.data.bodyParts, userBodyParts);
  assert.equal(userEntry.model[0].content.length, 2, 'original durable entry must not be mutated');

  const strippedDirect = stripAttachmentData(directImageToolEntry);
  assert.equal(JSON.stringify(strippedDirect).includes(PNG_1X1_BASE64), false);
  assert.deepEqual(strippedDirect.model[0].content[1], { type: 'image', mimeType: 'image/png' });
  assert.deepEqual(strippedDirect.model[0].structuredOutput.content[1], { type: 'image', mimeType: 'image/png' });
  assert.equal(directImageToolEntry.model[0].content[1].data, PNG_1X1_BASE64, 'original toolResult content must stay intact');

  const strippedCodemode = stripAttachmentData(codemodeImageToolEntry);
  assert.equal(JSON.stringify(strippedCodemode).includes(PNG_1X1_BASE64), false);
  assert.deepEqual(strippedCodemode.model[0].content[1], { type: 'image', mimeType: 'image/png' });
  assert.deepEqual(
    strippedCodemode.model[0].details.calls[0].result.content[0],
    { type: 'text', text: 'nested meta', data: 'non-image-data-preserved' },
  );
  assert.deepEqual(
    strippedCodemode.model[0].details.calls[0].result.content[1],
    { type: 'image', mimeType: 'image/png' },
  );
  assert.deepEqual(
    strippedCodemode.model[0].structuredOutput.nested[0].blocks[0],
    { type: 'image', mimeType: 'image/png' },
  );
  assert.equal(
    codemodeImageToolEntry.model[0].details.calls[0].result.content[1].data,
    PNG_1X1_BASE64,
    'original codemode durable entry must stay intact',
  );

  // 2) Full readPrimaryHistory projection (both non-chunked and chunked) strips all base64 image payloads
  const storedEntries = [userEntry, directImageToolEntry, codemodeImageToolEntry];
  const conversation = {
    id: 42,
    async entries(query, limit, cursor) {
      if (query.order === 'descending') {
        return { items: [...storedEntries].reverse(), next: null };
      }
      const start = cursor?.index ?? 0;
      const items = storedEntries.slice(start, start + limit);
      const next = start + items.length < storedEntries.length ? { index: start + items.length } : null;
      return { items, next };
    },
  };

  const page = await readPrimaryHistory(conversation, { limit: 20 }, undefined, { sessionState: null });
  assert.equal(page.items.length, 3);
  assert.equal(JSON.stringify(page.items).includes(PNG_1X1_BASE64), false);
  assert.equal(JSON.stringify(page.items).includes(HOST_CENTER_FILES_DATA_PREFIX), false);

  const chunkedPage = await readPrimaryHistory(conversation, { limit: 20, chunked: true }, undefined, { sessionState: null });
  assert.equal(chunkedPage.items.length, 3);
  assert.equal(JSON.stringify(chunkedPage.items).includes(PNG_1X1_BASE64), false);
  assert.equal(JSON.stringify(chunkedPage.items).includes(HOST_CENTER_FILES_DATA_PREFIX), false);

  // Verify literal user text starting with HOST_CENTER_FILES_DATA_PREFIX at index 0 is NOT mistakenly stripped
  const literalPrefixText = `${HOST_CENTER_FILES_DATA_PREFIX}@photo.png`;
  const literalPrefixEntry = {
    id: 4,
    kind: 'host.user-message',
    data: {
      userText: literalPrefixText,
      bodyParts: [
        { type: 'text', text: HOST_CENTER_FILES_DATA_PREFIX },
        { type: 'centerFile', libraryId: LIB_ID, fileId: FILE_ID_A, nameAtInsert: 'photo.png' },
      ],
    },
    model: [
      {
        role: 'user',
        content: [
          { type: 'text', text: literalPrefixText },
          { type: 'text', text: `${HOST_CENTER_FILES_DATA_PREFIX}{"files":[]}` },
        ],
      },
    ],
  };
  const strippedLiteral = stripAttachmentData(literalPrefixEntry);
  assert.equal(strippedLiteral.model[0].content.length, 1);
  assert.equal(strippedLiteral.model[0].content[0].text, literalPrefixText);
});
