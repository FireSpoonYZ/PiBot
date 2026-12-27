import { randomUUID } from 'node:crypto';

const MAX_POSITIONS = 65_536;
const DEFAULT_BOT_GROUPS = JSON.stringify({
  revision: 0,
  groups: [{ id: 'ungrouped', name: '', keys: [] }, { id: 'inactive', name: '', keys: [] }],
  previous: {},
});

export function readingSyncStore(db, transaction) {
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_sync_group (
        id INTEGER PRIMARY KEY CHECK(id = 1), group_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, pins TEXT NOT NULL DEFAULT '[]',
        bot_groups TEXT NOT NULL DEFAULT '${DEFAULT_BOT_GROUPS}'
      );
      CREATE TABLE IF NOT EXISTS reading_sync_positions (
        key TEXT PRIMARY KEY, position INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    const columns = db.prepare('PRAGMA table_info(reading_sync_group)').all();
    if (!columns.some(column => column.name === 'bot_groups')) {
      db.exec(`ALTER TABLE reading_sync_group ADD COLUMN bot_groups TEXT NOT NULL DEFAULT '${DEFAULT_BOT_GROUPS}'`);
    }
    db.prepare('INSERT OR IGNORE INTO reading_sync_group (id, group_id) VALUES (1, ?)').run(randomUUID());
  });

  const advance = db.prepare(`INSERT INTO reading_sync_positions (key, position) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET position = excluded.position WHERE excluded.position > position`);
  const requested = db.prepare(`SELECT key, position FROM reading_sync_positions WHERE key IN (SELECT value FROM json_each(?))`);

  return {
    syncReading({ groupId, keys, updates = [], pins, botGroups }) {
      return transaction(() => {
        const group = db.prepare('SELECT group_id, revision, pins, bot_groups FROM reading_sync_group WHERE id = 1').get();
        let currentBotGroups = JSON.parse(group.bot_groups);
        const requestedKeys = new Set(keys);
        if (groupId === group.group_id) {
          for (const { key, position } of updates) {
            requestedKeys.add(key);
            advance.run(key, position);
          }
          // Never evict an existing high-water mark to make room for arbitrary new hashes.
          if (updates.length && db.prepare('SELECT count(*) AS n FROM reading_sync_positions').get().n > MAX_POSITIONS) {
            throw Object.assign(new Error('Reading position limit exceeded'), { code: 'PAYLOAD_TOO_LARGE' });
          }
          if (pins?.revision === group.revision) {
            group.revision++;
            group.pins = JSON.stringify(pins.keys);
            db.prepare('UPDATE reading_sync_group SET revision = ?, pins = ? WHERE id = 1').run(group.revision, group.pins);
          }
          if (botGroups?.revision === currentBotGroups.revision) {
            currentBotGroups = {
              revision: currentBotGroups.revision + 1,
              groups: botGroups.groups,
              previous: botGroups.previous,
            };
            db.prepare('UPDATE reading_sync_group SET bot_groups = ? WHERE id = 1').run(JSON.stringify(currentBotGroups));
          }
        }
        const positions = {};
        for (const { key, position } of requested.all(JSON.stringify([...requestedKeys]))) positions[key] = position;
        return {
          enabled: true,
          groupId: group.group_id,
          positions,
          pins: { revision: group.revision, keys: JSON.parse(group.pins) },
          botGroups: currentBotGroups,
        };
      }, updates.length || pins || botGroups ? 'IMMEDIATE' : 'DEFERRED');
    },
  };
}
