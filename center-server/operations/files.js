// Center server handlers for `files` and `file-policy` operations.
// Delegates directly to the shared `filesService` instance used by HTTP routes so
// UI, Bot built-in tools, and authorized Center MCP share one business implementation.

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const LIST_KEYS = new Set(['q', 'kind', 'cursor', 'limit']);
const GET_KEYS = new Set(['fileId', 'ids']);
const FILE_ID_KEYS = new Set(['fileId']);
const RENAME_KEYS = new Set(['fileId', 'name']);
const UPLOAD_PART_KEYS = new Set(['uploadId', 'name', 'offset', 'dataBase64', 'final', 'expectedSha256']);
const DOWNLOAD_PART_KEYS = new Set(['fileId', 'offset', 'limit']);
const EMPTY_KEYS = new Set();
const SET_POLICY_KEYS = new Set(['maxFileBytes', 'quotaBytes', 'expectedRevision']);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asInputObject(args, allowedKeys, label) {
  const input = args === undefined ? {} : args;
  if (!isPlainObject(input)) fail('INVALID_ARGUMENT', `${label} arguments must be a plain object`);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) fail('INVALID_ARGUMENT', `Unexpected ${label} field: ${key}`);
  }
  return input;
}

function assertActor(actor) {
  if (!isPlainObject(actor)) fail('UNAUTHENTICATED', 'Valid actor is required');
  if (actor.kind === 'bot') {
    if (
      typeof actor.deviceId !== 'string' || !actor.deviceId.trim() || actor.deviceId.length > 200 || CONTROL_CHAR_RE.test(actor.deviceId)
      || typeof actor.botId !== 'string' || !actor.botId.trim() || actor.botId.length > 256 || CONTROL_CHAR_RE.test(actor.botId)
    ) {
      fail('UNAUTHENTICATED', 'Invalid bot actor identity');
    }
    return actor;
  }
  if (actor.kind === 'oauth') {
    if (
      typeof actor.clientId !== 'string' || !actor.clientId.trim() || actor.clientId.length > 128 || CONTROL_CHAR_RE.test(actor.clientId)
    ) {
      fail('UNAUTHENTICATED', 'Invalid oauth actor identity');
    }
    return actor;
  }
  fail('UNAUTHENTICATED', 'Unsupported actor kind');
}

function requireOAuthActor(actor, opName) {
  const verified = assertActor(actor);
  if (verified.kind !== 'oauth') {
    fail('FORBIDDEN', `${opName} is restricted to authorized OAuth MCP callers`);
  }
  return verified;
}

function requireFilesService(deps) {
  if (!deps?.files) {
    fail('INVALID_STATE', 'Center files service is not available');
  }
  return deps.files;
}

export function createHandlers(deps = {}) {
  return {
    async files_list(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, LIST_KEYS, 'files_list');
      return files.listFiles({
        ...(input.q !== undefined ? { q: input.q } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    },

    async files_get(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, GET_KEYS, 'files_get');
      const hasSingle = input.fileId !== undefined;
      const hasBatch = input.ids !== undefined;
      if (hasSingle === hasBatch) {
        fail('INVALID_ARGUMENT', 'Provide exactly one of fileId or ids');
      }
      if (hasSingle) {
        return files.getFile(input.fileId);
      }
      if (!Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > 32) {
        fail('INVALID_ARGUMENT', 'ids must be an array of 1 to 32 file IDs');
      }
      return files.resolveFiles(input.ids);
    },

    async files_preview(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, FILE_ID_KEYS, 'files_preview');
      const preview = await files.previewFile(input.fileId);
      if (preview.previewKind === 'text') {
        return {
          libraryId: preview.libraryId,
          fileId: preview.fileId,
          previewKind: 'text',
          text: preview.text,
          truncated: preview.truncated,
        };
      }
      if (preview.previewKind === 'image') {
        return {
          libraryId: preview.libraryId,
          fileId: preview.fileId,
          previewKind: 'image',
          mime: preview.mime,
          width: preview.width,
          height: preview.height,
          sizeBytes: preview.sizeBytes,
        };
      }
      return {
        libraryId: preview.libraryId,
        fileId: preview.fileId,
        previewKind: 'none',
      };
    },

    async files_rename(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, RENAME_KEYS, 'files_rename');
      return files.renameFile(input.fileId, input.name);
    },

    async files_delete(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, FILE_ID_KEYS, 'files_delete');
      return files.deleteFile(input.fileId);
    },

    async files_upload_part(args, actor) {
      const oauthActor = requireOAuthActor(actor, 'files_upload_part');
      const files = requireFilesService(deps);
      const input = asInputObject(args, UPLOAD_PART_KEYS, 'files_upload_part');
      return files.uploadPart(oauthActor, input);
    },

    async files_download_part(args, actor) {
      requireOAuthActor(actor, 'files_download_part');
      const files = requireFilesService(deps);
      const input = asInputObject(args, DOWNLOAD_PART_KEYS, 'files_download_part');
      return files.downloadPart(input);
    },
  };
}

export function createPolicyHandlers(deps = {}) {
  return {
    async file_policy_get(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      asInputObject(args, EMPTY_KEYS, 'file_policy_get');
      return files.getPolicy();
    },

    async file_policy_set(args, actor) {
      assertActor(actor);
      const files = requireFilesService(deps);
      const input = asInputObject(args, SET_POLICY_KEYS, 'file_policy_set');
      return files.setPolicy({
        maxFileBytes: input.maxFileBytes,
        quotaBytes: input.quotaBytes,
        expectedRevision: input.expectedRevision,
      });
    },
  };
}
