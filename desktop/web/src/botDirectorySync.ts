// Pure bot-directory sync scheduler and directory merge helper.
// Kept free of Tauri/DOM dependencies so both BotChats and Node regression
// tests can import and exercise the exact same push vs legacy-poll state machine.

export const DIRECTORY_POLL_INTERVAL_MS = 2000;

/**
 * Push-feed safety interval: when both Center and the desktop broker confirm
 * `bot-directory-changed`, a stable chat page stops polling every 2s and only
 * performs a low-frequency cursor diff check as a safety net for dropped events.
 */
export const DIRECTORY_PUSH_SAFETY_INTERVAL_MS = 60000;

export type BotDirectoryChangeSignal = 'changed' | 'capabilities';

/** Optional push source; callers without one keep the legacy 2s poll unchanged. */
export interface BotDirectoryChangeFeed {
  /** `changed`: bot directory or device online status changed; `capabilities`: connection/capability state changed. */
  subscribe: (listener: (signal: BotDirectoryChangeSignal) => void) => () => void;
}

export type BotDirectorySyncOutcome = 'push' | 'poll' | 'error' | 'ignored';

export interface BotDirectorySyncSchedulerOptions {
  load: () => Promise<BotDirectorySyncOutcome>;
  feed?: BotDirectoryChangeFeed | null;
  pollIntervalMs?: number;
  safetyIntervalMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface BotDirectorySyncScheduler {
  start(): void;
  trigger(): void;
  dispose(): void;
}

export interface DirectoryBotLike {
  deviceId: string;
  botId: string;
  online: boolean;
}

export interface DirectorySnapshotLike<TBot extends DirectoryBotLike> {
  devices: readonly { deviceId: string; online: boolean }[];
  bots: readonly TBot[];
  errors: readonly { deviceId: string }[];
  changeFeed?: 'push';
}

/**
 * Merge a freshly fetched bot directory with previously rendered entries.
 *
 * - In Center-authoritative `changeFeed === 'push'` mode, `directory.bots`
 *   already includes offline active devices and excludes deleted bots / revoked
 *   devices, so we must NOT resurrect removed bots from `previous`. We only
 *   preserve prior entries as offline if an active device had a transient probe
 *   error and returned no bots in `directory.bots`.
 * - In legacy/standalone mode (`changeFeed !== 'push'`), preserve the existing
 *   offline-device cache retention behavior.
 */
export function mergeBotDirectoryEntries<TBot extends DirectoryBotLike>(
  previous: readonly TBot[],
  directory: DirectorySnapshotLike<TBot>,
): TBot[] {
  const errorDeviceIds = new Set(directory.errors.map((error) => error.deviceId));
  if (directory.changeFeed === 'push') {
    if (errorDeviceIds.size === 0) return [...directory.bots];
    const knownDeviceIds = new Set(directory.devices.map((device) => device.deviceId));
    return [
      ...directory.bots,
      ...previous
        .filter(
          (b) =>
            errorDeviceIds.has(b.deviceId) &&
            knownDeviceIds.has(b.deviceId) &&
            !directory.bots.some((next) => next.deviceId === b.deviceId && next.botId === b.botId),
        )
        .map((b) => ({ ...b, online: false })),
    ];
  }

  const unavailable = new Set(directory.devices.filter((d) => !d.online).map((d) => d.deviceId));
  for (const deviceId of errorDeviceIds) unavailable.add(deviceId);
  return [
    ...directory.bots,
    ...previous
      .filter(
        (b) =>
          (unavailable.has(b.deviceId) ||
            !directory.devices.some((d) => d.deviceId === b.deviceId)) &&
          !directory.bots.some(
            (next) => next.deviceId === b.deviceId && next.botId === b.botId,
          ),
      )
      .map((b) => ({ ...b, online: false })),
  ];
}

export function createBotDirectorySyncScheduler({
  load,
  feed = null,
  pollIntervalMs = DIRECTORY_POLL_INTERVAL_MS,
  safetyIntervalMs = DIRECTORY_PUSH_SAFETY_INTERVAL_MS,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (handle) => clearTimeout(handle),
}: BotDirectorySyncSchedulerOptions): BotDirectorySyncScheduler {
  const pollMs = Math.max(50, pollIntervalMs);
  const safetyMs = Math.max(pollMs, safetyIntervalMs);

  let started = false;
  let disposed = false;
  let running = false;
  let rerun = false;
  let lastDelay = pollMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeoutFn(timer);
      timer = undefined;
    }
  };

  const run = async (): Promise<void> => {
    if (disposed) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    clearTimer();
    let nextDelay = lastDelay;
    try {
      const outcome = await load();
      if (disposed) return;
      if (outcome === 'push') {
        nextDelay = safetyMs;
        lastDelay = safetyMs;
      } else if (outcome === 'poll' || outcome === 'error') {
        nextDelay = pollMs;
        lastDelay = pollMs;
      }
    } catch {
      if (disposed) return;
      nextDelay = pollMs;
      lastDelay = pollMs;
    } finally {
      running = false;
    }
    if (disposed) return;
    if (rerun) {
      rerun = false;
      void run();
      return;
    }
    timer = setTimeoutFn(() => {
      timer = undefined;
      void run();
    }, nextDelay);
  };

  return {
    start(): void {
      if (disposed || started) return;
      started = true;
      if (feed) {
        unsubscribe = feed.subscribe(() => {
          void run();
        });
      }
      void run();
    },
    trigger(): void {
      if (disposed) return;
      void run();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      rerun = false;
      clearTimer();
      const unsub = unsubscribe;
      unsubscribe = undefined;
      unsub?.();
    },
  };
}
