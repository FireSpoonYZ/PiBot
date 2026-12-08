import type { ChatToolCallItem, ChatTurnBlock } from '../chatTurnModel.ts';

export type SemanticToolCategory =
  | 'read'
  | 'search'
  | 'list'
  | 'exec'
  | 'edit'
  | 'web'
  | 'browser'
  | 'send_to'
  | 'schedule'
  | 'generic';

export type SemanticTranslateFn = (zh: string, en: string) => string;

export interface SemanticToolSummaryOptions {
  /** Use progressive ("正在…") phrasing when true; completed ("…了") phrasing when false. */
  isLive?: boolean;
  /** Maximum distinct category clauses joined before rolling remaining tools into a tail clause. Default 3. */
  maxClauses?: number;
  /** Expand codemode's nested `children` when present instead of counting `codemode` itself. Default true. */
  expandCodemodeChildren?: boolean;
}

export interface SemanticToolSummaryResult {
  /** Natural-language summary phrase, or null when no tools were provided. */
  phrase: string | null;
  /** Total effective tool calls summarized. */
  totalCount: number;
  /** Count per classified semantic category. */
  counts: Partial<Record<SemanticToolCategory, number>>;
  /** True when only generic tools were classified (no specialized category matched). */
  genericOnly: boolean;
  /** True when any accounted tool is still running. */
  hasRunning: boolean;
  /** Number of accounted tools in error state. */
  errorCount: number;
}

const CATEGORY_PRIORITY: readonly SemanticToolCategory[] = [
  'read',
  'search',
  'list',
  'edit',
  'exec',
  'web',
  'browser',
  'send_to',
  'schedule',
  'generic',
];

function extractToolSuffix(normalized: string): string {
  const sepIdx = Math.max(
    normalized.lastIndexOf('__'),
    normalized.lastIndexOf(':'),
    normalized.lastIndexOf('/'),
    normalized.lastIndexOf('.'),
  );
  if (sepIdx === -1) return normalized;
  const step = normalized.startsWith('__', sepIdx) ? 2 : 1;
  return normalized.slice(sepIdx + step);
}

/**
 * Classify a PiBot / MCP tool name into a high-level user-facing semantic category.
 */
