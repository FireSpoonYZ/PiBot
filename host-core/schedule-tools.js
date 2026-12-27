// host-core/schedule-tools.js
// Cross-platform `schedule_task` tool for all Bots (primary and non-primary)
// across all session contexts (primary 1-on-1 chat, room, dm).
// Supports managing the current Bot's own scheduled tasks (default) as well as
// managing another Bot's scheduled tasks on the local or remote Host via
// optional `deviceId` and `botId` parameters.

import { defineTool } from '@earendil-works/pi-durable';
import { SCHEDULE_TOOL_PROPERTIES } from '../center-contract/operations/automation.js';
import { resolveBotIdentity } from './bot-identity.js';
import { assertId, messageError } from './message-protocol.js';
import { CONTROL_ERROR_CODES } from './remote-control-protocol.js';
import {
  normalizeScheduleTaskInput,
  sanitizeScheduleReceipt,
} from './schedule-protocol.js';

const MAX_TEXT_OUTPUT_BYTES = 50 * 1024;

const TOOL_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'BOT_NOT_FOUND',
  'BOT_ARCHIVED',
  'BOT_CONTEXT_REQUIRED',
  'REQUEST_CONFLICT',
  'STORE_FAILED',
  'UNSUPPORTED_SCHEMA',
  'RESPONSE_TOO_LARGE',
  'CENTER_REQUEST_FAILED',
  'NOT_FOUND',
  'FORBIDDEN',
  'VALIDATION_FAILED',
  'ANDROID_NATIVE_UNAVAILABLE',
  'ANDROID_NATIVE_BUSY',
  'ANDROID_NATIVE_ERROR',
  'ANDROID_NATIVE_UNCONFIRMED',
  ...CONTROL_ERROR_CODES,
]);

function textOutput(text) {
  return { output: [{ type: 'text', text }] };
}

function errorOutput(code, message, outcome) {
  return {
    ...textOutput(
      JSON.stringify({
        code,
        message,
        ...(outcome ? { outcome } : {}),
      }),
    ),
    isError: true,
  };
}

function checkedTextOutput(text, tooLargeCode, tooLargeMessage) {
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_OUTPUT_BYTES) {
    return errorOutput(tooLargeCode, tooLargeMessage);
  }
  return textOutput(text);
}

function assertWellFormedStrings(value) {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) {
      throw messageError('INVALID_ARGUMENT', '字符串参数包含未配对的 UTF-16 代理项');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertWellFormedStrings(item);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) assertWellFormedStrings(item);
  }
}

