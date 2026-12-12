import type { GrokMascotState } from './grokMascotEngine.ts';

export type BotToolCategory =
  | 'uploading'
  | 'sending'
  | 'spawning'
  | 'controlling'
  | 'running'
  | 'coding'
  | 'writing'
  | 'searching'
  | 'receiving'
  | 'waiting'
  | 'computing'
  | 'reading'
  | 'speaking'
  | 'generic';

export interface BotToolVerb {
  readonly zh: string;
  readonly en: string;
}

export interface BotToolActivity {
  readonly category: BotToolCategory;
  readonly state: GrokMascotState;
  readonly verb: BotToolVerb;
}

export interface NormalizedToolName {
  readonly raw: string;
  readonly key: string;
  readonly server: string | null;
  readonly leaf: string;
  readonly tokens: readonly string[];
}

const VERB_READING: BotToolVerb = { zh: '正在读取', en: 'Reading' }; // i18n-ok
const VERB_SEARCHING: BotToolVerb = { zh: '正在搜索', en: 'Searching' }; // i18n-ok
const VERB_CODING: BotToolVerb = { zh: '正在编写代码', en: 'Editing code' }; // i18n-ok
const VERB_WRITING: BotToolVerb = { zh: '正在编写', en: 'Writing' }; // i18n-ok
const VERB_TODO: BotToolVerb = { zh: '正在整理待办', en: 'Updating tasks' }; // i18n-ok
const VERB_SCHEDULING: BotToolVerb = { zh: '正在安排日程', en: 'Scheduling' }; // i18n-ok
const VERB_RUNNING: BotToolVerb = { zh: '正在执行命令', en: 'Running command' }; // i18n-ok
const VERB_COMPUTING: BotToolVerb = { zh: '正在运算', en: 'Computing' }; // i18n-ok
const VERB_REFLECTING: BotToolVerb = { zh: '正在复盘', en: 'Reflecting' }; // i18n-ok
const VERB_CONTROLLING_SCREEN: BotToolVerb = { zh: '正在操作屏幕', en: 'Controlling screen' }; // i18n-ok
const VERB_CONTROLLING_BROWSER: BotToolVerb = { zh: '正在操作浏览器', en: 'Using browser' }; // i18n-ok
const VERB_SENDING: BotToolVerb = { zh: '正在发送', en: 'Sending' }; // i18n-ok
const VERB_DELEGATING: BotToolVerb = { zh: '正在协同处理', en: 'Delegating' }; // i18n-ok
const VERB_COMPACTING: BotToolVerb = { zh: '正在整理上下文', en: 'Compacting' }; // i18n-ok
const VERB_UPLOADING: BotToolVerb = { zh: '正在上传', en: 'Uploading' }; // i18n-ok
const VERB_RECEIVING: BotToolVerb = { zh: '正在获取', en: 'Receiving' }; // i18n-ok
const VERB_SPEAKING: BotToolVerb = { zh: '正在播报', en: 'Speaking' }; // i18n-ok
const VERB_WAITING: BotToolVerb = { zh: '正在等待', en: 'Waiting' }; // i18n-ok
const VERB_AWAITING_UNLOCK: BotToolVerb = { zh: '正在等待解锁', en: 'Awaiting unlock' }; // i18n-ok
const VERB_CONFIGURING: BotToolVerb = { zh: '正在配置', en: 'Configuring' }; // i18n-ok
const VERB_USING_TOOL: BotToolVerb = { zh: '正在调用工具', en: 'Using tool' }; // i18n-ok

