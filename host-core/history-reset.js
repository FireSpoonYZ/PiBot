// Directory pushes may arrive after the reset receipt. A legacy preview has
// no comparable entry ID, so only clear it on explicit success, not history load.
export function botAfterClear(bot, cutoff, confirmed = false) {
  if (bot.lastReply) {
    if (bot.lastReply.entryId > cutoff) return bot;
  } else if (!confirmed || !bot.lastPreview) {
    return bot;
  }
  return { ...bot, lastPreview: null, lastReply: undefined };
}

// Shared by the Host and both clients: an older plugin or a late response can
// still describe the last prepared request until the first post-reset turn.
export function contextStatusAfterClear(report, cutoff) {
  if (!report?.prepared || !(cutoff > 0 && report.prepared.cutoff <= cutoff)) return report;
  return {
    ...report,
    status: {
      tokenCount: 0,
      contextUsage: 0,
      modelContextLimit: report.prepared.contextWindow,
      activeBlocks: 0,
      totalBlocks: 0,
      tokensCompressed: 0,
      breakdown: {},
    },
    prepared: null,
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
  };
}
