import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type * as React from 'react';

/** Core host-executed slash commands (drop-in compatible with `web/src/hub/shared.tsx`). */
export const SLASH_COMMANDS = [
  { name: '/clear', zh: '清空当前对话并重置模型上下文', en: 'Clear history and reset model context' },
  { name: '/compact', zh: '压缩较早的上下文', en: 'Compact earlier context' },
] as const;

export type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name'];

/** UI-only composer shortcuts enabled automatically when callbacks are supplied. */
export const UI_SLASH_COMMANDS = [
  { name: '/model', zh: '切换当前模型与思考强度', en: 'Switch model & thinking level' },
  { name: '/context', zh: '查看当前上下文用量', en: 'Inspect context usage' },
] as const;

export type UiSlashCommandName = (typeof UI_SLASH_COMMANDS)[number]['name'];

export type UnifiedSlashKind = 'command' | 'ui' | 'skill';

export interface SlashSkillItem {
  name: string;
  description?: string;
}

export interface UnifiedSlashItem {
  id: string;
  kind: UnifiedSlashKind;
  name: string;
  zh: string;
  en: string;
  skill?: SlashSkillItem;
}

export interface BuildUnifiedSlashCatalogOptions {
  includeModel?: boolean;
  includeContext?: boolean;
  skills?: readonly SlashSkillItem[];
}

