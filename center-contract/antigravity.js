// Browser-safe shared constants for the Center-backed Antigravity ACP provider.
export const ANTIGRAVITY_PROVIDER_ID = 'antigravity-acp';
export const ANTIGRAVITY_API = 'pibot-antigravity-acp';
export const ANTIGRAVITY_RUN_PATH = '/api/host/antigravity/run';
export const ANTIGRAVITY_TOOL_RESULT_PATH = '/api/host/antigravity/tool-result';
export const ANTIGRAVITY_STEER_PATH = '/api/host/antigravity/steer';
export const ANTIGRAVITY_CANCEL_PATH = '/api/host/antigravity/cancel';
export const ANTIGRAVITY_MAX_FRAME_BYTES = 33554432;
export const ANTIGRAVITY_ESCALATE_AFTER_MS = 150_000;
export const AGY_HISTORY_CHANGED = 'AGY_HISTORY_CHANGED';
export const AGY_QUOTA_EXHAUSTED = 'AGY_QUOTA_EXHAUSTED';
export const AGY_ACCOUNT_DISABLED_FAILURE = Object.freeze({
  code: 'AGY_ACCOUNT_DISABLED',
  message: '该账号的 Antigravity 服务已停用，请向提供方申诉。',
});
export const AGY_CLI_UNAVAILABLE_FAILURE = Object.freeze({
  code: 'AGY_CLI_UNAVAILABLE',
  message: 'Center 未挂载可用的 agy。请将宿主机的 agy 只读挂载到 /usr/local/bin/agy 并重建 Center 容器。',
});

export const ANTIGRAVITY_POLL_TOOL = {
  name: 'bridge_poll_result',
  description: 'Poll the result of an escalated host bridge tool call that returned STILL RUNNING with a callId.',
  parameters: {
    type: 'object',
    properties: { callId: { type: 'string', description: 'The callId returned in the STILL RUNNING acknowledgement.' } },
    required: ['callId'],
    additionalProperties: false,
  },
};
