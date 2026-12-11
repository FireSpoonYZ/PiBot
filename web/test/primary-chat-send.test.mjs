import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { flattenBodyParts, normalizeBodyParts } from '../../center-contract/files.js';
import { canDispatchPrimaryChatSlash, preparePrimaryChatSend } from '../src/composer-enhancements/primaryChatSend.ts';
import { useUnifiedSlashAutocomplete } from '../src/composer-enhancements/unifiedSlash.ts';

const draft = { text: '', bodyParts: [], attachments: [], pastedTexts: [] };
const file = {
  type: 'centerFile', nameAtInsert: 'report.md',
  fileId: '00000000-0000-4000-8000-000000000001', libraryId: '00000000-0000-4000-8000-000000000002',
};
const textPart = text => ({ type: 'text', text });
const pill = { id: 'paste-1', name: 'pasted-text-1', lines: 1, chars: 3, content: '```' };
const block = '[pasted-text-1 · 1 lines, 3 chars]\n````\n```\n````';
const image = { id: 'a'.repeat(64), name: 'image.png' };
const pathLines = ['[文件路径引用，未上传] D:\\one', '[File path reference, not uploaded] /two'];
const prepare = (fields, options) => preparePrimaryChatSend({ ...draft, ...fields }, options);

test('the same decorated draft sends the same text with and without structured Center files', () => {
  const fields = {
    text: '  Use @report.md now!\n', taskPrefix: '[task]\n', quoteText: '  first\rsecond\r\n\n4\r5\n6\n7 ',
    pastedTexts: [pill], filePathLines: pathLines, attachments: [image, { id: 'b'.repeat(64) }],
  };
  const prefix = '[task]\n> first\n> second\n> \n> 4\n> 5\n> 6\n\n';
  const suffix = `\n\n${block}\n${pathLines.join('\n')}`;
  const rawText = 'Use @report.md now!';
  const text = prefix + rawText + suffix;
  const payload = { text, attachments: fields.attachments.map(a => a.id) };
  assert.deepEqual(prepare(fields), { kind: 'message', rawText, payload });
  const bodyParts = [textPart('  Use '), file, textPart(' now'), textPart('!\n')];
  const rich = prepare({ ...fields, bodyParts });
  const expectedParts = [textPart(prefix + 'Use '), file, textPart(' now!' + suffix)];
  assert.deepEqual(rich, { kind: 'message', rawText, payload: { ...payload, bodyParts: expectedParts } });
  assert.deepEqual(normalizeBodyParts(rich.payload.bodyParts, rich.payload.text), expectedParts);
  assert.equal(flattenBodyParts(bodyParts), fields.text); // the editable draft was not decorated
});

test('structured text comes from the normalized parts, not a separately decorated draft string', () => {
  const chip = { ...file, nameAtInsert: 'cafe\u0301.md' };
  const { payload } = prepare({ text: '/clear', bodyParts: [chip], pastedTexts: [pill] });
  assert.deepEqual(payload.bodyParts, [{ ...chip, nameAtInsert: 'café.md' }, textPart('\n\n' + block)]);
  assert.equal(payload.text, flattenBodyParts(payload.bodyParts));
});

test('only the quote has a six-line limit; neither a long single quoted line nor the message body is clipped', () => {
  const longLine = 'ab🤖'.repeat(700);
  const text = Array(8).fill(longLine).join('\r\n');
  assert.deepEqual(prepare({ text, quoteText: longLine }), {
    kind: 'message', rawText: text, payload: { text: `> ${longLine}\n\n${text}` },
  });
});

