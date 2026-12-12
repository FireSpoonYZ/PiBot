// 模型选择器：默认展示「全部」，将已收藏模型置顶；支持搜索、星标收藏与首行「跟随全局默认」。
import { useMemo, useState } from 'react';
import { ExternalLink, Star } from 'lucide-react';
import type { CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { ModelCatalogEntry } from '../../../host-core/index.js';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import { ActionBar } from '../components/ui';
import { ErrorNotice, errorText, useText } from '../ui';
import { Badge, Chips, Row, SearchField } from './primitives';
import './model-picker.css';

type PickerScope = 'all' | 'starred';

type ModelWithOptionalProvider = ModelCatalogEntry & {
  providerName?: string;
  available?: boolean;
};

export interface ModelPickerProps {
  catalog: CenterModelPicker;
  api: DesktopPanelApi;
  identity: DesktopIdentity;
  value?: string | null;
  onChange(modelRef: string): void;
  onStarsChange(starredModels: string[]): void;
  disabled?: boolean;
  allowInherit?: boolean;
  globalDefaultModelRef?: string | null;
  onSelectInherit?: () => void;
  onOpenCenterAdmin?: () => void;
}

const providerOf = (model: ModelWithOptionalProvider): string => {
  if (model.providerName && model.providerName.trim()) return model.providerName.trim();
  const slash = model.modelRef.indexOf('/');
  return slash > 0 ? model.modelRef.slice(0, slash) : 'default';
};

const tokensText = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));