const ACTIVITY_READING: BotToolActivity = { category: 'reading', state: 'reading', verb: VERB_READING };
const ACTIVITY_SEARCHING: BotToolActivity = { category: 'searching', state: 'searching', verb: VERB_SEARCHING };
const ACTIVITY_CODING: BotToolActivity = { category: 'coding', state: 'coding', verb: VERB_CODING };
const ACTIVITY_WRITING: BotToolActivity = { category: 'writing', state: 'writing', verb: VERB_WRITING };
const ACTIVITY_TODO: BotToolActivity = { category: 'writing', state: 'writing', verb: VERB_TODO };
const ACTIVITY_SCHEDULING: BotToolActivity = { category: 'writing', state: 'writing', verb: VERB_SCHEDULING };
const ACTIVITY_RUNNING: BotToolActivity = { category: 'running', state: 'running', verb: VERB_RUNNING };
const ACTIVITY_COMPUTING: BotToolActivity = { category: 'computing', state: 'computing', verb: VERB_COMPUTING };
const ACTIVITY_REFLECTING: BotToolActivity = { category: 'computing', state: 'computing', verb: VERB_REFLECTING };
const ACTIVITY_CONTROLLING_SCREEN: BotToolActivity = {
  category: 'controlling',
  state: 'controlling',
  verb: VERB_CONTROLLING_SCREEN,
};
const ACTIVITY_CONTROLLING_BROWSER: BotToolActivity = {
  category: 'controlling',
  state: 'controlling',
  verb: VERB_CONTROLLING_BROWSER,
};
const ACTIVITY_SENDING: BotToolActivity = { category: 'sending', state: 'sending', verb: VERB_SENDING };
const ACTIVITY_DELEGATING: BotToolActivity = { category: 'spawning', state: 'spawning', verb: VERB_DELEGATING };
const ACTIVITY_COMPACTING: BotToolActivity = { category: 'spawning', state: 'spawning', verb: VERB_COMPACTING };
const ACTIVITY_UPLOADING: BotToolActivity = { category: 'uploading', state: 'uploading', verb: VERB_UPLOADING };
const ACTIVITY_RECEIVING: BotToolActivity = { category: 'receiving', state: 'receiving', verb: VERB_RECEIVING };
const ACTIVITY_SPEAKING: BotToolActivity = { category: 'speaking', state: 'dictating', verb: VERB_SPEAKING };
const ACTIVITY_WAITING: BotToolActivity = { category: 'waiting', state: 'waiting', verb: VERB_WAITING };
const ACTIVITY_AWAITING_UNLOCK: BotToolActivity = {
  category: 'waiting',
  state: 'waiting',
  verb: VERB_AWAITING_UNLOCK,
};
const ACTIVITY_CONFIGURING: BotToolActivity = { category: 'generic', state: 'working', verb: VERB_CONFIGURING };
const ACTIVITY_GENERIC: BotToolActivity = { category: 'generic', state: 'working', verb: VERB_USING_TOOL };

function buildExactActivityMap(): ReadonlyMap<string, BotToolActivity> {
  const entries: Array<[readonly string[], BotToolActivity]> = [
    [
      [
        'read',
        'ls',
        'read_scope',
        'list_scopes',
        'list_bots',
        'get_bot',
        'get_bot_capabilities',
        'get_bot_model',
        'get_bot_soul',
        'center_file_read_image',
        'file_memory_read',
        'hindsight_get',
        'hindsight_source',
        'hindsight_status',
      ],
      ACTIVITY_READING,
    ],
    [
      [
        'grep',
        'find',
        'tool_search',
        'session_search',
        'hindsight_recall',
        'vault_find',
        'web_search',
        'web_research',
        'web_answer',
      ],
      ACTIVITY_SEARCHING,
    ],
    [['edit', 'write'], ACTIVITY_CODING],
    [['todo', 'task'], ACTIVITY_TODO],
    [['schedule_task'], ACTIVITY_SCHEDULING],
    [
      [
        'manage_bot_skill',
        'file_memory_put',
        'file_memory_forget',
        'hindsight_retain',
        'hindsight_retain_global',
        'hindsight_correct',
        'set_bot_soul',
        'update_bot_profile',
      ],
      ACTIVITY_WRITING,
    ],
    [['bash', 'powershell'], ACTIVITY_RUNNING],
    [['codemode'], ACTIVITY_COMPUTING],
    [['hindsight_reflect'], ACTIVITY_REFLECTING],
    [['shower', 'android_shower', 'android_apps', 'vault_fill'], ACTIVITY_CONTROLLING_SCREEN],
    [['bot_browser'], ACTIVITY_CONTROLLING_BROWSER],
    [['send_to', 'abort_bot'], ACTIVITY_SENDING],
    [['compact_bot'], ACTIVITY_COMPACTING],
    [['center_file_upload_workspace'], ACTIVITY_UPLOADING],
    [['center_file_download_to_workspace', 'web_contents'], ACTIVITY_RECEIVING],
    [['android_speak'], ACTIVITY_SPEAKING],
    [['vault_unlock'], ACTIVITY_AWAITING_UNLOCK],
    [
      [
        'create_bot',
        'create_room',
        'ensure_dm',
        'add_room_members',
        'set_bot_model',
        'set_bot_capability',
        'archive_bot',
        'unarchive_bot',
        'delete_bot',
        'clear_bot_history',
        'manage_bot_learning',
        'manage_bot_installation',
        'google_setup',
        'hindsight_retry',
      ],
      ACTIVITY_CONFIGURING,
    ],
    [['ask_user_question'], ACTIVITY_GENERIC],
  ];

  const map = new Map<string, BotToolActivity>();
  for (const [names, activity] of entries) {
    for (const name of names) {
      map.set(name, activity);
    }
  }
  return map;
}