test('no draft, image-only, chip-only and paste-only keep their wire shapes and separators', () => {
  assert.equal(prepare({ text: '\n ', taskPrefix: '[task]\n', quoteText: 'q', filePathLines: pathLines }), null);
  assert.deepEqual(prepare({ attachments: [image] }), {
    kind: 'message', rawText: '', payload: { text: '', attachments: [image.id] },
  });
  assert.deepEqual(prepare({ attachments: [image], quoteText: 'q', filePathLines: pathLines }).payload, {
    text: `> q\n${pathLines.join('\n')}`, attachments: [image.id],
  });
  assert.deepEqual(prepare({ bodyParts: [file] }), {
    kind: 'message', rawText: '@report.md', payload: { text: '@report.md', bodyParts: [file] },
  });
  assert.deepEqual(prepare({ taskPrefix: '[task]\n', pastedTexts: [pill] }), {
    kind: 'message', rawText: '', payload: { text: '[task]\n' + block },
  });
});

test('only bare supported slash commands dispatch; automatic task context does not mask a command', () => {
  for (const [text, kind, command] of [
    [' /clear\n', 'command', '/clear'], ['/compact', 'command', '/compact'],
    ['/Model', 'shortcut', '/model'], [' /CONTEXT ', 'shortcut', '/context'],
  ]) {
    assert.deepEqual(prepare({ text, taskPrefix: '[task]\n' }), { kind, command });
    for (const extra of [
      { quoteText: 'q' }, { attachments: [image] }, { pastedTexts: [pill] },
      { filePathLines: pathLines }, { bodyParts: [textPart(text), file] },
    ]) {
      const send = prepare({ text, ...extra });
      assert.equal(send.kind, 'message');
      assert.ok(send.payload.text.includes(text.trim()));
    }
  }
  for (const text of ['/CLEAR', '/clear now', '/skill', '/mod']) {
    assert.deepEqual(prepare({ text }), { kind: 'message', rawText: text, payload: { text } });
  }
  assert.equal(prepare({ text: '/model' }, { includeModel: false }).kind, 'message');
  assert.equal(prepare({ text: '/context' }, { includeContext: false }).kind, 'message');
});

function keyboard(text, extra = {}) {
  const calls = [];
  let slash;
  function Probe() {
    slash = useUnifiedSlashAutocomplete({
      text, disabled: false, allowTypedCommands: canDispatchPrimaryChatSlash({ ...draft, ...extra }),
      onRun: command => calls.push(command), onText: next => calls.push(`text:${next}`),
      onOpenModel: () => calls.push('model'), skills: [{ name: 'probe' }],
    });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  function press(key, options) {
    const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, nativeEvent: {}, ...options };
    const consumed = slash.onKeyDown(event);
    assert.equal(event.defaultPrevented, consumed);
    return consumed;
  }
  return { calls, slash, key: press };
}

test('typed Enter cannot bypass the send rule; explicit completion, UI choices and skills remain available', () => {
  for (const [text, extra] of [['/CLEAR', {}], ['/clear', { quoteText: 'q' }], ['/mo', { attachments: [image] }]]) {
    const ui = keyboard(text, extra);
    assert.equal(ui.key('Enter'), false);
    assert.deepEqual(ui.calls, []);
    assert.equal(ui.key('Tab'), true);
    assert.deepEqual(ui.calls, [text === '/mo' ? 'text:/model' : 'text:/clear']);
  }
  const bare = keyboard('/clear');
  assert.equal(bare.key('Enter', { nativeEvent: { isComposing: true } }), false);
  assert.equal(bare.key('Enter', { keyCode: 229 }), false);
  assert.equal(bare.key('Enter', { shiftKey: true }), false);
  assert.equal(bare.key('Enter'), true);
  assert.deepEqual(bare.calls, ['/clear']);
  const model = keyboard('/mo', { pastedTexts: [pill] });
  model.slash.choose(model.slash.matches.findIndex(item => item.name === '/model'));
  assert.deepEqual(model.calls, ['text:', 'model']);
  const skill = keyboard('/probe', { attachments: [image] });
  assert.equal(skill.key('Enter'), true);
  assert.deepEqual(skill.calls, ['text:/probe ']);
});
