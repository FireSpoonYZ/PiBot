import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDesktopUiStore } from '../../host-core/desktop-ui-store.js';

test('ui_get hides old drafts; profile edits preserve them on disk and ui_set cannot change them', t => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'pibot-retired-drafts-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  const fresh = openDesktopUiStore({ dataRoot });
  const initial = fresh.get();
  fresh.close();
  const legacy = { 'old-chat': { text: 'private', files: [] } };
  const db = new DatabaseSync(path.join(dataRoot, 'desktop-ui.sqlite'));
  try {
    db.prepare('UPDATE ui_state SET state_json = ? WHERE id = 1').run(JSON.stringify({ ...initial.state, drafts: legacy }));
    const store = openDesktopUiStore({ dataRoot });
    try {
      assert.deepEqual(store.get(), initial);
      const profile = { id: 'test', title: 'Test', kind: 'local', url: 'http://127.0.0.1:12345/' };
      const state = { ...initial.state, profiles: [profile] };
      const saved = store.replace({ expectedRevision: initial.revision, state });
      assert.deepEqual(saved.state, state);
      assert.equal('drafts' in saved.state, false);
      assert.throws(() => store.replace({ expectedRevision: saved.revision, state: { ...state, drafts: {} } }), { code: 'INVALID_ARGUMENT' });
      assert.deepEqual(store.get(), saved);
      const row = db.prepare('SELECT state_json FROM ui_state WHERE id = 1').get();
      assert.deepEqual(JSON.parse(row.state_json).drafts, legacy);
    } finally { store.close(); }
  } finally { db.close(); }
});
