import { useMemo } from 'react';
import { Segmented, type SegmentedOption } from '../components/ui';
import { useText } from '../ui';
import {
  choiceToOverride,
  formatBotAutoLearningDescription,
  type BotAutoLearningChoice,
} from './learningPolicyHelpers';
import type { LearningPolicy } from './useLearningPolicy';
import './learning-policy.css';

export interface BotAutoLearningControlProps {
  policy: LearningPolicy;
  variant: 'center' | 'skills';
  disabled?: boolean;
}

export function BotAutoLearningControl({
  policy,
  variant,
  disabled = false,
}: BotAutoLearningControlProps) {
  const t = useText();
  const { status, resolved, conflict, busy } = policy;

  const options = useMemo<readonly SegmentedOption<BotAutoLearningChoice>[]>(() => {
    if (!resolved?.supported) {
      return [
        { value: 'on', label: t('开启', 'On') },
        { value: 'off', label: t('关闭', 'Off') },
      ];
    }
    return [
      {
        value: 'inherit',
        label: resolved.globalEnabled ? t('跟随全局（开）', 'Follow global (On)') : t('跟随全局（关）', 'Follow global (Off)'),
      },
      { value: 'on', label: t('开启', 'On') },
      { value: 'off', label: t('关闭', 'Off') },
    ];
  }, [resolved?.globalEnabled, resolved?.supported, t]);

  if (!status || !resolved) return null;

  const locked = disabled || busy !== null || conflict;
  const inheriting = resolved.supported && resolved.overrideEnabled === null;

  return (
    <div className={`learning-auto is-${variant}`}>
      <div className="learning-auto-head">
        {variant === 'center'
          ? <h3 className="ca-section-title">{t('自动学习', 'Automatic learning')}</h3>
          : <span className="learning-auto-title">{t('自动学习', 'Automatic learning')}</span>}
        <span className="learning-auto-badges">
          <span className={`learning-pill ${resolved.effectiveEnabled ? 'is-live' : 'is-muted'}`}>
            {resolved.effectiveEnabled ? t('已开启', 'On') : t('已关闭', 'Off')}
          </span>
          {resolved.supported && (
            <span className={`learning-pill ${inheriting ? 'is-muted' : 'is-accent'}`}>
              {inheriting ? t('跟随全局', 'Follows global') : t('独立覆盖', 'Bot override')}
            </span>
          )}
        </span>
      </div>
      <div className={`learning-auto-seg${inheriting ? ' is-inherited' : ''}`}>
        <Segmented<BotAutoLearningChoice>
          aria-label={t('自动学习策略', 'Automatic learning policy')}
          options={options}
          value={resolved.choice}
          disabled={locked}
          onChange={next => void policy.setAutoLearning(choiceToOverride(next))}
        />
      </div>
      <p className="learning-auto-desc">
        {formatBotAutoLearningDescription(resolved, status.settings, t)}
      </p>
      {conflict && (
        <p className="learning-policy-error" role="status">
          {t('高级参数存在配置冲突，请先在下方采用最新设置后再切换。', 'Resolve the conflict in advanced settings below before changing the switch.')}
        </p>
      )}
    </div>
  );
}
