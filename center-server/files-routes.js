import {
  safeDownloadFileName,
  validateCenterFileName,
} from '../center-contract/files.js';

const fail = (code, message) => {
  throw Object.assign(new Error(message), { code });
};

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertObjectWithKeys(value, allowedKeys) {
  if (!isPlainObject(value)) fail('INVALID_ARGUMENT', 'Expected a JSON object');
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('INVALID_ARGUMENT', `Unexpected field: ${key}`);
  }
  return value;
}

function singleQueryString(query, key) {
  const value = query?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', `Invalid ${key} query parameter`);
  return value;
}

function parseListQuery(query) {
  const q = singleQueryString(query, 'q');
  const kind = singleQueryString(query, 'kind');
  const cursor = singleQueryString(query, 'cursor');
  const rawLimit = singleQueryString(query, 'limit');
  let limit;
  if (rawLimit !== undefined && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) fail('INVALID_ARGUMENT', 'limit must be a positive integer');
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit)) fail('INVALID_ARGUMENT', 'limit must be a positive integer');
  }
  return {
    ...(q !== undefined ? { q } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function parseResolveIds(query) {
  const raw = query?.ids;
  if (raw === undefined || raw === '') return [];
  const pieces = Array.isArray(raw) ? raw : [raw];
  const ids = [];
  for (const piece of pieces) {
    if (typeof piece !== 'string') fail('INVALID_ARGUMENT', 'Invalid ids query parameter');
    for (const token of piece.split(',')) {
      if (token.length > 0) ids.push(token);
    }
  }
  return ids;
}

function buildAttachmentContentDisposition(fileName) {
  const safe = safeDownloadFileName(fileName);
  let ascii = safe
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim();
  if (!ascii || ascii === '.' || ascii === '..') ascii = 'download';
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function mapMultipartError(err) {
  if (!err || typeof err !== 'object') return err;
  if (err.code === 'FST_REQ_FILE_TOO_LARGE') {
    return Object.assign(new Error('File exceeds maximum allowed size'), { code: 'FILE_TOO_LARGE' });
  }
  if (
    err.code === 'FST_FILES_LIMIT'
    || err.code === 'FST_FIELDS_LIMIT'
    || err.code === 'FST_PARTS_LIMIT'
    || err.code === 'FST_FIELD_SIZE_LIMIT'
    || err.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE'
    || err.code === 'FST_PROTO_VIOLATION'
  ) {
    return Object.assign(new Error('Invalid multipart upload'), { code: 'INVALID_ARGUMENT' });
  }
  return err;
}

/**
 * Registers Center Files HTTP routes across three strict auth surfaces:
 * - `/api/files/*` (strict cookie-only Owner session, rejects Bearer, CSRF on mutations)
 * - `/api/host/files/*` (paired active device token; does not require center:admin)
 * - `/api/host/bots/:botId/files*` (paired device + management delegation + active non-archived local Bot)
 */
export function registerCenterFileRoutes(app, { files, store, bridge, authenticate }) {
  function requireOwnerCookieOnly(req, reply, done) {
    // Reject any Authorization header (including OAuth/device Bearer) on browser Owner file routes.
    if (req.headers.authorization !== undefined) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Cookie authentication required' } });
    }
    if (req.session?.get?.('owner') !== true) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    }
    done();
  }

  function requireActiveBotWithDelegation(req, reply, done) {
    const deviceId = req.centerDevice?.deviceId;
    const botId = req.params?.botId;
    if (
      typeof deviceId !== 'string' || !deviceId
      || typeof botId !== 'string' || !botId
      || !store.isDeviceOAuthGrantEnabled(deviceId)
      || !store.listDeviceBots(deviceId).some((bot) => bot.botId === botId && !bot.archivedAt)
    ) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN', message: 'Device management permission and an active local Bot are required' },
      });
    }
    done();
  }

  const ownerRead = [requireOwnerCookieOnly];
  const ownerWrite = [requireOwnerCookieOnly, app.csrfProtection];
  const deviceAuth = [authenticate];
  const botAuth = [authenticate, requireActiveBotWithDelegation];

  async function handleMultipartUpload(req, reply, { assertStillAuthorized } = {}) {
    const contentType = typeof req.headers['content-type'] === 'string'
      ? req.headers['content-type'].toLowerCase()
      : '';
    if (!contentType.startsWith('multipart/form-data')) {
      fail('INVALID_ARGUMENT', 'Expected multipart form data');
    }

    const rawQueryName = singleQueryString(req.query, 'name');
    const queryName = rawQueryName !== undefined && rawQueryName !== ''
      ? validateCenterFileName(rawQueryName)
      : undefined;

    const policy = files.getPolicy();
    const maxFileLimit = Math.min(policy.maxFileBytes + 1, Number.MAX_SAFE_INTEGER);

    const controller = new AbortController();
    const cancel = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    req.raw.on('aborted', cancel);
    reply.raw.on('close', cancel);

    let fieldName;
    let fileSeen = false;
    let uploaded = null;
    let uploadError = null;

    try {
      const parts = req.parts({
        limits: {
          fileSize: maxFileLimit,
          files: 1,
          fields: 1,
          fieldSize: 2048,
        },
      });
      for await (const part of parts) {
        if (part.type === 'field') {
          if (part.fieldname === 'name' && !fileSeen && fieldName === undefined && !part.fieldnameTruncated && !part.valueTruncated) {
            try {
              fieldName = validateCenterFileName(part.value);
            } catch (err) {
              uploadError ??= err;
            }
          } else {
            uploadError ??= Object.assign(new Error('Unexpected form field'), { code: 'INVALID_ARGUMENT' });
          }
          continue;
        }
        if (part.type === 'file') {
          const validField = part.fieldname === 'file' && !fileSeen;
          fileSeen = true;
          if (!validField || uploadError !== null) {
            part.file.resume();
            if (!validField) {
              uploadError ??= Object.assign(new Error('Expected a single file field named "file"'), { code: 'INVALID_ARGUMENT' });
            }
            continue;
          }
          let resolvedName;
          try {
            resolvedName = queryName ?? fieldName ?? validateCenterFileName(part.filename);
          } catch (err) {
            part.file.resume();
            uploadError = err;
            continue;
          }
          try {
            uploaded = await files.uploadStream({
              name: resolvedName,
              stream: part.file,
              wasTruncated: () => Boolean(part.file.truncated),
              signal: controller.signal,
              assertStillAuthorized,
            });
          } catch (err) {
            uploadError = err;
            part.file.on('error', () => {});
            try { part.file.resume(); } catch { /* Stream already ended. */ }
            break;
          }
          continue;
        }
        if (part.file) part.file.resume();
        uploadError ??= Object.assign(new Error('Unexpected multipart part'), { code: 'INVALID_ARGUMENT' });
      }
      if (uploadError !== null) throw uploadError;
      if (!uploaded) fail('INVALID_ARGUMENT', 'File is required');
      reply.header('Cache-Control', 'private, no-store');
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.code(201).send(uploaded);
    } catch (err) {
      throw mapMultipartError(err);
    } finally {
      req.raw.off('aborted', cancel);
      reply.raw.off('close', cancel);
    }
  }

  async function handleContent(req, reply) {
    const isHead = req.method === 'HEAD';
    const content = await files.openContent(req.params.fileId, { headOnly: isHead });
    reply.header('Content-Disposition', buildAttachmentContentDisposition(content.file.name));
    reply.header('Content-Length', content.sizeBytes);
    reply.header('ETag', content.etag);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    reply.type(content.contentType);
    if (isHead) return reply.code(200).send();
    return reply.send(content.stream);
  }

  async function handlePreview(req, reply) {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    const preview = await files.previewFile(req.params.fileId);
    if (preview.previewKind === 'image') {
      reply.header('Content-Length', preview.sizeBytes);
      reply.type(preview.mime);
      return reply.send(preview.buffer);
    }
    if (preview.previewKind === 'text') {
      return {
        libraryId: preview.libraryId,
        fileId: preview.fileId,
        previewKind: 'text',
        text: preview.text,
        truncated: preview.truncated,
      };
    }
    return {
      libraryId: preview.libraryId,
      fileId: preview.fileId,
      previewKind: 'none',
    };
  }

  function assertDeviceStillValid(req) {
    const { deviceId, token } = req.centerDevice || {};
    if (!deviceId || !token || !bridge.registry.authenticate(deviceId, token)) {
      fail('UNAUTHENTICATED', 'Device authentication is no longer valid');
    }
  }

  function registerPrefix(prefix, { readHooks, writeHooks, assertUploadAuthorized }) {
    app.get(prefix, { onRequest: readHooks }, (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return files.listFiles(parseListQuery(req.query));
    });

    app.get(`${prefix}/policy`, { onRequest: readHooks }, (_req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return files.getPolicy();
    });

    app.get(`${prefix}/resolve`, { onRequest: readHooks }, (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return files.resolveFiles(parseResolveIds(req.query));
    });

    app.get(`${prefix}/:fileId`, { onRequest: readHooks }, (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return files.getFile(req.params.fileId);
    });

    app.post(prefix, { onRequest: writeHooks }, (req, reply) => (
      handleMultipartUpload(req, reply, {
        assertStillAuthorized: assertUploadAuthorized ? () => assertUploadAuthorized(req) : undefined,
      })
    ));

    app.route({
      method: ['GET', 'HEAD'],
      url: `${prefix}/:fileId/content`,
      exposeHeadRoute: false,
      onRequest: readHooks,
      handler: handleContent,
    });

    app.get(`${prefix}/:fileId/preview`, { onRequest: readHooks }, handlePreview);

    app.patch(`${prefix}/:fileId`, { onRequest: writeHooks }, (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const body = assertObjectWithKeys(req.body, ['name']);
      return files.renameFile(req.params.fileId, body.name);
    });

    app.delete(`${prefix}/:fileId`, { onRequest: writeHooks }, async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return files.deleteFile(req.params.fileId);
    });
  }

  // Owner cookie-only SSE invalidation stream (registered alongside /api/files/*).
  app.get('/api/files/events', { onRequest: ownerRead }, (req, reply) => {
    const ownerSessionId = req.session.get('ownerSessionId');
    if (typeof ownerSessionId !== 'string' || !ownerSessionId) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Owner session binding required' } });
    }
    if (!files.canAcceptOwnerEventStream(ownerSessionId)) {
      fail('RATE_LIMITED', 'Too many open file event streams');
    }
    reply.hijack();
    files.subscribeOwnerEvents(ownerSessionId, reply.raw);
  });

  // Owner-only policy update (requires cookie-only Owner + CSRF).
  app.patch('/api/files/policy', { onRequest: ownerWrite }, (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const body = assertObjectWithKeys(req.body, ['maxFileBytes', 'quotaBytes', 'expectedRevision']);
    return files.setPolicy(body);
  });

  registerPrefix('/api/files', {
    readHooks: ownerRead,
    writeHooks: ownerWrite,
    assertUploadAuthorized: (req) => {
      if (req.session?.get?.('owner') !== true) {
        fail('UNAUTHENTICATED', 'Owner session is no longer valid');
      }
    },
  });

  registerPrefix('/api/host/files', {
    readHooks: deviceAuth,
    writeHooks: deviceAuth,
    assertUploadAuthorized: assertDeviceStillValid,
  });

  // Bot streaming endpoints: paired device + management delegation + active non-archived local Bot.
  app.post('/api/host/bots/:botId/files', { onRequest: botAuth }, (req, reply) => (
    handleMultipartUpload(req, reply, {
      assertStillAuthorized: () => {
        assertDeviceStillValid(req);
        const { deviceId } = req.centerDevice;
        const { botId } = req.params;
        if (
          !store.isDeviceOAuthGrantEnabled(deviceId)
          || !store.listDeviceBots(deviceId).some((bot) => bot.botId === botId && !bot.archivedAt)
        ) {
          fail('FORBIDDEN', 'Device management permission and an active local Bot are required');
        }
      },
    })
  ));

  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/host/bots/:botId/files/:fileId/content',
    exposeHeadRoute: false,
    onRequest: botAuth,
    handler: handleContent,
  });
}
