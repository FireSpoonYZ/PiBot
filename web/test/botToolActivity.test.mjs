import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyBotTool,
  formatBotToolStatusLabel,
  normalizeBotToolName,
} from '../src/botToolActivity.ts';
import { resolveBotToolMascotState } from '../src/mascotStateMachine.ts';

const tZh = (zh, _en) => zh;
const tEn = (_zh, en) => en;

test('normalizeBotToolName splits camelCase, snake_case, and mcp__<server>__<leaf> prefixes cleanly', () => {
  assert.equal(normalizeBotToolName(''), null);
  assert.equal(normalizeBotToolName('   '), null);
  assert.equal(normalizeBotToolName(null), null);
  assert.equal(normalizeBotToolName(undefined), null);

  assert.deepEqual(normalizeBotToolName('  formatCode  '), {
    raw: 'formatCode',
    key: 'format_code',
    server: null,
    leaf: 'format_code',
    tokens: ['format', 'code'],
  });

  assert.deepEqual(normalizeBotToolName('mcp__gmail__get_message'), {
    raw: 'mcp__gmail__get_message',
    key: 'mcp__gmail__get_message',
    server: 'gmail',
    leaf: 'get_message',
    tokens: ['get', 'message'],
  });

  assert.deepEqual(normalizeBotToolName('mcp__google_calendar__list_events'), {
    raw: 'mcp__google_calendar__list_events',
    key: 'mcp__google_calendar__list_events',
    server: 'google_calendar',
    leaf: 'list_events',
    tokens: ['list', 'events'],
  });
});

