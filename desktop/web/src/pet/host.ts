import { emitTo, listen } from '@tauri-apps/api/event';
import { desktopFilesDownload } from '../centerFilesApi';
import type { DesktopPanelApi } from '../types';
import { createDesktopPetController } from './controller';
import {
  PET_EVENTS,
  type DesktopPetAction,
  type DesktopPetWindowState,
  type PetFileDropEvent,
} from './protocol';
import { petWindow } from './windowApi';

export interface StartDesktopPetHostOptions {
  onOpenBot?: (deviceId: string, botId: string) => void;
  onOpenFiles?: (fileId?: string) => void;
}

const AVATAR_CONFIG_STORE_KEY = 'bot-hub-avatar-config-v2';
const AVATAR_UPDATED_EVENT = 'pibot:avatar-updated';
const BOT_DIRECTORY_CHANGED_EVENT = 'pibot:bot-directory-changed';

/** The main document owns the existing client; the pet never opens a second broker connection. */
export async function startDesktopPetHost(
  api: DesktopPanelApi,
  options: StartDesktopPetHostOptions = {},
): Promise<() => void> {
  const controller = createDesktopPetController(
    api,
    (snapshot) => {
      void emitTo('pet', PET_EVENTS.state, snapshot).catch(() => {});
    },
    {
      onOpenBot: (deviceId, botId) => {
        options.onOpenBot?.(deviceId, botId);
        void petWindow('show-main').catch(() => {});
      },
      onOpenFiles: (fileId) => {
        options.onOpenFiles?.(fileId);
        void petWindow('show-main').catch(() => {});
      },
    },
  );
  let started = false;
  let disposed = false;
  let refreshQueued = false;
  const start = () => {
    if (started || disposed) return;
    started = true;
    controller.start();
  };
  const stop = () => {
    started = false;
    refreshQueued = false;
    controller.stop();
  };
  const triggerRefresh = () => {
    if (disposed || !started || refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      if (disposed || !started) return;
      void controller.refresh();
    });
  };
  const unlistenAction = await listen<DesktopPetAction>(PET_EVENTS.action, ({ payload }) => {
    if (payload.kind === 'download-file') {
      void desktopFilesDownload(payload.fileId, payload.name, false).then(
        (result) =>
          emitTo('pet', PET_EVENTS.result, {
            id: payload.id,
            ok: true,
            data: result,
            message: `已保存到：${result.savedPath}`,
          }),
        (error: unknown) => {
          const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
          return emitTo('pet', PET_EVENTS.result, {
            id: payload.id,
            ok: false,
            message: code === 'CANCELLED' ? undefined : error instanceof Error ? error.message : String(error),
          });
        },
      ).catch(() => {});
      return;
    }
    start();
    void controller.handleAction(payload).then(
      (result) => emitTo('pet', PET_EVENTS.result, result),
      (error: unknown) => emitTo('pet', PET_EVENTS.result, {
        id: payload.id, ok: false,
        message: error instanceof Error ? error.message : String(error),
      }),
    ).catch(() => {});
  });
  const unlistenFileDrop = await listen<PetFileDropEvent>(PET_EVENTS.fileDrop, ({ payload }) => {
    if (payload.phase !== 'uploading' && payload.phase !== 'done' && payload.phase !== 'error') return;
    start();
    void controller.handlePetFileDrop(payload).then((feedback) => {
      if (feedback) {
        return emitTo('pet', PET_EVENTS.dropFeedback, feedback);
      }
    }).catch(() => {});
  });
  const unlistenWindow = await listen<DesktopPetWindowState>(PET_EVENTS.window, ({ payload }) => {
    if (payload.visible) start();
    else stop();
  });
  const unlistenDirectory = await listen(BOT_DIRECTORY_CHANGED_EVENT, () => {
    triggerRefresh();
  });
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === AVATAR_CONFIG_STORE_KEY) {
      triggerRefresh();
    }
  };
  const onAvatarUpdated = () => {
    triggerRefresh();
  };
  const onDirectoryChangedDom = () => {
    triggerRefresh();
  };
  if (hasWindow) {
    window.addEventListener('storage', onStorage);
    window.addEventListener(AVATAR_UPDATED_EVENT, onAvatarUpdated);
    window.addEventListener(BOT_DIRECTORY_CHANGED_EVENT, onDirectoryChangedDom);
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unlistenAction();
    unlistenFileDrop();
    unlistenWindow();
    unlistenDirectory();
    if (hasWindow && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(AVATAR_UPDATED_EVENT, onAvatarUpdated);
      window.removeEventListener(BOT_DIRECTORY_CHANGED_EVENT, onDirectoryChangedDom);
    }
    stop();
  };
  // Reloading the main document must reconnect an already-open pet.
  try {
    if ((await petWindow('status')).visible) start();
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
