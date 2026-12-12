import { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { BOT_PRESET_CATEGORIES } from '../../../center-contract/bot-presets.js';
import type { BotPresetCategory, BotPresetItem } from '../botPresets';
import { useText } from '../ui';
import { botPresetCategoryLabel, presetSkillLabel } from './presetLabels';
import './bot-presets.css';

export function BotPresetPicker({ presets, selected, disabled, onSelect }: {
  presets: readonly BotPresetItem[];
  selected: BotPresetItem | null;
  disabled: boolean;
  onSelect(preset: BotPresetItem | null): void;
}) {
  const t = useText();
  const [category, setCategory] = useState<BotPresetCategory | 'all'>('all');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const items = category === 'all' ? presets : presets.filter(preset => preset.category === category);
  const skills = selected?.skills.filter(skill => skill.enabled && skill.installationId).map(presetSkillLabel);

  return (
    <div className="bot-preset-picker">
      <details className="bot-create-options">
        <summary>
          {t('选择模板', 'Choose preset')}
          <span>{selected?.role ?? t('可选', 'Optional')}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className="bot-preset-cat-bar" role="group" aria-label={t('模板分类', 'Preset categories')}>
          {(['all', ...BOT_PRESET_CATEGORIES] as const).map(cat => (
            <button
              key={cat}
              type="button"
              className={`bot-preset-cat-chip${category === cat ? ' is-active' : ''}`}
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
            >
              {botPresetCategoryLabel(cat, t)}
            </button>
          ))}
        </div>
        <div className="bot-preset-list">
          {items.length === 0 && <p className="bot-preset-desc">{t('该分类下暂无模板', 'No presets in this category')}</p>}
          {items.map(preset => {
            const active = selected?.id === preset.id;
            const preview = previewId === preset.id;
            return (
              <div key={preset.id} className={`bot-preset-item${active ? ' is-selected' : ''}`}>
                <div className="bot-preset-item-row">
                  <button
                    type="button"
                    className="bot-preset-select-btn"
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => onSelect(preset)}
                  >
                    <span className="bot-preset-title-line">
                      <span className="bot-preset-role">{preset.role}</span>
                      {active && <Check className="bot-preset-check" size={14} aria-hidden="true" />}
                    </span>
                    <span className="bot-preset-desc">{preset.description}</span>
                    {preset.skills.length > 0 && (
                      <span className="bot-preset-skills">
                        {preset.skills.map(skill => {
                          const ready = skill.enabled && skill.installationId;
                          return (
                            <span key={skill.packageId} className={`bot-preset-skill-tag${ready ? '' : ' is-disabled'}`}>
                              {presetSkillLabel(skill)}
                              {!ready && t(' · 未启用', ' · Off')}
                            </span>
                          );
                        })}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="bot-preset-preview-btn"
                    aria-expanded={preview}
                    aria-label={t(`预览 ${preset.role} 人设`, `Preview ${preset.role} persona`)}
                    onClick={() => setPreviewId(preview ? null : preset.id)}
                  >
                    {preview ? t('收起', 'Hide') : t('人设', 'Persona')}
                    <ChevronDown size={14} className={`bot-preset-chevron${preview ? ' is-open' : ''}`} aria-hidden="true" />
                  </button>
                </div>
                {preview && <pre className="bot-preset-soul-preview">{preset.soul.trim()}</pre>}
              </div>
            );
          })}
        </div>
      </details>
      {selected && (
        <div className="bot-preset-selection">
          <span>
            {t(`将应用「${selected.role}」人设`, `Applies the ${selected.role} persona`)}
            {skills?.length ? t(`并启用：${skills.join('、')}`, ` and enables: ${skills.join(', ')}`) : null}
          </span>
          <button type="button" disabled={disabled} onClick={() => onSelect(null)}>
            {t('移除模板', 'Remove preset')}
          </button>
        </div>
      )}
    </div>
  );
}