export function classifyToolName(toolName: string): SemanticToolCategory {
  const raw = (toolName ?? '').trim().toLowerCase();
  if (!raw) return 'generic';
  const suffix = extractToolSuffix(raw);

  // Inter-bot messaging & communication
  if (
    raw === 'send_to' ||
    suffix === 'send_to' ||
    raw === 'ensure_dm' ||
    suffix === 'ensure_dm' ||
    raw.includes('send_message') ||
    raw.includes('send_mail') ||
    raw.includes('send_email') ||
    raw.includes('send_dm')
  ) {
    return 'send_to';
  }

  // Schedules / reminders / timers
  if (
    raw.includes('schedule') ||
    raw.includes('cron') ||
    raw.includes('reminder') ||
    raw.includes('timer')
  ) {
    return 'schedule';
  }

  // Browser / virtual screen automation
  if (
    raw === 'browser' ||
    raw.startsWith('browser_') ||
    raw.startsWith('browser__') ||
    raw.startsWith('bot_browser') ||
    raw.includes('playwright') ||
    raw.includes('puppeteer') ||
    raw.startsWith('shower') ||
    raw.includes('virtual_screen') ||
    raw.includes('screenshot') ||
    raw.includes('screen_capture') ||
    suffix === 'navigate' ||
    suffix === 'click_element'
  ) {
    return 'browser';
  }

  // Web search & HTTP fetch
  if (
    raw === 'web_search' ||
    raw === 'websearch' ||
    raw === 'web_fetch' ||
    raw === 'webfetch' ||
    raw === 'fetch' ||
    suffix === 'fetch' ||
    raw === 'http_request' ||
    raw === 'curl' ||
    raw.includes('websearch') ||
    raw.includes('web_search') ||
    raw.includes('webfetch') ||
    raw.includes('web_fetch') ||
    raw.includes('fetch_url') ||
    raw.includes('search_web')
  ) {
    return 'web';
  }

  // File reading
  if (
    raw === 'read' ||
    suffix === 'read' ||
    raw === 'read_file' ||
    suffix === 'read_file' ||
    raw === 'view_file' ||
    suffix === 'view_file' ||
    raw === 'open_file' ||
    raw === 'cat' ||
    raw === 'head' ||
    raw === 'tail' ||
    raw.startsWith('read_') ||
    suffix.startsWith('read_') ||
    raw.startsWith('get_file') ||
    suffix.startsWith('get_file')
  ) {
    return 'read';
  }

  // File / code editing & writing
  if (
    raw === 'edit' ||
    suffix === 'edit' ||
    raw === 'write' ||
    suffix === 'write' ||
    raw === 'edit_file' ||
    suffix === 'edit_file' ||
    raw === 'write_file' ||
    suffix === 'write_file' ||
    raw === 'multi_edit' ||
    raw === 'apply_patch' ||
    raw === 'patch' ||
    raw === 'replace' ||
    raw === 'lsp_fix' ||
    raw === 'create_file' ||
    raw === 'delete_file' ||
    raw === 'remove_file' ||
    raw === 'rename_file' ||
    raw === 'move_file' ||
    raw.startsWith('edit_') ||
    suffix.startsWith('edit_') ||
    raw.startsWith('write_') ||
    suffix.startsWith('write_') ||
    raw.startsWith('update_file') ||
    raw.startsWith('modify_')
  ) {
    return 'edit';
  }

  // Directory / file listing
  if (
    raw === 'ls' ||
    suffix === 'ls' ||
    raw === 'list' ||
    suffix === 'list' ||
    raw === 'list_dir' ||
    suffix === 'list_dir' ||
    raw === 'list_directory' ||
    raw === 'list_files' ||
    raw === 'dir' ||
    raw === 'tree' ||
    raw.startsWith('list_') ||
    suffix.startsWith('list_')
  ) {
    return 'list';
  }

  // Code / content / workspace searching
  if (
    raw === 'grep' ||
    suffix === 'grep' ||
    raw === 'rg' ||
    raw === 'ripgrep' ||
    raw === 'search' ||
    suffix === 'search' ||
    raw === 'find' ||
    suffix === 'find' ||
    raw === 'glob' ||
    suffix === 'glob' ||
    raw.includes('search') ||
    raw.includes('grep') ||
    raw.includes('find_by_name') ||
    raw.includes('find_files') ||
    raw.includes('query')
  ) {
    return 'search';
  }

  // Shell / script execution
  if (
    raw === 'bash' ||
    raw.endsWith('_bash') ||
    raw === 'shell' ||
    suffix === 'shell' ||
    raw === 'exec' ||
    suffix === 'exec' ||
    raw === 'execute' ||
    raw === 'run_command' ||
    raw === 'run_script' ||
    raw === 'terminal' ||
    raw === 'powershell' ||
    raw === 'cmd' ||
    raw === 'eval' ||
    raw === 'codemode'
  ) {
    return 'exec';
  }

  return 'generic';
}

function flattenToolsForSummary(
  tools: readonly ChatToolCallItem[],
  expandCodemodeChildren: boolean,
): ChatToolCallItem[] {
  const out: ChatToolCallItem[] = [];
  for (const tool of tools) {
    if (
      expandCodemodeChildren &&
      tool.name === 'codemode' &&
      tool.children &&
      tool.children.length > 0
    ) {
      out.push(...flattenToolsForSummary(tool.children, expandCodemodeChildren));
    } else {
      out.push(tool);
    }
  }
  return out;
}

/** Collect all tool calls across a list of ChatTurnBlock items. */
export function collectToolsFromBlocks(blocks: readonly ChatTurnBlock[]): ChatToolCallItem[] {
  const out: ChatToolCallItem[] = [];
  for (const block of blocks) {
    if (block.kind === 'tools' && block.tools.length > 0) {
      out.push(...block.tools);
    }
  }
  return out;
}

