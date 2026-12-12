import { useId } from 'react';
import { LabelStack } from '../layout';
import { useText } from '../ui';
import { learningLimits, invalidLearningField, type LearningValues } from './learningDraft.ts';
import type { LearningPolicy } from './useLearningPolicy';
import './learning-policy.css';

interface LearningPolicyFieldsProps {
  policy: LearningPolicy;
  variant: 'center' | 'skills';
  disabled: boolean;
}

export function LearningPolicyFields({ policy, variant, disabled }: LearningPolicyFieldsProps) {
  const t = useText();
  const prefix = useId();
  const { values, dirty, conflict, busy } = policy;
  if (!values) return null;

  const skills = variant === 'skills';
  const locked = disabled || busy !== null;
  const invalid = invalidLearningField(values);
  const canSave = !locked && policy.canSave;
  const saveLabel = skills ? t('保存学习策略', 'Save policy') : t('保存学习周期', 'Save schedule');
  const savingLabel = t('保存中…', 'Saving…');

  const field = (key: Exclude<keyof LearningValues, 'consolidate'>, label: string) => {
    const id = `${prefix}-${key}`;
    const limits = key === 'reviewModelRef' || key === 'curatorModelRef' ? undefined : learningLimits[key];
    const error = invalid === key;
    return (
      <div className="learning-policy-field">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          className={skills ? 'bs-input' : 'ca-input'}
          type={limits ? 'number' : 'text'}
          inputMode={limits ? (limits.step === 1 ? 'numeric' : 'decimal') : undefined}
          {...limits}
          maxLength={limits ? undefined : 512}
          required={!!limits}
          placeholder={limits ? undefined : t('跟随 Bot 默认模型', 'Use Bot default')}
          disabled={locked}
          value={values[key]}
          onChange={e => policy.change({ [key]: e.target.value })}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
        />
        {error && (
          <span id={`${id}-error`} className="learning-policy-error" role="status">
            {!limits
              ? t('请输入「供应商/模型」或留空', 'Enter provider/model or leave blank.')
              : limits.step === 1
                ? t(`请输入 ${limits.min} 至 ${limits.max} 的整数`, `Enter a whole number from ${limits.min} to ${limits.max}.`)
                : t(`请输入 ${limits.min} 至 ${limits.max} 的数值`, `Enter a number from ${limits.min} to ${limits.max}.`)}
          </span>
        )}
      </div>
    );
  };

  return (
    <form className="learning-policy" noValidate onKeyDown={e => {
      if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
    }} onSubmit={e => {
      e.preventDefault();
      if (canSave) void policy.save();
    }}>
      <div className="learning-policy-grid">
        {field('memoryEvery', t('记忆复盘间隔（轮）', 'Memory review interval (turns)'))}
        {field('skillEvery', t('技能提炼间隔（工具步）', 'Skill extraction interval (tool steps)'))}
        {field('intervalHours', t('整理间隔（小时）', 'Curation interval (hours)'))}
        {field('minIdleHours', t('最小空闲时间（小时）', 'Minimum idle time (hours)'))}
        {field('staleAfterDays', t('陈旧判定（天）', 'Stale after (days)'))}
        {field('archiveAfterDays', t('自动归档（天）', 'Archive after (days)'))}
        {skills && field('reviewModelRef', t('复盘模型（可选）', 'Review model (optional)'))}
        {skills && field('curatorModelRef', t('整理模型（可选）', 'Curator model (optional)'))}
      </div>
      <label className="learning-policy-toggle" htmlFor={`${prefix}-consolidate`}>
        <input
          id={`${prefix}-consolidate`}
          type="checkbox"
          disabled={locked}
          checked={values.consolidate}
          onChange={e => policy.change({ consolidate: e.target.checked })}
        />
        {t('整理时自动合并相似技能与记忆', 'Merge similar skills and memories during curation')}
      </label>
      {conflict && (
        <div role="alert">
          {t('设置已在别处更新，草稿已保留，暂时无法保存。采用最新设置会丢弃草稿。',
            'Settings changed elsewhere. Your draft is preserved but cannot be saved. Using the latest settings will discard your draft.')}
        </div>
      )}
      <div className="learning-policy-actions">
        <button
          type="button"
          className={skills ? 'bs-btn is-ghost' : 'ca-btn'}
          disabled={locked || !dirty}
          onClick={policy.discard}
        >
          {conflict ? t('采用最新设置', 'Use latest settings') : t('还原更改', 'Discard')}
        </button>
        <button
          type="submit"
          className={skills ? 'bs-btn is-primary' : 'ca-btn ca-btn-primary'}
          disabled={!canSave}
          aria-busy={busy === 'save' || undefined}
        >
          <LabelStack active={busy === 'save' ? savingLabel : saveLabel} labels={[saveLabel, savingLabel]} />
        </button>
      </div>
    </form>
  );
}
