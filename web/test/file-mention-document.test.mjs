import assert from 'node:assert/strict';
import test from 'node:test';
import { getSchema } from '@tiptap/core';
import { EditorState, Selection, TextSelection } from '@tiptap/pm/state';
import { docToParts, mentionExtensions, mentionSlice, partsToDoc } from '../src/center-files/fileMentionDocument.ts';

const schema = getSchema(mentionExtensions(() => { throw new Error('unexpected DOM rendering'); }));
const text = value => ({ type: 'text', text: value });
const file = { type: 'centerFile', libraryId: 'lib', fileId: 'file', nameAtInsert: '报告.pdf' };

test('draft paragraphs round-trip empty lines, literal text and adjacent file references', () => {
  for (const parts of [[], [text('\n\n')], [text('<b>\n'), file, file, text('  \n\n')]]) {
    assert.deepEqual(docToParts(schema.nodeFromJSON(partsToDoc(parts))), parts);
  }
});

test('Shift+Enter moves the caret to the new paragraph, including after a file and on repeated breaks', () => {
  const doc = schema.nodeFromJSON(partsToDoc([text('你好'), file]));
  let state = EditorState.create({ doc, selection: Selection.atEnd(doc) });
  for (let i = 1; i <= 2; i++) {
    state = state.apply(state.tr.replaceSelection(mentionSlice(schema, [text('\n')])));
    assert.equal(state.selection.$from.index(0), i);
    assert.equal(state.selection.$from.parentOffset, 0);
  }
  state = state.apply(state.tr.insertText('next'));
  assert.deepEqual(docToParts(state.doc), [text('你好'), file, text('\n\nnext')]);
});

test('multiline paste replaces the selected file, preserving surrounding text and caret', () => {
  const doc = schema.nodeFromJSON(partsToDoc([text('a'), file, text('b')]));
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, 2, 3) });
  const tr = state.tr.replaceSelection(mentionSlice(schema, [text('X\r\nY')]));
  assert.deepEqual(docToParts(tr.doc), [text('aX\nYb')]);
  assert.equal(tr.selection.$from.parentOffset, 1);
});