export function ModelPicker({
  catalog,
  api,
  identity,
  value,
  onChange,
  onStarsChange,
  disabled,
  allowInherit = false,
  globalDefaultModelRef,
  onSelectInherit,
  onOpenCenterAdmin,
}: ModelPickerProps) {
  const t = useText();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<PickerScope>('all');
  const [pendingStar, setPendingStar] = useState<string | null>(null);
  const [starError, setStarError] = useState('');

  const starredSet = useMemo(() => new Set(catalog.starredModels), [catalog.starredModels]);
  const allModels = catalog.models as ModelWithOptionalProvider[];

  const globalDefaultName = useMemo(() => {
    if (!globalDefaultModelRef) return undefined;
    const found = allModels.find(m => m.modelRef === globalDefaultModelRef);
    return found?.name ?? globalDefaultModelRef.split('/').pop() ?? globalDefaultModelRef;
  }, [allModels, globalDefaultModelRef]);

  const { starredMatched, groupedRest, totalMatched } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = allModels.filter(model => {
      if (scope === 'starred' && !starredSet.has(model.modelRef)) return false;
      if (!q) return true;
      const provider = providerOf(model).toLowerCase();
      return (
        model.name.toLowerCase().includes(q)
        || model.modelRef.toLowerCase().includes(q)
        || provider.includes(q)
      );
    });

    const starred: ModelWithOptionalProvider[] = [];
    const restByProvider = new Map<string, ModelWithOptionalProvider[]>();
    for (const model of matched) {
      if (starredSet.has(model.modelRef)) {
        starred.push(model);
      } else {
        const group = providerOf(model);
        const list = restByProvider.get(group);
        if (list) list.push(model);
        else restByProvider.set(group, [model]);
      }
    }

    return {
      starredMatched: starred,
      groupedRest: Array.from(restByProvider.entries()),
      totalMatched: matched.length,
    };
  }, [allModels, query, scope, starredSet]);

  const toggleStar = async (modelRef: string, starred: boolean) => {
    setPendingStar(modelRef);
    setStarError('');
    try {
      const result = await api.broker(identity, 'center_model_star_set', { modelRef, starred: !starred });
      onStarsChange(result.starredModels);
    } catch (failure) {
      setStarError(errorText(failure));
    } finally {
      setPendingStar(null);
    }
  };

  const renderModelRow = (model: ModelWithOptionalProvider) => {
    const starred = starredSet.has(model.modelRef);
    const unavailable = model.available === false;
    return (
      <Row
        key={model.modelRef}
        radio
        selected={value === model.modelRef}
        disabled={disabled}
        title={model.name}
        subtitle={(
          <span className="model-picker-meta">
            {unavailable ? <Badge tone="warning">{t('不可用', 'Unavailable')}</Badge> : null}
            {starred && providerOf(model) !== model.modelRef.split('/')[0] ? <span>{providerOf(model)}</span> : null}
            <span>{model.modelRef}</span>
            {model.reasoning ? <span>{t('推理', 'Reasoning')}</span> : null}
            {model.contextWindow > 0 ? <span>{tokensText(model.contextWindow)}</span> : null}
          </span>
        )}
        onClick={() => onChange(model.modelRef)}
        trailing={(
          <button
            type="button"
            className={`model-picker-star ui-icon-btn is-ghost${starred ? ' is-starred' : ''}`}
            aria-label={starred ? t(`取消收藏 ${model.name}`, `Unstar ${model.name}`) : t(`收藏 ${model.name}`, `Star ${model.name}`)}
            aria-pressed={starred}
            aria-busy={pendingStar === model.modelRef || undefined}
            disabled={pendingStar === model.modelRef}
            onClick={event => {
              event.stopPropagation();
              void toggleStar(model.modelRef, starred);
            }}
          >
            <Star aria-hidden="true" fill={starred ? 'currentColor' : 'none'} />
          </button>
        )}
      />
    );
  };

  const hasAnyCatalogModels = allModels.length > 0;

  return (
    <div className="model-picker">
      {hasAnyCatalogModels ? (
        <div className="model-picker-controls">
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder={t('搜索模型或服务商', 'Search model or provider')}
          />
          <Chips<PickerScope>
            label={t('模型筛选', 'Model filter')}
            value={scope}
            onChange={setScope}
            options={[
              { value: 'all', label: t('全部', 'All') },
              {
                value: 'starred',
                label: catalog.starredModels.length > 0
                  ? t(`收藏 (${catalog.starredModels.length})`, `Starred (${catalog.starredModels.length})`)
                  : t('收藏', 'Starred'),
              },
            ]}
          />
        </div>
      ) : null}

      <ErrorNotice error={starError} onDismiss={() => setStarError('')} compact />

      <div className="model-picker-list" role="radiogroup" aria-label={t('可选模型', 'Available models')}>
        {allowInherit && onSelectInherit ? (
          <div className="bs-card">
            <Row
              radio
              selected={value === undefined}
              disabled={disabled}
              title={t('跟随全局默认', 'Follow global default')}
              subtitle={
                globalDefaultName
                  ? globalDefaultName
                  : t('当前全局未设置默认模型', 'No global default model configured')
              }
              onClick={onSelectInherit}
            />
          </div>
        ) : null}

        {!hasAnyCatalogModels ? (
          <div className="model-picker-empty">
            <p className="model-picker-empty-text">
              {t('尚未配置可用模型或服务商', 'No models or providers configured yet')}
            </p>
            {onOpenCenterAdmin ? (
              <ActionBar align="start">
                <button type="button" className="bs-btn is-primary is-small" onClick={onOpenCenterAdmin}>
                  {t('配置模型与服务商', 'Configure models & providers')}
                  <ExternalLink aria-hidden="true" />
                </button>
              </ActionBar>
            ) : null}
          </div>
        ) : totalMatched === 0 ? (
          <div className="model-picker-empty">
            <p className="model-picker-empty-text">
              {scope === 'starred' && catalog.starredModels.length === 0
                ? t('暂无收藏。可在「全部」中点亮星标。', 'No starred models yet. Select a star in All to add one.')
                : t('没有匹配的模型', 'No matching models')}
            </p>
          </div>
        ) : (
          <>
            {starredMatched.length > 0 ? (
              <div className="model-picker-group">
                {scope === 'all' ? <div className="model-picker-group-head">{t('已收藏', 'Starred')}</div> : null}
                <div className="bs-card">{starredMatched.map(renderModelRow)}</div>
              </div>
            ) : null}

            {groupedRest.map(([provider, items]) => (
              <div key={provider} className="model-picker-group">
                <div className="model-picker-group-head">{provider}</div>
                <div className="bs-card">{items.map(renderModelRow)}</div>
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
