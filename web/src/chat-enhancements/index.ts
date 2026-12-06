export {
  classifyToolName,
  collectRunningTools,
  collectToolsFromBlocks,
  summarizeToolCalls,
  type SemanticToolCategory,
  type SemanticToolSummaryOptions,
  type SemanticToolSummaryResult,
  type SemanticTranslateFn,
} from './semanticTools';

export {
  CollapsibleUserBubble,
  DEFAULT_COLLAPSE_MAX_CHARS,
  DEFAULT_COLLAPSE_MAX_LINES,
  shouldCollapseUserText,
  type CollapsibleUserBubbleProps,
} from './CollapsibleUserBubble';

export {
  SelectionQuotePopover,
  type SelectionQuotePayload,
  type SelectionQuotePopoverProps,
} from './SelectionQuotePopover';

export {
  UserMessageRail,
  jumpToTurnElement,
  scrollTurnToTop,
  type UserMessageRailItem,
  type UserMessageRailProps,
} from './UserMessageRail';

export {
  FIND_HIT_ACTIVE_CLASS,
  FIND_HIT_ATTR,
  FIND_HIT_CLASS,
  REVEAL_MATCH_EVENT,
  applyFindHighlights,
  clearFindHighlights,
  revealFindMatch,
  setActiveFindHighlight,
  type FindHighlightOptions,
  type FindHighlightResult,
} from './findHighlight';

export {
  InChatFindBar,
  useInChatFindShortcut,
  type InChatFindBarProps,
  type InChatFindMatchState,
  type UseInChatFindShortcutOptions,
} from './InChatFindBar';