const EXACT_TOOL_ACTIVITIES = buildExactActivityMap();

const TOKENS_UPLOADING = new Set(['upload', 'attach']);
const TOKENS_SENDING = new Set(['send', 'reply', 'notify', 'post', 'publish', 'dispatch', 'forward', 'broadcast']);
const TOKENS_SPAWNING = new Set(['subagent', 'spawn', 'delegate', 'swarm', 'compact', 'fork']);
const TOKENS_CONTROLLING = new Set([
  'tap',
  'click',
  'swipe',
  'scroll',
  'press',
  'screen',
  'shower',
  'cua',
  'browser',
  'navigate',
  'launch',
  'keyboard',
  'mouse',
]);
const TOKENS_RUNNING = new Set([
  'bash',
  'sh',
  'shell',
  'powershell',
  'pwsh',
  'exec',
  'execute',
  'cmd',
  'run',
  'runs',
  'running',
  'runner',
  'terminal',
  'script',
  'build',
  'rebuild',
  'install',
  'test',
  'tests',
  'compile',
  'make',
  'npm',
  'gradle',
  'cargo',
]);
const TOKENS_CODING = new Set(['edit', 'patch', 'refactor', 'format', 'diff']);
const TOKENS_CODING_WRITE_QUALIFIERS = new Set(['file', 'files', 'code', 'source']);
const TOKENS_WRITING = new Set([
  'write',
  'save',
  'append',
  'create',
  'update',
  'put',
  'insert',
  'note',
  'draft',
  'retain',
  'remember',
  'correct',
  'memo',
  'todo',
  'schedule',
]);
const TOKENS_SEARCHING = new Set([
  'search',
  'grep',
  'glob',
  'find',
  'query',
  'recall',
  'lookup',
  'research',
  'rg',
  'ripgrep',
  'locate',
]);
const TOKENS_MAIL_DOMAIN = new Set(['mail', 'gmail', 'inbox', 'calendar', 'events', 'drive']);
const TOKENS_MAIL_READ_VERB = new Set(['get', 'list', 'read', 'fetch']);
const TOKENS_RECEIVING = new Set(['receive', 'fetch', 'download', 'pull', 'sync', 'inbox', 'contents', 'import']);
const TOKENS_WAITING = new Set(['wait', 'sleep', 'poll', 'watch', 'await', 'delay']);
const TOKENS_COMPUTING = new Set([
  'compute',
  'calculate',
  'calc',
  'eval',
  'evaluate',
  'analyze',
  'reflect',
  'reason',
  'solve',
  'parse',
  'convert',
  'transform',
]);
const TOKENS_READING = new Set([
  'read',
  'view',
  'cat',
  'ls',
  'browse',
  'open',
  'inspect',
  'show',
  'describe',
  'peek',
  'head',
  'tail',
]);

const MCP_PREFIX_RE = /^mcp__([a-z0-9]+(?:_[a-z0-9]+)*?)__(.+)$/;
const MCP_DISPLAY_RE = /^mcp__([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*?)__(.+)$/;

export interface ParsedMcpToolName {
  server: string;
  tool: string;
}

/** Parse `mcp__<server>__<tool>` into its server and tool segments (preserving tool casing). */
export function parseMcpToolDisplayName(name?: string | null): ParsedMcpToolName | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  const match = MCP_DISPLAY_RE.exec(trimmed);
  if (!match) return null;
  return { server: match[1], tool: match[2] };
}

/**
 * Resolve an MCP tool call into `{ server, tool }` parts for friendly UI rendering.
 * Handles canonical `mcp__<server>__<tool>` names as well as legacy recovered remote names
 * (where `displayName` carries either `<product>__<tool>` or a bare remote tool name).
 */
export function resolveToolDisplayParts(
  name?: string | null,
  displayName?: string | null,
): ParsedMcpToolName | null {
  const cleanDisplay = typeof displayName === 'string' ? displayName.trim() : '';
  if (cleanDisplay) {
    const parsedDisplay = parseMcpToolDisplayName(cleanDisplay);
    if (parsedDisplay) return parsedDisplay;
    const sep = cleanDisplay.indexOf('__');
    if (sep > 0 && sep + 2 < cleanDisplay.length) {
      return { server: cleanDisplay.slice(0, sep), tool: cleanDisplay.slice(sep + 2) };
    }
    return { server: 'mcp', tool: cleanDisplay };
  }
  return parseMcpToolDisplayName(name);
}

