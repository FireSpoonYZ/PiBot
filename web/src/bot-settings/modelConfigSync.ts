// 进程内轻量化模型配置同步总线（无 desktop/ 或 host-core/ 依赖，供共享前端、桌面端与中心管理页复用）。
// 用于在底部快捷模型切换器、Bot 设置面板与中心管理页之间即时同步单 Bot 或全局模型变更。

import type { BotModelConfig } from '../../../center-contract/index.js';

export type {
  BotModelConfig as BotModelConfigSnapshot,
  ModelSelection as BotModelSelectionSnapshot,
} from '../../../center-contract/index.js';

export type BotModelConfigSyncEvent =
  | {
      kind: 'bot';
      deviceId: string;
      botId: string;
      config?: BotModelConfig;
      source?: symbol;
    }
  | {
      kind: 'stars';
      starredModels: string[];
      source?: symbol;
    }
  | {
      kind: 'all';
      source?: symbol;
    };

type BotModelConfigListener = (event: BotModelConfigSyncEvent) => void;

const listeners = new Set<BotModelConfigListener>();

export function publishBotModelConfigChange(event: BotModelConfigSyncEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // 隔离单个订阅者异常，避免阻断其他视图同步。
    }
  }
}

export function subscribeBotModelConfigChange(listener: BotModelConfigListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