function normalizeSkillSlashName(rawName: string): string {
  const trimmed = rawName.trim().replace(/\s+/g, '-');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * Builds the unified slash catalog from core host commands, enabled UI-only
 * shortcuts (`/model`, `/context`), and optional installed skills.
 */
export function buildUnifiedSlashCatalog({
  includeModel = false,
  includeContext = false,
  skills,
}: BuildUnifiedSlashCatalogOptions = {}): UnifiedSlashItem[] {
  const catalog: UnifiedSlashItem[] = SLASH_COMMANDS.map((cmd) => ({
    id: `cmd:${cmd.name}`,
    kind: 'command',
    name: cmd.name,
    zh: cmd.zh,
    en: cmd.en,
  }));

  if (includeModel) {
    const modelCmd = UI_SLASH_COMMANDS[0];
    catalog.push({
      id: `ui:${modelCmd.name}`,
      kind: 'ui',
      name: modelCmd.name,
      zh: modelCmd.zh,
      en: modelCmd.en,
    });
  }

  if (includeContext) {
    const contextCmd = UI_SLASH_COMMANDS[1];
    catalog.push({
      id: `ui:${contextCmd.name}`,
      kind: 'ui',
      name: contextCmd.name,
      zh: contextCmd.zh,
      en: contextCmd.en,
    });
  }

  if (Array.isArray(skills) && skills.length > 0) {
    const seen = new Set(catalog.map((item) => item.name.toLowerCase()));
    for (const skill of skills) {
      if (!skill || typeof skill.name !== 'string') continue;
      const slashName = normalizeSkillSlashName(skill.name);
      if (!slashName || slashName === '/') continue;
      const key = slashName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const desc = typeof skill.description === 'string' ? skill.description.trim() : '';
      catalog.push({
        id: `skill:${key}`,
        kind: 'skill',
        name: slashName,
        zh: desc || `使用技能 ${skill.name.trim()}`,
        en: desc || `Use skill ${skill.name.trim()}`,
        skill,
      });
    }
  }

  return catalog;
}

/** Backwards-compatible core command matcher for existing callers. */
export function slashMatches(text: string) {
  return text.startsWith('/') && !/\s/.test(text)
    ? SLASH_COMMANDS.filter((command) => command.name.startsWith(text))
    : [];
}

/** Backwards-compatible core command parser (`/clear` | `/compact`). */
export function parseSlashCommand(text: string): SlashCommandName | undefined {
  const trimmed = text.trim();
  return SLASH_COMMANDS.find((command) => command.name === trimmed)?.name;
}

/** Parses UI-only slash shortcuts (`/model` | `/context`). */
export function parseUiSlashCommand(text: string): UiSlashCommandName | undefined {
  const trimmed = text.trim().toLowerCase();
  return UI_SLASH_COMMANDS.find((command) => command.name === trimmed)?.name;
}

/**
 * Matches a leading slash token (no whitespace) against the unified catalog.
 * Prefix matches rank ahead of substring matches; original catalog order breaks ties.
 */
export function matchUnifiedSlashItems(
  text: string,
  catalog: readonly UnifiedSlashItem[],
): UnifiedSlashItem[] {
  if (!text.startsWith('/') || /\s/.test(text)) {
    return [];
  }
  const query = text.toLowerCase();
  if (query === '/') {
    return [...catalog];
  }
  const bareQuery = query.slice(1);
  const prefixMatches: UnifiedSlashItem[] = [];
  const substringMatches: UnifiedSlashItem[] = [];

  for (const item of catalog) {
    const lowerName = item.name.toLowerCase();
    if (lowerName.startsWith(query)) {
      prefixMatches.push(item);
      continue;
    }
    if (
      bareQuery.length > 0 &&
      (lowerName.slice(1).includes(bareQuery) ||
        item.en.toLowerCase().includes(bareQuery) ||
        item.zh.toLowerCase().includes(bareQuery))
    ) {
      substringMatches.push(item);
    }
  }

  return [...prefixMatches, ...substringMatches];
}

export interface UseUnifiedSlashAutocompleteOptions {
  text: string;
  disabled: boolean;
  /** Primary chat's bare-draft rule for typed Enter; Tab and explicit menu choices stay available. */
  allowTypedCommands?: boolean;
  onText: (text: string) => void;
  onRun: (command: SlashCommandName) => void;
  onOpenModel?: () => void;
  onOpenContext?: () => void;
  skills?: readonly SlashSkillItem[];
  onSelectSkill?: (skill: SlashSkillItem) => void;
}

/**
 * Unified desktop + mobile slash command & skill autocomplete hook.
 * Preserves existing `useSlashAutocomplete` keyboard semantics:
 * - ArrowUp / ArrowDown cycle suggestions
 * - Escape dismisses until `text` changes again
 * - Tab completes the highlighted item into the draft
 * - Enter runs exact host commands (or completes partial ones for safety),
 *   runs UI shortcuts (`/model`, `/context`) immediately, and selects/inserts skills
 * - Shift+Enter and IME composition never trigger
 */
export function useUnifiedSlashAutocomplete({
  text,
  disabled,
  allowTypedCommands,
  onText,
  onRun,
  onOpenModel,
  onOpenContext,
  skills,
  onSelectSkill,
}: UseUnifiedSlashAutocompleteOptions) {
  const listboxId = useId();
  const [active, setActive] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const catalog = useMemo(
    () =>
      buildUnifiedSlashCatalog({
        includeModel: Boolean(onOpenModel),
        includeContext: Boolean(onOpenContext),
        skills,
      }),
    [Boolean(onOpenModel), Boolean(onOpenContext), skills],
  );

  const matches = useMemo(() => matchUnifiedSlashItems(text, catalog), [text, catalog]);
  const open = !disabled && matches.length > 0 && dismissed !== text;
  const activeIndex = Math.min(active ?? 0, Math.max(0, matches.length - 1));

  useEffect(() => {
    setActive(null);
    setDismissed(null);
  }, [text]);

  const dismiss = useCallback(() => {
    setDismissed(text);
  }, [text]);

  const completeItem = useCallback(
    (item: UnifiedSlashItem) => {
      if (item.kind === 'skill') {
        onText(`${item.name} `);
      } else {
        onText(item.name);
      }
    },
    [onText],
  );

  const executeItem = useCallback(
    (item: UnifiedSlashItem) => {
      if (item.kind === 'command') {
        onRun(item.name as SlashCommandName);
        return;
      }
      if (item.kind === 'ui') {
        onText('');
        if (item.name === '/model') {
          onOpenModel?.();
        } else if (item.name === '/context') {
          onOpenContext?.();
        }
        return;
      }
      if (item.skill && onSelectSkill) {
        onSelectSkill(item.skill);
      } else {
        onText(`${item.name} `);
      }
    },
    [onOpenContext, onOpenModel, onRun, onSelectSkill, onText],
  );

  const choose = useCallback(
    (index: number) => {
      const item = matches[index];
      if (!item) return;
      if (item.kind === 'ui') {
        executeItem(item);
        return;
      }
      if (item.kind === 'skill' && item.skill && onSelectSkill) {
        onSelectSkill(item.skill);
        return;
      }
      completeItem(item);
    },
    [completeItem, executeItem, matches, onSelectSkill],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): boolean => {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(
        (previous) => ((previous ?? 0) + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length,
      );
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(text);
      return true;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      const item = matches[activeIndex];
      if (item) completeItem(item);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      const lower = text.toLowerCase();
      const exact = matches.find((item) => item.name.toLowerCase() === lower);
      const highlighted = matches[activeIndex];
      if (allowTypedCommands !== undefined && (exact ?? highlighted)?.kind !== 'skill' &&
          (!allowTypedCommands || (exact?.kind === 'command' && !parseSlashCommand(text)))) {
        if (active === null) return false; // Ordinary Enter: let the editor submit text (or insert a newline).
        event.preventDefault();
        choose(activeIndex);
        setActive(null);
        return true;
      }
      event.preventDefault();
      if (exact) {
        executeItem(exact);
        return true;
      }
      if (!highlighted) return true;
      if (highlighted.kind === 'ui' || highlighted.kind === 'skill') {
        executeItem(highlighted);
      } else {
        // Core host commands (/clear, /compact) require exact text before running to prevent accidents.
        completeItem(highlighted);
      }
      return true;
    }
    return false;
  };

  const textareaProps = {
    'aria-autocomplete': 'list' as const,
    'aria-controls': open ? listboxId : undefined,
    'aria-expanded': open,
    'aria-activedescendant': open ? `${listboxId}-${activeIndex}` : undefined,
  };

  const optionProps = (index: number) => ({
    id: `${listboxId}-${index}`,
    role: 'option' as const,
    'aria-selected': index === activeIndex,
    onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
    onClick: () => choose(index),
    onMouseEnter: () => setActive(index),
  });

  return {
    open,
    matches,
    activeIndex,
    listboxId,
    textareaProps,
    optionProps,
    onKeyDown,
    dismiss,
    choose,
    execute: executeItem,
  };
}