/** Collect currently running tool calls (preferring running codemode children when present). */
export function collectRunningTools(tools: readonly ChatToolCallItem[]): ChatToolCallItem[] {
  const out: ChatToolCallItem[] = [];
  for (const tool of tools) {
    if (tool.name === 'codemode' && tool.children && tool.children.length > 0) {
      const runningChildren = collectRunningTools(tool.children);
      if (runningChildren.length > 0) {
        out.push(...runningChildren);
        continue;
      }
    }
    if (tool.status === 'running') {
      out.push(tool);
    }
  }
  return out;
}

function formatCategoryClause(
  category: SemanticToolCategory,
  count: number,
  isLive: boolean,
  isTailOther: boolean,
): { zh: string; en: string } {
  const n = Math.max(1, count);
  if (isTailOther) {
    return isLive
      ? { zh: `其他 ${n} 项操作`, en: `${n} other ${n === 1 ? 'action' : 'actions'}` }
      : { zh: `执行了其他 ${n} 项操作`, en: `ran ${n} other ${n === 1 ? 'action' : 'actions'}` };
  }
  switch (category) {
    case 'read':
      return isLive
        ? { zh: `读取 ${n} 个文件`, en: `reading ${n} ${n === 1 ? 'file' : 'files'}` }
        : { zh: `读取了 ${n} 个文件`, en: `read ${n} ${n === 1 ? 'file' : 'files'}` };
    case 'search':
      return isLive
        ? { zh: `搜索 ${n} 次`, en: `searching ${n} ${n === 1 ? 'time' : 'times'}` }
        : { zh: `搜索了 ${n} 次`, en: `searched ${n} ${n === 1 ? 'time' : 'times'}` };
    case 'list':
      return isLive
        ? { zh: `查看 ${n} 个目录`, en: `listing ${n} ${n === 1 ? 'directory' : 'directories'}` }
        : { zh: `查看了 ${n} 个目录`, en: `listed ${n} ${n === 1 ? 'directory' : 'directories'}` };
    case 'exec':
      return isLive
        ? { zh: `运行 ${n} 条命令`, en: `running ${n} ${n === 1 ? 'command' : 'commands'}` }
        : { zh: `运行了 ${n} 条命令`, en: `ran ${n} ${n === 1 ? 'command' : 'commands'}` };
    case 'edit':
      return isLive
        ? { zh: `修改 ${n} 个文件`, en: `editing ${n} ${n === 1 ? 'file' : 'files'}` }
        : { zh: `修改了 ${n} 个文件`, en: `edited ${n} ${n === 1 ? 'file' : 'files'}` };
    case 'web':
      return isLive
        ? { zh: `访问 ${n} 个网页`, en: `fetching ${n} web ${n === 1 ? 'page' : 'pages'}` }
        : { zh: `访问了 ${n} 个网页`, en: `fetched ${n} web ${n === 1 ? 'page' : 'pages'}` };
    case 'browser':
      return isLive
        ? { zh: `操作浏览器 ${n} 次`, en: `using browser ${n} ${n === 1 ? 'time' : 'times'}` }
        : { zh: `操作了浏览器 ${n} 次`, en: `used browser ${n} ${n === 1 ? 'time' : 'times'}` };
    case 'send_to':
      return isLive
        ? { zh: `发送 ${n} 条协作消息`, en: `sending ${n} ${n === 1 ? 'message' : 'messages'}` }
        : { zh: `发送了 ${n} 条协作消息`, en: `sent ${n} ${n === 1 ? 'message' : 'messages'}` };
    case 'schedule':
      return isLive
        ? { zh: `处理 ${n} 个定时任务`, en: `updating ${n} ${n === 1 ? 'schedule' : 'schedules'}` }
        : { zh: `处理了 ${n} 个定时任务`, en: `updated ${n} ${n === 1 ? 'schedule' : 'schedules'}` };
    case 'generic':
    default:
      return isLive
        ? { zh: `调用 ${n} 个工具`, en: `running ${n} ${n === 1 ? 'tool' : 'tools'}` }
        : { zh: `调用了 ${n} 个工具`, en: `used ${n} ${n === 1 ? 'tool' : 'tools'}` };
  }
}

function capitalizeFirst(value: string): string {
  if (!value) return value;
  return value[0].toUpperCase() + value.slice(1);
}

