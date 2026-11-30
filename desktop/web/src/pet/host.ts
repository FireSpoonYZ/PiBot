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
import { completePetAction } from './drafts';

export interface StartDesktopPetHostOptions {
  onOpenBot?: (deviceId: string, botId: string) => void;
  onOpenFiles?: (fileId?: string) => void;
}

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
  const start = () => {
    if (started) return;
    started = true;
    controller.start();
  };
  const stop = () => {
    started = false;
    controller.stop();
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
      (result) => emitTo('pet', PET_EVENTS.result, completePetAction(payload, result, localStorage)),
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
  // Reloading the main document must reconnect an already-open pet.
  if ((await petWindow('status')).visible) start();
  return () => {
    unlistenAction();
    unlistenFileDrop();
    unlistenWindow();
    stop();
  };
}
