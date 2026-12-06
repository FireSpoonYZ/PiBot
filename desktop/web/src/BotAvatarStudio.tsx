// Bot 头像由中心保存，本地缓存只用于展示。
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import {
  AvatarEyePicker,
  AvatarLivePreviewStage,
  AvatarMouthPicker,
} from '../../../web/src/AvatarExpressionControls';
import {
  GROK_COLOR_PALETTE,
  GROK_EYE_STYLE_LIST,
  GROK_MOUTH_STYLE_LIST,
  GROK_SHAPE_ORDER,
  GrokBotAvatar,
  getDefaultBotAvatarPreset,
  normalizeEyeStyle,
  normalizeMouthStyle,
  resolveBotAvatarPreset,
  type BotAvatarEyeStyle,
  type BotAvatarMouthStyle,
  type GrokAvatarPreset,
} from '../../../web/src/GrokBotAvatar';
import { saveCentralBotAvatar } from '../../../web/src/botAvatarSync';
import { ErrorNotice, useAction, useText } from '../../../web/src/ui';
import type { DesktopPanelApi } from './types';

const AVATAR_CONFIG_STORE_KEY = 'bot-hub-avatar-config-v2';
const AVATAR_UPDATED_EVENT = 'pibot:avatar-updated';
const BOT_DIRECTORY_CHANGED_EVENT = 'pibot:bot-directory-changed';
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeDraftPreset(
  preset: GrokAvatarPreset,
  botKey: string,
  roleName?: string,
  isPrimary?: boolean,
): GrokAvatarPreset {
  const fallback = getDefaultBotAvatarPreset(botKey, roleName, isPrimary);
  const shapeInfo =
    GROK_SHAPE_ORDER.find((item) => item.shape === preset.shape) ??
    GROK_SHAPE_ORDER.find((item) => item.shape === fallback.shape);
  const shape = shapeInfo?.shape ?? fallback.shape;
  const color = HEX_COLOR_RE.test(preset.color) ? preset.color : fallback.color;
  const colorInfo = GROK_COLOR_PALETTE.find(
    (item) => item.hex.toLowerCase() === color.toLowerCase(),
  );
  const rotation =
    typeof preset.rotation === 'number' &&
    Number.isFinite(preset.rotation) &&
    preset.rotation >= -360 &&
    preset.rotation <= 360
      ? preset.rotation
      : (shapeInfo?.rotation ?? fallback.rotation);
  const expressionIndex =
    typeof preset.expressionIndex === 'number' &&
    Number.isInteger(preset.expressionIndex) &&
    preset.expressionIndex >= 0 &&
    preset.expressionIndex <= 5
      ? preset.expressionIndex
      : fallback.expressionIndex;
  const id = (preset.id || `${shape}-${colorInfo?.id ?? color.slice(1)}`).slice(0, 128);
  const labelZh = (
    preset.labelZh ||
    colorInfo?.labelZh ||
    shapeInfo?.labelZh ||
    fallback.labelZh
  ).slice(0, 128);
  const labelEn = (
    preset.labelEn ||
    colorInfo?.labelEn ||
    shapeInfo?.labelEn ||
    fallback.labelEn
  ).slice(0, 128);
  return {
    id,
    shape,
    color,
    rotation,
    expressionIndex,
    labelZh,
    labelEn,
    eyeStyle: normalizeEyeStyle(preset.eyeStyle),
    mouthStyle: normalizeMouthStyle(preset.mouthStyle),
  };
}

function toPersistedAvatar(
  draft: GrokAvatarPreset,
  botKey: string,
  roleName?: string,
  isPrimary?: boolean,
): GrokAvatarPreset {
  const normalized = normalizeDraftPreset(draft, botKey, roleName, isPrimary);
  const eyeStyle = normalizeEyeStyle(normalized.eyeStyle);
  const mouthStyle = normalizeMouthStyle(normalized.mouthStyle);
  const payload: GrokAvatarPreset = {
    id: normalized.id,
    shape: normalized.shape,
    color: normalized.color,
    rotation: normalized.rotation,
    expressionIndex: normalized.expressionIndex,
    labelZh: normalized.labelZh,
    labelEn: normalized.labelEn,
  };
  if (eyeStyle !== 'auto') payload.eyeStyle = eyeStyle;
  if (mouthStyle !== 'none') payload.mouthStyle = mouthStyle;
  return payload;
}

