import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8');

function skipStringOrComment(src, index) {
  const ch = src[index];
  const next = src[index + 1];
  if (ch === '/' && next === '/') {
    const nl = src.indexOf('\n', index + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const end = src.indexOf('*/', index + 2);
    assert.notEqual(end, -1, 'Unterminated block comment');
    return end + 2;
  }
  if (ch === "'" || ch === '"' || ch === '`') {
    const quote = ch;
    let i = index + 1;
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === quote) return i + 1;
      i += 1;
    }
    assert.fail(`Unterminated string literal starting with ${quote}`);
  }
  return -1;
}

function findMatchingClose(src, openIdx, openChar, closeChar) {
  assert.equal(src[openIdx], openChar, `Expected '${openChar}' at index ${openIdx}`);
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    const skipped = skipStringOrComment(src, i);
    if (skipped !== -1) {
      i = skipped - 1;
      continue;
    }
    const ch = src[i];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  assert.fail(`Unmatched '${openChar}' at index ${openIdx}`);
}

function extractHook(src, varName, hookName, fileLabel) {
  const decl = new RegExp(`\\bconst\\s+${varName}\\s*=\\s*${hookName}\\b`).exec(src);
  assert.ok(decl, `Expected const ${varName} = ${hookName}(...) in ${fileLabel}`);
  const openParen = src.indexOf('(', decl.index + decl[0].length);
  assert.notEqual(openParen, -1, `Expected '(' after ${hookName} for ${varName} in ${fileLabel}`);
  const closeParen = findMatchingClose(src, openParen, '(', ')');
  const args = src.slice(openParen + 1, closeParen);

  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let commaIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const skipped = skipStringOrComment(args, i);
    if (skipped !== -1) {
      i = skipped - 1;
      continue;
    }
    const ch = args[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      commaIdx = i;
      break;
    }
  }
  assert.notEqual(commaIdx, -1, `Expected dependency array in ${hookName} for ${varName} in ${fileLabel}`);

  const body = args.slice(0, commaIdx);
  const depsExpr = args.slice(commaIdx + 1).trim();
  const depsMatch = /^\[([\s\S]*)\]\s*,?\s*$/.exec(depsExpr);
  assert.ok(depsMatch, `Expected literal dependency array for ${varName} in ${fileLabel}, got: ${depsExpr}`);
  const deps = depsMatch[1]
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return { body, deps };
}

function extractJsxPropExpressions(src, propName) {
  const re = new RegExp(`\\b${propName}\\s*=\\s*\\{`, 'g');
  const expressions = [];
  let match;
  while ((match = re.exec(src)) !== null) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingClose(src, openBrace, '{', '}');
    expressions.push(src.slice(openBrace + 1, closeBrace).trim());
  }
  return expressions;
}

