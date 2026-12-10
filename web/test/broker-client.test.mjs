import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopClient, DesktopRemoteError, DesktopViewApiImpl } from '../../desktop/web/src/api.ts';
import { createMobileRemoteClient } from '../../mobile/web/src/remote-client.ts';

test('broker clients preserve transport-specific capabilities and share the remote error constructor', async (t) => {
  const desktop = createDesktopClient();
  assert.ok(desktop instanceof DesktopViewApiImpl);
  assert.equal(desktop.taskChangeFeedAvailable, true);
  assert.equal(desktop.botDirectoryChangeFeedAvailable, true);
  assert.equal(typeof desktop.pickImages, 'function');

  const transport = {
    request: assert.fail,
    observe: assert.fail,
    unobserve: assert.fail,
    pickFile: assert.fail,
    async pickImages(source) {
      assert.equal(this, transport);
      assert.equal(source, 'clipboard');
      return [];
    },
  };
  const custom = new DesktopViewApiImpl(transport);
  assert.equal(custom.taskChangeFeedAvailable, false);
  assert.equal(custom.botDirectoryChangeFeedAvailable, false);
  const { pickImages } = custom;
  assert.deepEqual(await pickImages('clipboard'), []);

  const mobile = createMobileRemoteClient();
  t.after(() => mobile.dispose());
  assert.equal(mobile.api.taskChangeFeedAvailable, true);
  assert.equal(mobile.api.botDirectoryChangeFeedAvailable, true);
  assert.equal(mobile.api.pickImages, undefined);
  await assert.rejects(mobile.api.pickFile(), (error) => {
    assert.equal(error.constructor, DesktopRemoteError);
    assert.equal(error.code, 'FILE_PICK_UNSUPPORTED');
    assert.equal(error.outcome, 'not-sent');
    return true;
  });
});