function avatarPresetSignature(preset: GrokAvatarPreset): string {
  return [
    preset.id,
    preset.shape,
    preset.color.toLowerCase(),
    preset.rotation,
    preset.expressionIndex,
    preset.labelZh,
    preset.labelEn,
    normalizeEyeStyle(preset.eyeStyle),
    normalizeMouthStyle(preset.mouthStyle),
  ].join('|');
}

export function BotAvatarStudio({
  api,
  deviceId,
  botId,
  botKey,
  roleName,
  isPrimary,
  avatarVersion,
  onChanged,
}: {
  api: DesktopPanelApi;
  deviceId: string;
  botId: string;
  botKey: string;
  roleName?: string;
  isPrimary?: boolean;
  /** 可选外部版本号，用于触发未编辑状态下的草稿同步。 */
  avatarVersion?: number;
  /** 持久化后回调（供外层 bump avatarVersion，刷新其它 avatar 实例）。 */
  onChanged?: () => void;
}) {
  const t = useText();
  const panelId = useId();
  const [draft, setDraft] = useState<GrokAvatarPreset>(() =>
    normalizeDraftPreset(
      resolveBotAvatarPreset(botKey, roleName, isPrimary),
      botKey,
      roleName,
      isPrimary,
    ),
  );
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState(false);
  const action = useAction();

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const prevBotKeyRef = useRef(botKey);

  // 切换 Bot 时重置草稿与展开状态。
  useEffect(() => {
    if (prevBotKeyRef.current === botKey) return;
    prevBotKeyRef.current = botKey;
    setDraft(
      normalizeDraftPreset(
        resolveBotAvatarPreset(botKey, roleName, isPrimary),
        botKey,
        roleName,
        isPrimary,
      ),
    );
    setDirty(false);
    setEditing(false);
  }, [botKey, roleName, isPrimary]);

  // 后台 syncBotAvatarConfigs / avatarVersion 更新后，若本地无未保存修改则保持草稿同步。
  const externalResolved = normalizeDraftPreset(
    resolveBotAvatarPreset(botKey, roleName, isPrimary),
    botKey,
    roleName,
    isPrimary,
  );
  const externalSignature = avatarPresetSignature(externalResolved);

  useEffect(() => {
    if (dirty) return;
    const next = normalizeDraftPreset(
      resolveBotAvatarPreset(botKey, roleName, isPrimary),
      botKey,
      roleName,
      isPrimary,
    );
    const nextSig = avatarPresetSignature(next);
    setDraft((prev) => (avatarPresetSignature(prev) === nextSig ? prev : next));
  }, [dirty, externalSignature, avatarVersion, botKey, roleName, isPrimary]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const syncFromExternal = () => {
      if (dirtyRef.current) return;
      const next = normalizeDraftPreset(
        resolveBotAvatarPreset(botKey, roleName, isPrimary),
        botKey,
        roleName,
        isPrimary,
      );
      const nextSig = avatarPresetSignature(next);
      setDraft((prev) => (avatarPresetSignature(prev) === nextSig ? prev : next));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== AVATAR_CONFIG_STORE_KEY) return;
      syncFromExternal();
    };
    const onAvatarUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ botKey?: string }>).detail;
      if (detail?.botKey && detail.botKey !== botKey) return;
      syncFromExternal();
    };
    const onDirectoryChanged = () => {
      syncFromExternal();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(AVATAR_UPDATED_EVENT, onAvatarUpdated);
    window.addEventListener(BOT_DIRECTORY_CHANGED_EVENT, onDirectoryChanged);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(AVATAR_UPDATED_EVENT, onAvatarUpdated);
      window.removeEventListener(BOT_DIRECTORY_CHANGED_EVENT, onDirectoryChanged);
    };
  }, [botKey, roleName, isPrimary]);

  function persist(value: GrokAvatarPreset | null) {
    const persisted = value ? toPersistedAvatar(value, botKey, roleName, isPrimary) : null;
    void action.run(async () => {
      await saveCentralBotAvatar(api, { deviceId, botId }, persisted);
      const nextDraft = normalizeDraftPreset(
        persisted ?? getDefaultBotAvatarPreset(botKey, roleName, isPrimary),
        botKey,
        roleName,
        isPrimary,
      );
      setDraft(nextDraft);
      setDirty(false);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(AVATAR_UPDATED_EVENT, {
            detail: { botKey, value: persisted },
          }),
        );
      }
      onChanged?.();
    });
  }

  const activeShape = GROK_SHAPE_ORDER.find((item) => item.shape === draft.shape);
  const shapeLabel = activeShape ? t(activeShape.labelZh, activeShape.labelEn) : draft.shape;
  const activeEyeStyle = normalizeEyeStyle(draft.eyeStyle);
  const activeEye = GROK_EYE_STYLE_LIST.find((item) => item.id === activeEyeStyle);
  const eyeLabel = activeEye ? t(activeEye.labelZh, activeEye.labelEn) : activeEyeStyle;
  const activeMouthStyle = normalizeMouthStyle(draft.mouthStyle);
  const activeMouth = GROK_MOUTH_STYLE_LIST.find((item) => item.id === activeMouthStyle);
  const mouthLabel = activeMouth ? t(activeMouth.labelZh, activeMouth.labelEn) : activeMouthStyle;
  const activeColor = GROK_COLOR_PALETTE.find(
    (item) => item.hex.toLowerCase() === draft.color.toLowerCase(),
  );
  const colorLabel = activeColor ? t(activeColor.labelZh, activeColor.labelEn) : draft.color;
  const summaryText = `${shapeLabel} · ${eyeLabel} · ${mouthLabel}`;

  const handleEyeChange = (nextEyeStyle: BotAvatarEyeStyle) => {
    if (action.busy) return;
    const normalizedEye = normalizeEyeStyle(nextEyeStyle);
    setDirty(true);
    setDraft((prev) => ({ ...prev, eyeStyle: normalizedEye }));
  };

  const handleMouthChange = (nextMouthStyle: BotAvatarMouthStyle) => {
    if (action.busy) return;
    const normalizedMouth = normalizeMouthStyle(nextMouthStyle);
    setDirty(true);
    setDraft((prev) => ({ ...prev, mouthStyle: normalizedMouth }));
  };

  return (
    <div className="bot-avatar-studio">
      <button
        className="bot-avatar-studio-trigger"
        type="button"
        aria-expanded={editing}
        aria-controls={panelId}
        onClick={() => setEditing((value) => !value)}
      >
        <GrokBotAvatar preset={draft} size={40} isPrimary={isPrimary} starBadge={isPrimary} />
        <span className="bot-avatar-studio-trigger-text">
          <span className="bot-avatar-studio-trigger-head">
            <span>{editing ? t('收起头像编辑', 'Hide avatar editor') : t('编辑头像', 'Edit avatar')}</span>
            {dirty ? <small className="bot-avatar-studio-dirty">{t('未保存', 'Unsaved')}</small> : null}
          </span>
          <span className="bot-avatar-studio-summary" title={summaryText}>
            {summaryText}
          </span>
        </span>
        <ChevronDown
          size={15}
          aria-hidden="true"
          className={`bot-avatar-studio-chevron${editing ? ' is-open' : ''}`}
        />
      </button>

      {editing ? (
        <div id={panelId} className="bot-avatar-studio-body">
          <AvatarLivePreviewStage
            preset={draft}
            compact
            className="bot-avatar-studio-stage"
          />

          <div className="avatar-studio-section">
            <div className="avatar-studio-section-head">
              <span className="avatar-studio-section-title">{t('形状', 'Shape')}</span>
              <span className="avatar-studio-section-value">{shapeLabel}</span>
            </div>
            <div className="avatar-shape-grid" role="group" aria-label={t('形状', 'Shape')}>
              {GROK_SHAPE_ORDER.map((item) => {
                const selected = draft.shape === item.shape;
                const label = t(item.labelZh, item.labelEn);
                return (
                  <button
                    key={item.shape}
                    type="button"
                    className={`avatar-shape-cell${selected ? ' selected' : ''}`}
                    title={label}
                    aria-label={t(`形状：${label}`, `Shape: ${label}`)}
                    aria-pressed={selected}
                    disabled={action.busy}
                    onClick={() => {
                      setDirty(true);
                      setDraft((prev) => {
                        const matchedColor = GROK_COLOR_PALETTE.find(
                          (c) => c.hex.toLowerCase() === prev.color.toLowerCase(),
                        );
                        return {
                          ...prev,
                          id: `${item.shape}-${matchedColor ? matchedColor.id : prev.color.replace('#', '')}`,
                          shape: item.shape,
                          rotation: item.rotation,
                        };
                      });
                    }}
                  >
                    <GrokBotAvatar
                      preset={{ ...draft, shape: item.shape, rotation: item.rotation }}
                      size={34}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="avatar-studio-section">
            <div className="avatar-studio-section-head">
              <span className="avatar-studio-section-title">{t('眼睛', 'Eyes')}</span>
              <span className="avatar-studio-section-value">{eyeLabel}</span>
            </div>
            <div
              className={action.busy ? 'avatar-studio-picker-busy' : undefined}
              aria-disabled={action.busy || undefined}
            >
              <AvatarEyePicker
                value={activeEyeStyle}
                onChange={handleEyeChange}
                compact
                className="bot-avatar-studio-picker"
              />
            </div>
          </div>

          <div className="avatar-studio-section">
            <div className="avatar-studio-section-head">
              <span className="avatar-studio-section-title">{t('嘴巴', 'Mouth')}</span>
              <span className="avatar-studio-section-value">{mouthLabel}</span>
            </div>
            <div
              className={action.busy ? 'avatar-studio-picker-busy' : undefined}
              aria-disabled={action.busy || undefined}
            >
              <AvatarMouthPicker
                value={activeMouthStyle}
                onChange={handleMouthChange}
                compact
                className="bot-avatar-studio-picker"
              />
            </div>
          </div>

          <div className="avatar-studio-section">
            <div className="avatar-studio-section-head">
              <span className="avatar-studio-section-title">{t('颜色', 'Color')}</span>
              <span className="avatar-studio-section-value">{colorLabel}</span>
            </div>
            <div className="avatar-color-grid" role="group" aria-label={t('颜色', 'Color')}>
              {GROK_COLOR_PALETTE.map((c) => {
                const selected = draft.color.toLowerCase() === c.hex.toLowerCase();
                const label = t(c.labelZh, c.labelEn);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`avatar-color-swatch${selected ? ' selected' : ''}`}
                    title={label}
                    aria-label={t(`颜色：${label}`, `Color: ${label}`)}
                    aria-pressed={selected}
                    disabled={action.busy}
                    onClick={() => {
                      setDirty(true);
                      setDraft((prev) => ({
                        ...prev,
                        id: `${prev.shape}-${c.id}`,
                        color: c.hex,
                        labelZh: c.labelZh,
                        labelEn: c.labelEn,
                      }));
                    }}
                  >
                    <span style={{ backgroundColor: c.hex }} />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="avatar-studio-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={action.busy}
              onClick={() => persist(null)}
              title={t('放弃自定义并恢复该 Bot 的默认头像', 'Discard customizations and restore the default avatar')}
            >
              <RotateCcw size={14} aria-hidden="true" /> {t('恢复默认', 'Reset default')}
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!dirty || action.busy}
              onClick={() => persist(draft)}
              title={t('保存到中心并同步到其他客户端', 'Save to Center and sync to your other clients')}
            >
              {action.busy
                ? t('保存中…', 'Saving…')
                : dirty
                  ? t('保存形象', 'Save avatar')
                  : t('已保存', 'Saved')}
            </button>
          </div>
          <p className="avatar-studio-hint">
            {t('保存后会同步到其他客户端。', 'Changes sync to your other clients once saved.')}
          </p>
        </div>
      ) : null}
      <ErrorNotice error={action.error} onDismiss={() => action.setError('')} />
    </div>
  );
}