test('classifyBotTool covers every repository tool with exact state and bilingual status labels', () => {
  const exactCases = [
    // reading
    ['read', 'reading', 'reading', '正在读取', 'Reading'],
    ['ls', 'reading', 'reading', '正在读取', 'Reading'],
    ['read_scope', 'reading', 'reading', '正在读取', 'Reading'],
    ['list_scopes', 'reading', 'reading', '正在读取', 'Reading'],
    ['list_bots', 'reading', 'reading', '正在读取', 'Reading'],
    ['get_bot', 'reading', 'reading', '正在读取', 'Reading'],
    ['get_bot_capabilities', 'reading', 'reading', '正在读取', 'Reading'],
    ['get_bot_model', 'reading', 'reading', '正在读取', 'Reading'],
    ['get_bot_soul', 'reading', 'reading', '正在读取', 'Reading'],
    ['center_file_read_image', 'reading', 'reading', '正在读取', 'Reading'],
    ['file_memory_read', 'reading', 'reading', '正在读取', 'Reading'],
    ['hindsight_get', 'reading', 'reading', '正在读取', 'Reading'],
    ['hindsight_source', 'reading', 'reading', '正在读取', 'Reading'],
    ['hindsight_status', 'reading', 'reading', '正在读取', 'Reading'],

    // searching
    ['grep', 'searching', 'searching', '正在搜索', 'Searching'],
    ['find', 'searching', 'searching', '正在搜索', 'Searching'],
    ['tool_search', 'searching', 'searching', '正在搜索', 'Searching'],
    ['session_search', 'searching', 'searching', '正在搜索', 'Searching'],
    ['hindsight_recall', 'searching', 'searching', '正在搜索', 'Searching'],
    ['vault_find', 'searching', 'searching', '正在搜索', 'Searching'],
    ['web_search', 'searching', 'searching', '正在搜索', 'Searching'],
    ['web_research', 'searching', 'searching', '正在搜索', 'Searching'],
    ['web_answer', 'searching', 'searching', '正在搜索', 'Searching'],

    // coding
    ['edit', 'coding', 'coding', '正在编写代码', 'Editing code'],
    ['write', 'coding', 'coding', '正在编写代码', 'Editing code'],

    // writing
    ['todo', 'writing', 'writing', '正在整理待办', 'Updating tasks'],
    ['task', 'writing', 'writing', '正在整理待办', 'Updating tasks'],
    ['schedule_task', 'writing', 'writing', '正在安排日程', 'Scheduling'],
    ['manage_bot_skill', 'writing', 'writing', '正在编写', 'Writing'],
    ['file_memory_put', 'writing', 'writing', '正在编写', 'Writing'],
    ['file_memory_forget', 'writing', 'writing', '正在编写', 'Writing'],
    ['hindsight_retain', 'writing', 'writing', '正在编写', 'Writing'],
    ['hindsight_retain_global', 'writing', 'writing', '正在编写', 'Writing'],
    ['hindsight_correct', 'writing', 'writing', '正在编写', 'Writing'],
    ['set_bot_soul', 'writing', 'writing', '正在编写', 'Writing'],
    ['update_bot_profile', 'writing', 'writing', '正在编写', 'Writing'],

    // running
    ['bash', 'running', 'running', '正在执行命令', 'Running command'],
    ['powershell', 'running', 'running', '正在执行命令', 'Running command'],

    // computing
    ['codemode', 'computing', 'computing', '正在运算', 'Computing'],
    ['hindsight_reflect', 'computing', 'computing', '正在复盘', 'Reflecting'],

    // controlling & cua_*
    ['shower', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['android_shower', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['android_apps', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['vault_fill', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['cua_click', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['cua_screenshot', 'controlling', 'controlling', '正在操作屏幕', 'Controlling screen'],
    ['bot_browser', 'controlling', 'controlling', '正在操作浏览器', 'Using browser'],

    // sending, spawning, uploading, receiving, speaking, waiting
    ['send_to', 'sending', 'sending', '正在发送', 'Sending'],
    ['abort_bot', 'sending', 'sending', '正在发送', 'Sending'],
    ['compact_bot', 'spawning', 'spawning', '正在整理上下文', 'Compacting'],
    ['center_file_upload_workspace', 'uploading', 'uploading', '正在上传', 'Uploading'],
    ['center_file_download_to_workspace', 'receiving', 'receiving', '正在获取', 'Receiving'],
    ['web_contents', 'receiving', 'receiving', '正在获取', 'Receiving'],
    ['android_speak', 'speaking', 'dictating', '正在播报', 'Speaking'],
    ['vault_unlock', 'waiting', 'waiting', '正在等待解锁', 'Awaiting unlock'],

    // configuring & generic
    ['create_bot', 'generic', 'working', '正在配置', 'Configuring'],
    ['create_room', 'generic', 'working', '正在配置', 'Configuring'],
    ['ensure_dm', 'generic', 'working', '正在配置', 'Configuring'],
    ['add_room_members', 'generic', 'working', '正在配置', 'Configuring'],
    ['set_bot_model', 'generic', 'working', '正在配置', 'Configuring'],
    ['set_bot_capability', 'generic', 'working', '正在配置', 'Configuring'],
    ['archive_bot', 'generic', 'working', '正在配置', 'Configuring'],
    ['unarchive_bot', 'generic', 'working', '正在配置', 'Configuring'],
    ['delete_bot', 'generic', 'working', '正在配置', 'Configuring'],
    ['clear_bot_history', 'generic', 'working', '正在配置', 'Configuring'],
    ['manage_bot_learning', 'generic', 'working', '正在配置', 'Configuring'],
    ['manage_bot_installation', 'generic', 'working', '正在配置', 'Configuring'],
    ['google_setup', 'generic', 'working', '正在配置', 'Configuring'],
    ['hindsight_retry', 'generic', 'working', '正在配置', 'Configuring'],
    ['ask_user_question', 'generic', 'working', '正在调用工具', 'Using tool'],
  ];

  for (const [toolName, expectedCategory, expectedState, zh, en] of exactCases) {
    const res = classifyBotTool(toolName);
    assert.equal(res.category, expectedCategory, `${toolName} category`);
    assert.equal(res.state, expectedState, `${toolName} state`);
    assert.equal(resolveBotToolMascotState(toolName), expectedState, `${toolName} delegate state`);
    assert.equal(formatBotToolStatusLabel(toolName, tZh), `${zh} · ${toolName}`, `${toolName} zh label`);
    assert.equal(formatBotToolStatusLabel(toolName, tEn), `${en} · ${toolName}`, `${toolName} en label`);
  }
});

test('classifyBotTool handles MCP leaf tokens and eliminates all substring false positives', () => {
  const tokenAndGuardCases = [
    // MCP mail/calendar domain & actions
    ['mcp__gmail__send_message', 'sending'],
    ['mcp__gmail__get_message', 'receiving'],
    ['mcp__google_calendar__list_events', 'receiving'],
    ['gmail__create_draft', 'writing'],
    ['mcp__github__edit_issue', 'coding'],
    ['mcp__fs__write_source', 'coding'],
    ['mcp__notion__write_block', 'writing'],

    // Former substring false positives (F10)
    ['hindsight_retain_global', 'writing'], // global !== glob
    ['latest_news', 'working'], // latest !== test
    ['openai_models', 'working'], // openai !== open
    ['review_pr', 'working'], // review !== view
    ['preview_image', 'working'], // preview !== view
    ['information', 'working'], // information !== format
    ['truncate_buffer', 'working'], // truncate !== cat
    ['list_tools', 'working'], // list !== ls
    ['async_job', 'working'], // async !== sync
    ['postgres_status', 'working'], // postgres !== post
    ['postgres_query', 'searching'], // query token matches searching, not post -> sending
    ['locate_x', 'searching'], // whole-token locate -> searching
    ['get_location', 'working'], // location !== locate
    ['bot_browser', 'controlling'], // browser -> controlling, not browse -> reading
  ];

  for (const [toolName, expectedState] of tokenAndGuardCases) {
    assert.equal(
      classifyBotTool(toolName).state,
      expectedState,
      `expected ${toolName} -> ${expectedState}`,
    );
  }
});
