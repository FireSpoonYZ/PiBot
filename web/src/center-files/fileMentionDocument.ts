import { Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import { Slice, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model';
import type { BodyPart, CenterFileRefPart } from './types';

export function mentionExtensions(renderChip: (ref: CenterFileRefPart) => HTMLElement) {
  return [
    Document, Paragraph, Text, UndoRedo,
    Node.create({
      name: 'centerFile',
      group: 'inline',
      inline: true,
      atom: true,
      selectable: false,
      addAttributes: () => ({ libraryId: {}, fileId: {}, nameAtInsert: {} }),
      renderHTML: ({ node }) => renderChip(fileRef(node)),
      renderText: ({ node }) => '@' + node.attrs.nameAtInsert,
    }),
  ];
}

function fileRef(node: ProseMirrorNode): CenterFileRefPart {
  const { libraryId, fileId, nameAtInsert } = node.attrs;
  return { type: 'centerFile', libraryId, fileId, nameAtInsert };
}

export function partsToDoc(parts: readonly BodyPart[]): JSONContent {
  let line: JSONContent[] = [];
  const content = [{ type: 'paragraph', content: line }];
  for (const part of parts) {
    if (part.type === 'centerFile') {
      line.push({ type: 'centerFile', attrs: { ...part } });
      continue;
    }
    part.text.split(/\r\n?|\n/).forEach((text, index) => {
      if (index) {
        line = [];
        content.push({ type: 'paragraph', content: line });
      }
      if (text) line.push({ type: 'text', text });
    });
  }
  return { type: 'doc', content };
}

export function docToParts(doc: ProseMirrorNode): BodyPart[] {
  const parts: BodyPart[] = [];
  let text = '';
  doc.forEach((line, _offset, index) => {
    if (index) text += '\n';
    line.forEach(node => {
      if (node.isText) {
        text += node.text;
      } else {
        if (text) parts.push({ type: 'text', text });
        text = '';
        parts.push(fileRef(node));
      }
    });
  });
  if (text) parts.push({ type: 'text', text });
  return parts;
}

// Open both ends so the first and last lines join the text around the selection.
export function mentionSlice(schema: Schema, parts: readonly BodyPart[]): Slice {
  return new Slice(schema.nodeFromJSON(partsToDoc(parts)).content, 1, 1);
}