test('Host.tsx stabilizes localAttachmentFetcher on scalar chatScreenBot fields instead of object references', () => {
  const hostSrc = read('../src/Host.tsx');

  // Scalar fields derived from chatScreenBot (preserving keep-alive cache across chat(A) -> bot-profile(B))
  assert.match(hostSrc, /\bconst\s+chatScreenHostKind\s*=\s*chatScreenBot\?\.hostKind\s*\?\?\s*null\s*;/);
  assert.match(hostSrc, /\bconst\s+chatScreenBotId\s*=\s*chatScreenBot\?\.botId\s*\?\?\s*null\s*;/);
  assert.match(
    hostSrc,
    /\bconst\s+chatScreenLocalBotId\s*=\s*chatScreenHostKind\s*===\s*['"]local['"]\s*\?\s*chatScreenBotId\s*:\s*null\s*;/,
  );

  const localFetcher = extractHook(hostSrc, 'localAttachmentFetcher', 'useMemo', 'web/src/Host.tsx');
  assert.ok(
    localFetcher.deps.includes('chatScreenLocalBotId'),
    `Expected localAttachmentFetcher deps to include chatScreenLocalBotId, got: [${localFetcher.deps.join(', ')}]`,
  );
  for (const dep of localFetcher.deps) {
    assert.doesNotMatch(
      dep,
      /\b(?:activeBot|chatScreenBot|remoteIdentity)\b/,
      `localAttachmentFetcher must not depend on object reference "${dep}"`,
    );
  }
  assert.doesNotMatch(localFetcher.body, /\b(?:activeBot|chatScreenBot)\b/);
  assert.match(localFetcher.body, /\bBotHost\.call\s*\(/);
  assert.match(localFetcher.body, /['"]getAttachment['"]/);
  assert.match(localFetcher.body, /\bbotId\s*:\s*chatScreenLocalBotId\b/);
});

test('Host.tsx memoizes remoteTurnAttachmentFetcher on stable scalar fields and avoids inline JSX factory calls', () => {
  const hostSrc = read('../src/Host.tsx');

  // remoteAttachmentFetcher helper factory itself must stay referentially stable
  const remoteFactory = extractHook(hostSrc, 'remoteAttachmentFetcher', 'useCallback', 'web/src/Host.tsx');
  assert.deepEqual(remoteFactory.deps, []);

  // Scalar fields extracted from chatScreenBot.remoteIdentity
  assert.match(
    hostSrc,
    /\bconst\s+chatScreenIsRemote\s*=\s*chatScreenHostKind\s*===\s*['"]remote['"]\s*;/,
  );
  const scalarBindings = [
    ['chatScreenRemoteProfileId', 'profileId'],
    ['chatScreenRemoteKind', 'kind'],
    ['chatScreenRemoteGeneration', 'generation'],
    ['chatScreenRemoteTargetDeviceId', 'targetDeviceId'],
  ];
  for (const [varName, field] of scalarBindings) {
    assert.match(
      hostSrc,
      new RegExp(
        `\\bconst\\s+${varName}\\s*=\\s*chatScreenIsRemote\\s*\\?\\s*\\(?\\s*chatScreenBot\\?\\.remoteIdentity\\?\\.${field}\\s*\\?\\?\\s*null\\s*\\)?\\s*:\\s*null\\s*;`,
      ),
      `Expected ${varName} to derive scalar remoteIdentity.${field} from chatScreenBot`,
    );
  }

  const remoteTurn = extractHook(hostSrc, 'remoteTurnAttachmentFetcher', 'useMemo', 'web/src/Host.tsx');
  const requiredDeps = [
    'remoteApi',
    'remoteConnected',
    'chatScreenIsRemote',
    'chatScreenBotId',
    'chatScreenRemoteProfileId',
    'chatScreenRemoteKind',
    'chatScreenRemoteGeneration',
    'chatScreenRemoteTargetDeviceId',
    'remoteAttachmentFetcher',
  ];
  for (const dep of requiredDeps) {
    assert.ok(
      remoteTurn.deps.includes(dep),
      `Expected remoteTurnAttachmentFetcher deps to include ${dep}, got: [${remoteTurn.deps.join(', ')}]`,
    );
  }
  for (const dep of remoteTurn.deps) {
    assert.doesNotMatch(
      dep,
      /\b(?:activeBot|chatScreenBot|remoteIdentity)\b/,
      `remoteTurnAttachmentFetcher must not depend on object reference "${dep}"`,
    );
  }

  // Generation 0 is valid, so the null-guard must check === null rather than falsiness
  assert.match(remoteTurn.body, /\bchatScreenRemoteGeneration\s*===\s*null\b/);

  const freezeDecl = /\bconst\s+(\w+)(?:\s*:\s*DesktopIdentity)?\s*=\s*Object\.freeze\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(
    remoteTurn.body,
  );
  assert.ok(freezeDecl, 'Expected remoteTurnAttachmentFetcher to construct a frozen DesktopIdentity');
  const frozenVar = freezeDecl[1];
  const frozenFields = freezeDecl[2];
  for (const [varName, field] of scalarBindings) {
    assert.match(
      frozenFields,
      new RegExp(`\\b${field}\\s*:\\s*${varName}\\b`),
      `Expected frozen DesktopIdentity field ${field} to bind scalar ${varName}`,
    );
  }
  assert.match(
    remoteTurn.body,
    new RegExp(`\\bremoteAttachmentFetcher\\s*\\(\\s*remoteApi\\s*,\\s*${frozenVar}\\s*,\\s*chatScreenBotId\\s*\\)`),
  );

  // JSX turnAttachmentFetcher prop must not invoke remoteAttachmentFetcher(...) inline
  const propExprs = extractJsxPropExpressions(hostSrc, 'turnAttachmentFetcher');
  assert.ok(propExprs.length >= 1, 'Expected at least one turnAttachmentFetcher JSX prop in web/src/Host.tsx');
  for (const expr of propExprs) {
    assert.doesNotMatch(
      expr,
      /\bremoteAttachmentFetcher\s*\(/,
      `turnAttachmentFetcher JSX prop must not invoke remoteAttachmentFetcher(...) inline: ${expr}`,
    );
  }
  assert.ok(
    propExprs.some((expr) =>
      /\bchatScreenBot\.hostKind\s*===\s*['"]remote['"]\s*\?\s*remoteTurnAttachmentFetcher\s*:\s*localAttachmentFetcher\b/.test(
        expr,
      ),
    ),
    `Expected turnAttachmentFetcher to select between remoteTurnAttachmentFetcher and localAttachmentFetcher, got: ${propExprs.join(' | ')}`,
  );
});

test('RemotePendingComposer.tsx memoizes remoteFetcher on stable identity scalars instead of the identity object', () => {
  const composerSrc = read('../src/screens/RemotePendingComposer.tsx');
  const identityFields = ['profileId', 'kind', 'generation', 'targetDeviceId'];

  const destructurings = Array.from(composerSrc.matchAll(/\bconst\s*\{([^}]+)\}\s*=\s*identity\s*;/g));
  assert.ok(
    destructurings.some((match) => {
      const fields = match[1]
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      return identityFields.every((field) => fields.includes(field));
    }),
    'Expected RemotePendingComposer to destructure profileId, kind, generation, and targetDeviceId from identity',
  );

  const remoteFetcher = extractHook(
    composerSrc,
    'remoteFetcher',
    'useMemo',
    'web/src/screens/RemotePendingComposer.tsx',
  );
  const requiredDeps = ['api', ...identityFields, 'botId'];
  for (const dep of requiredDeps) {
    assert.ok(
      remoteFetcher.deps.includes(dep),
      `Expected remoteFetcher deps to include ${dep}, got: [${remoteFetcher.deps.join(', ')}]`,
    );
  }
  for (const dep of remoteFetcher.deps) {
    assert.doesNotMatch(
      dep,
      /\bidentity\b/,
      `remoteFetcher must not depend on the identity object reference "${dep}"`,
    );
  }

  const freezeDecl = /\bconst\s+(\w+)(?:\s*:\s*DesktopIdentity)?\s*=\s*Object\.freeze\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(
    remoteFetcher.body,
  );
  assert.ok(freezeDecl, 'Expected remoteFetcher to construct a frozen DesktopIdentity');
  const frozenVar = freezeDecl[1];
  const frozenEntries = freezeDecl[2]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const field of identityFields) {
    assert.ok(
      frozenEntries.some((entry) => entry === field || new RegExp(`^${field}\\s*:\\s*${field}$`).test(entry)),
      `Expected frozen DesktopIdentity in remoteFetcher to include scalar field ${field}`,
    );
  }
  assert.match(
    remoteFetcher.body,
    new RegExp(`\\bapi\\.call\\s*\\(\\s*${frozenVar}\\s*,\\s*['"]getAttachment['"]`),
  );
  assert.doesNotMatch(remoteFetcher.body, /\bapi\.call\s*\(\s*identity\b/);
});
