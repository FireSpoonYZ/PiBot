import { useMemo } from 'react';
import type { BotLiveState } from '../../host-core/index.js';
import {
  chatTurnsWithoutBotDm,
  chatTurnsWithoutToolOutput,
  isHiddenLiveChannel,
  parseHistoryEntries,
  type KnownBotSummary,
  type MessageAttribution,
  type ParseHistoryOptions,
} from './chatTurnModel.ts';
import { selectActiveLiveTool } from './liveToolActivity.ts';

interface PrimaryChatTurnsOptions {
  items: Array<Record<string, unknown>>;
  clearedAfterEntryId: number;
  selfBotId: string | undefined;
  isBusy: boolean;
  live: BotLiveState | null | undefined;
  liveAttribution?: MessageAttribution;
  livePaused?: boolean;
  durableWaits: BotLiveState['durableWaits'];
  knownBots?: readonly KnownBotSummary[];
  trackAssistantTextEntries?: boolean;
  hideBotDm: boolean;
  hideToolOutput: boolean;
}

export function usePrimaryChatTurns({
  items, clearedAfterEntryId, selfBotId, isBusy, live, liveAttribution, livePaused,
  durableWaits, knownBots, trackAssistantTextEntries, hideBotDm, hideToolOutput,
}: PrimaryChatTurnsOptions) {
  // 旧 Host 可能没有 generation.attribution，此时从合并后的历史判断协作来源。
  const liveIsCollaborative = useMemo(
    () => isBusy && isHiddenLiveChannel(items, selfBotId, liveAttribution, hideBotDm),
    [isBusy, items, selfBotId, liveAttribution, hideBotDm],
  );
  const generation = liveIsCollaborative ? undefined : live?.generation;
  const displayGeneratingText = typeof generation?.text === 'string' ? generation.text : '';
  const displayGeneratingBlocks = generation?.blocks;
  const tools: unknown = live?.tools;
  const liveTools: ParseHistoryOptions['liveTools'] = Array.isArray(tools) ? tools : undefined;

  const allTurns = useMemo(() => {
    if (selfBotId === undefined) return [];
    return parseHistoryEntries(items, clearedAfterEntryId, {
      selfBotId, isBusy, liveTools, liveAttribution, knownBots, durableWaits, trackAssistantTextEntries,
      liveGeneratingText: displayGeneratingText,
      liveGeneratingBlocks: displayGeneratingBlocks,
    });
  }, [items, clearedAfterEntryId, selfBotId, isBusy, liveTools, liveAttribution, knownBots,
    durableWaits, trackAssistantTextEntries, displayGeneratingText, displayGeneratingBlocks]);

  const turnsAfterDmFilter = useMemo(
    () => (hideBotDm ? chatTurnsWithoutBotDm(allTurns) : allTurns),
    [allTurns, hideBotDm],
  );
  const visibleTurns = useMemo(
    () => hideToolOutput
      ? chatTurnsWithoutToolOutput(turnsAfterDmFilter, { preserveBotDmSendTo: !hideBotDm })
      : turnsAfterDmFilter,
    [turnsAfterDmFilter, hideBotDm, hideToolOutput],
  );
  const activeLiveTool = useMemo(
    () => livePaused || liveIsCollaborative || hideToolOutput ? null : selectActiveLiveTool(liveTools),
    [livePaused, liveIsCollaborative, hideToolOutput, liveTools],
  );

  return { allTurns, turnsAfterDmFilter, visibleTurns, liveIsCollaborative, displayGeneratingText, activeLiveTool };
}