/** Human-friendly single-line label for a tool name (formats MCP tools as `server / tool`). */
export function formatToolDisplayName(name?: string | null, displayName?: string | null): string {
  const parts = resolveToolDisplayParts(name, displayName);
  if (parts) return `${parts.server} / ${parts.tool}`;
  const cleanDisplay = typeof displayName === 'string' ? displayName.trim() : '';
  if (cleanDisplay) return cleanDisplay;
  return typeof name === 'string' ? name.trim() : '';
}

function hasAnyToken(tokens: readonly string[], target: ReadonlySet<string>): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    if (target.has(tokens[i])) return true;
  }
  return false;
}

export function normalizeBotToolName(name?: string | null): NormalizedToolName | null {
  if (typeof name !== 'string') return null;
  const raw = name.trim();
  if (!raw) return null;
  const key = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  const mcpMatch = MCP_PREFIX_RE.exec(key);
  const server = mcpMatch ? mcpMatch[1] : null;
  const leaf = mcpMatch ? mcpMatch[2] : key;
  const tokens = leaf.split(/[^a-z0-9]+/).filter(Boolean);
  return { raw, key, server, leaf, tokens };
}

export function classifyBotTool(name?: string | null): BotToolActivity {
  const norm = normalizeBotToolName(name);
  if (!norm) return ACTIVITY_GENERIC;

  const exact = EXACT_TOOL_ACTIVITIES.get(norm.key);
  if (exact) return exact;

  if (norm.key.startsWith('cua_') || norm.leaf.startsWith('cua_')) {
    return ACTIVITY_CONTROLLING_SCREEN;
  }

  const { tokens, server } = norm;
  if (tokens.length === 0) return ACTIVITY_GENERIC;

  if (hasAnyToken(tokens, TOKENS_UPLOADING)) {
    return ACTIVITY_UPLOADING;
  }
  if (hasAnyToken(tokens, TOKENS_SENDING)) {
    return ACTIVITY_SENDING;
  }
  if (hasAnyToken(tokens, TOKENS_SPAWNING)) {
    return tokens.includes('compact') ? ACTIVITY_COMPACTING : ACTIVITY_DELEGATING;
  }
  if (hasAnyToken(tokens, TOKENS_CONTROLLING)) {
    return tokens.includes('browser') || tokens.includes('navigate')
      ? ACTIVITY_CONTROLLING_BROWSER
      : ACTIVITY_CONTROLLING_SCREEN;
  }
  if (hasAnyToken(tokens, TOKENS_RUNNING)) {
    return ACTIVITY_RUNNING;
  }
  if (
    hasAnyToken(tokens, TOKENS_CODING) ||
    (tokens.includes('write') && hasAnyToken(tokens, TOKENS_CODING_WRITE_QUALIFIERS))
  ) {
    return ACTIVITY_CODING;
  }
  if (hasAnyToken(tokens, TOKENS_WRITING)) {
    if (tokens.includes('todo')) return ACTIVITY_TODO;
    if (tokens.includes('schedule')) return ACTIVITY_SCHEDULING;
    return ACTIVITY_WRITING;
  }
  if (hasAnyToken(tokens, TOKENS_SEARCHING)) {
    return ACTIVITY_SEARCHING;
  }

  const serverTokens = server ? server.split(/[^a-z0-9]+/).filter(Boolean) : [];
  if (
    (hasAnyToken(tokens, TOKENS_MAIL_DOMAIN) || hasAnyToken(serverTokens, TOKENS_MAIL_DOMAIN)) &&
    hasAnyToken(tokens, TOKENS_MAIL_READ_VERB)
  ) {
    return ACTIVITY_RECEIVING;
  }
  if (hasAnyToken(tokens, TOKENS_RECEIVING)) {
    return ACTIVITY_RECEIVING;
  }
  if (hasAnyToken(tokens, TOKENS_WAITING)) {
    return ACTIVITY_WAITING;
  }
  if (hasAnyToken(tokens, TOKENS_COMPUTING)) {
    return tokens.includes('reflect') ? ACTIVITY_REFLECTING : ACTIVITY_COMPUTING;
  }
  if (hasAnyToken(tokens, TOKENS_READING)) {
    return ACTIVITY_READING;
  }
  return ACTIVITY_GENERIC;
}

export function formatBotToolStatusLabel(
  name: string,
  t: (zh: string, en: string) => string,
  opts?: { parentName?: string | null; compact?: boolean },
): string {
  const clean = typeof name === 'string' ? name.trim() : '';
  const activity = classifyBotTool(clean);
  if (!clean || (opts?.compact && activity.category !== 'generic' && !parseMcpToolDisplayName(clean))) {
    return t(activity.verb.zh, activity.verb.en);
  }
  const label = formatToolDisplayName(clean);
  return `${t(activity.verb.zh, activity.verb.en)} · ${label}`;
}