function joinEnglishClauses(clauses: readonly string[]): string {
  if (clauses.length === 0) return '';
  if (clauses.length === 1) return capitalizeFirst(clauses[0]);
  if (clauses.length === 2) return capitalizeFirst(`${clauses[0]} and ${clauses[1]}`);
  return capitalizeFirst(`${clauses.slice(0, -1).join(', ')}, and ${clauses[clauses.length - 1]}`);
}

/**
 * Summarize a list of tool calls into a concise natural-language Chinese/English phrase.
 * Examples:
 * - live: "正在读取 2 个文件、运行 1 条命令" / "Reading 2 files and running 1 command"
 * - done: "读取了 3 个文件，搜索了 2 次" / "Read 3 files and searched 2 times"
 */
export function summarizeToolCalls(
  tools: readonly ChatToolCallItem[],
  t: SemanticTranslateFn,
  options?: SemanticToolSummaryOptions,
): SemanticToolSummaryResult {
  const isLive = options?.isLive === true;
  const maxClauses = Math.max(1, options?.maxClauses ?? 3);
  const expandCodemodeChildren = options?.expandCodemodeChildren ?? true;

  const flattened = flattenToolsForSummary(tools, expandCodemodeChildren);
  if (flattened.length === 0) {
    return {
      phrase: null,
      totalCount: 0,
      counts: {},
      genericOnly: false,
      hasRunning: false,
      errorCount: 0,
    };
  }

  const counts: Partial<Record<SemanticToolCategory, number>> = {};
  const firstSeen = new Map<SemanticToolCategory, number>();
  let hasRunning = false;
  let errorCount = 0;

  for (let i = 0; i < flattened.length; i += 1) {
    const tool = flattened[i];
    if (tool.status === 'running') hasRunning = true;
    if (tool.status === 'error') errorCount += 1;
    const cat = classifyToolName(tool.displayName || tool.name);
    counts[cat] = (counts[cat] ?? 0) + 1;
    if (!firstSeen.has(cat)) firstSeen.set(cat, i);
  }

  const entries = (Object.entries(counts) as Array<[SemanticToolCategory, number]>).filter(
    ([, count]) => count > 0,
  );
  const genericOnly = entries.length === 1 && entries[0][0] === 'generic';

  // Order specialized categories before generic, preferring higher count then first-seen order.
  entries.sort(([catA, countA], [catB, countB]) => {
    if (catA === 'generic' && catB !== 'generic') return 1;
    if (catB === 'generic' && catA !== 'generic') return -1;
    if (countB !== countA) return countB - countA;
    const seenA = firstSeen.get(catA) ?? CATEGORY_PRIORITY.indexOf(catA);
    const seenB = firstSeen.get(catB) ?? CATEGORY_PRIORITY.indexOf(catB);
    return seenA - seenB;
  });

  const zhClauses: string[] = [];
  const enClauses: string[] = [];

  if (entries.length <= maxClauses) {
    for (const [cat, count] of entries) {
      const clause = formatCategoryClause(cat, count, isLive, false);
      zhClauses.push(clause.zh);
      enClauses.push(clause.en);
    }
  } else {
    const keepCount = Math.max(1, maxClauses - 1);
    const kept = entries.slice(0, keepCount);
    const overflowCount = entries.slice(keepCount).reduce((sum, [, c]) => sum + c, 0);
    for (const [cat, count] of kept) {
      const clause = formatCategoryClause(cat, count, isLive, false);
      zhClauses.push(clause.zh);
      enClauses.push(clause.en);
    }
    if (overflowCount > 0) {
      const tail = formatCategoryClause('generic', overflowCount, isLive, true);
      zhClauses.push(tail.zh);
      enClauses.push(tail.en);
    }
  }

  const zhPhrase = isLive ? `正在${zhClauses.join('、')}` : zhClauses.join('，');
  const enPhrase = joinEnglishClauses(enClauses);

  return {
    phrase: t(zhPhrase, enPhrase),
    totalCount: flattened.length,
    counts,
    genericOnly,
    hasRunning,
    errorCount,
  };
}