export function createScheduleTools({ host, getHarness, schedules, collaboration }) {
  return [
    defineTool({
      name: 'schedule_task',
      description:
        '管理 Bot 的主私聊定时任务（支持 Android、Windows、Linux 等所有运行中的 Host，主 Bot 与普通 Bot 在私聊、room、dm 中均可调用）。' +
        '不传 deviceId/botId 时默认管理当前 Bot 自己的定时任务；传入 botId（及可选 deviceId）时可查看或管理本机或远程设备上指定 Bot 的定时任务。' +
        '任务在目标 Host 在线运行期间按计划触发并提交到目标 Bot 的主私聊会话；missedPolicy 默认 skip（离线错过不补发），设为 once 时离线错过并在恢复在线后补发一次，未开启的任务不补发。' +
        'action=list 列出目标 Bot 的任务摘要（不含完整 prompt；可选 enabled 筛选及 cursor/limit 分页，返回目标 Host 的 now（Unix 毫秒）和 timeZone）；' +
        'action=get 按 id 查看单条任务完整详情（含 prompt、skills、调度规则、delivery/missedPolicy、闹钟设置、nextRunAt 与 nextRuns）；' +
        'create 新建任务，title/prompt/repeat 必填，ID 由宿主分配，不接受 id/revision；' +
        'update/delete/setEnabled 必须提供 id 和正整数 revision 做严格 CAS（先 list 获取最新 id 与 revision），update 会在提供新字段时即校验格式并由目标 Host 完成最终合并验证；写入仅返回必要回执。' +
        'repeat 支持 once/daily/weekly/monthly/statutoryWorkday/statutoryHoliday/cron/interval：' +
        'once 需传 time（HH:mm）与可选 date（YYYY-MM-DD，按目标 Host 时区，过去时刻拒绝；不填则安排在下一次到点；update 可传 date=null 清除日期），到点触发或跳过即删除；' +
        'daily/weekly/monthly/statutoryWorkday/statutoryHoliday 传 time（单个 HH:mm）或 times（1..24 个不重复 HH:mm），二者互斥；' +
        'cron 传标准五段 cron（1..256 字符，支持数字、* , - / 与英文月和星期的三字母缩写，例如 0 8-20/4 * * * 表示每天 08/12/16/20 点）及可选 calendarFilter（all|statutoryWorkday|statutoryHoliday，仅 cron 可用），不传 time/times；cron 按日历字段匹配，不代表每隔任意时长；' +
        'interval 传 intervalMinutes（1..525600 整数，从创建或间隔变更起按固定时长触发），不传 time/times。' +
        '通用可选 delivery（always 默认 | onChange 无事仅回 (pass) | silent 后台静默成功不展示，失败或待确认不隐藏）、missedPolicy（skip 默认 | once）、独立 alarmMode（alarmClock 默认 | exact）、vibrate（仅 Android 且每次汇报时在完成后震动）、skills（显式技能名数组，默认空，不从 prompt 推断）。' +
        'create/update/setEnabled/get 成功回执保留 task.nextRunAt（Unix 毫秒）并返回 task.nextRuns 数组（前 5 次预览，单次 1 项，禁用为空）；不接受也不公开 cronFields/intervalAnchorAt。切勿用 shell sleep/crontab/轮询替代定时任务。',
      parameters: {
        type: 'object',
        properties: { ...SCHEDULE_TOOL_PROPERTIES },
        required: ['action'],
        additionalProperties: false,
      },
      replay: 'unsafe',
      outputLimits: { maxBytes: MAX_TEXT_OUTPUT_BYTES },
      async execute(args, api, context) {
        try {
          context.abortSignal?.throwIfAborted();
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw messageError('INVALID_ARGUMENT', '参数必须是对象');
          }
          assertWellFormedStrings(args);
          const identity = await resolveBotIdentity(
            host,
            getHarness(),
            api.conversationId,
            context,
          );
          context.abortSignal?.throwIfAborted();

          if (args.deviceId !== undefined) assertId(args.deviceId, 'deviceId');
          if (args.botId !== undefined) assertId(args.botId, 'botId');
          const targetDeviceId =
            args.deviceId !== undefined ? args.deviceId : identity.deviceId;
          const targetBotId =
            args.botId !== undefined ? args.botId : identity.botId;

          const { deviceId: _deviceId, botId: _botId, ...scheduleInput } = args;
          if (Object.hasOwn(scheduleInput, 'deleteAfterRun')) {
            throw messageError('INVALID_ARGUMENT', '未知参数: deleteAfterRun');
          }
          const normalizedInput = normalizeScheduleTaskInput(scheduleInput);
          if (normalizedInput.action === 'requestExactAlarm') {
            throw messageError('INVALID_ARGUMENT', '未知操作: requestExactAlarm');
          }
          if (
            normalizedInput.action === 'update' &&
            Object.keys(normalizedInput).length <= 3
          ) {
            throw messageError('INVALID_ARGUMENT', 'update 至少需要提供一个待修改字段');
          }

          let result;
          if (targetDeviceId === host.deviceId) {
            const bot = host.getBot(targetBotId);
            if (!bot) {
              throw messageError('BOT_NOT_FOUND', `bot not found: ${targetBotId}`);
            }
            if (
              bot.archivedAt !== null &&
              bot.archivedAt !== undefined &&
              (normalizedInput.action === 'create' ||
                normalizedInput.action === 'update' ||
                (normalizedInput.action === 'setEnabled' && normalizedInput.enabled === true))
            ) {
              throw messageError('BOT_ARCHIVED', 'bot is archived and read-only');
            }
            result = await schedules.execute(bot, normalizedInput, {
              taskId: api.taskId,
              signal: context.abortSignal,
            });
          } else {
            if (!collaboration || typeof collaboration.scheduleTask !== 'function') {
              throw messageError(
                'CONTROL_UNAVAILABLE',
                'remote schedule collaboration is unavailable',
              );
            }
            result = await collaboration.scheduleTask({
              deviceId: targetDeviceId,
              botId: targetBotId,
              input: normalizedInput,
              signal: context.abortSignal,
            });
          }

          context.abortSignal?.throwIfAborted();
          if (!result || typeof result !== 'object' || Array.isArray(result)) {
            throw messageError('STORE_FAILED', '定时任务响应无效');
          }
          const sanitized = sanitizeScheduleReceipt(result);
          return checkedTextOutput(
            JSON.stringify(sanitized),
            'RESPONSE_TOO_LARGE',
            '定时任务响应文本超过 50 KiB；未发送完整内容',
          );
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          if (!TOOL_ERROR_CODES.has(error?.code)) throw error;
          return errorOutput(error.code, error.message, error.outcome);
        }
      },
    }),
  ];
}
