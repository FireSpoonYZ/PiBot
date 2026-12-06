import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS,
  normalizeToolPresentation,
  projectToolPresentation,
} from '../../host-core/tool-presentation.js';
import { requestDetails, settledDetails } from '../../plugins/ask-user-question/presentation.js';
import { normalizeQuestionParams } from '../../plugins/ask-user-question/tool/normalize-params.js';
import { MAX_DESCRIPTION_LENGTH, OptionSchema } from '../../plugins/ask-user-question/tool/schema.js';
import { validateQuestionnaire } from '../../plugins/ask-user-question/tool/validate-questionnaire.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function readRepoFile(relPath) {
  return readFileSync(resolve(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

function makeQuestionnairePresentation(options, overrides = {}) {
  return {
    kind: 'questionnaire',
    version: 1,
    installationId: 'e-launcher.ask-user-question',
    conversationId: 12,
    requestId: '42',
    status: 'pending',
    questions: [
      {
        question: 'Which approach should we take?',
        header: 'Approach',
        options,
      },
    ],
    ...overrides,
  };
}

test('normalizeToolPresentation & projectToolPresentation: accept optional/empty option.description and reject invalid values', () => {
  // 1) Omitted description is accepted and remains omitted on output
  const omittedInput = makeQuestionnairePresentation([
    { label: 'Option A' },
    { label: 'Option B' },
  ]);
  const normalizedOmitted = normalizeToolPresentation(omittedInput);
  assert.equal(normalizedOmitted.questions[0].options[0].label, 'Option A');
  assert.equal(Object.hasOwn(normalizedOmitted.questions[0].options[0], 'description'), false);
  assert.equal(Object.hasOwn(normalizedOmitted.questions[0].options[1], 'description'), false);

  const projectedOmitted = projectToolPresentation({ presentation: omittedInput });
  assert.deepEqual(projectedOmitted, normalizedOmitted);

  // 2) Empty string "" description is accepted cleanly
  const emptyInput = makeQuestionnairePresentation([
    { label: 'Option A', description: '' },
    { label: 'Option B', description: '' },
  ]);
  const normalizedEmpty = normalizeToolPresentation(emptyInput);
  assert.equal(normalizedEmpty.questions[0].options[0].description, '');
  assert.equal(normalizedEmpty.questions[0].options[1].description, '');
  assert.deepEqual(projectToolPresentation({ presentation: emptyInput }), normalizedEmpty);

  // 3) Mixed options: non-empty description preserved verbatim alongside omitted description
  const exactMaxDesc = 'd'.repeat(QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS);
  const mixedInput = makeQuestionnairePresentation([
    { label: 'Fast (Recommended)', description: 'Runs immediately without rebuilding' },
    { label: 'Clean rebuild' },
    { label: 'Max boundary', description: exactMaxDesc },
  ]);
  const normalizedMixed = normalizeToolPresentation(mixedInput);
  assert.equal(normalizedMixed.questions[0].options[0].description, 'Runs immediately without rebuilding');
  assert.equal(Object.hasOwn(normalizedMixed.questions[0].options[1], 'description'), false);
  assert.equal(normalizedMixed.questions[0].options[2].description, exactMaxDesc);

  // 4) Invalid description types & over-length (>600 chars) & malformed UTF-16 are rejected
  const invalidDescriptions = [
    ['null', null],
    ['number', 42],
    ['boolean', true],
    ['object', { text: 'nope' }],
    ['array', ['nope']],
    ['over 600 chars', 'x'.repeat(QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS + 1)],
    ['unpaired surrogate', 'bad\uD800surrogate'],
  ];

  for (const [label, badDescription] of invalidDescriptions) {
    const invalidPayload = makeQuestionnairePresentation([
      { label: 'Valid' },
      { label: 'Bad', description: badDescription },
    ]);
    assert.throws(
      () => normalizeToolPresentation(invalidPayload),
      (err) => err?.code === 'INVALID_ARGUMENT',
      `expected normalizeToolPresentation to reject ${label} description`,
    );
    assert.equal(
      projectToolPresentation({ presentation: invalidPayload }),
      null,
      `expected projectToolPresentation to drop ${label} description`,
    );
  }
});

test('ask-user-question schema & presentation: description is optional in OptionSchema and omitted when absent/empty', () => {
  // Schema requires ONLY 'label', never 'description'
  assert.deepEqual(OptionSchema.required, ['label']);
  assert.equal(OptionSchema.required.includes('description'), false);
  assert.equal(OptionSchema.additionalProperties, false);
  assert.equal(OptionSchema.properties.description.type, 'string');
  assert.equal(OptionSchema.properties.description.maxLength, MAX_DESCRIPTION_LENGTH);
  assert.equal(MAX_DESCRIPTION_LENGTH, QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS);

  // Param normalization & validation accept options without description
  const rawParams = {
    questions: [
      {
        question: 'Select deployment target?\r\n',
        header: 'Target',
        options: [
          { label: 'Staging' },
          { label: 'Canary', description: '' },
          { label: 'Production', description: 'Line 1\r\nLine 2' },
        ],
      },
    ],
  };
  const normalizedParams = normalizeQuestionParams(rawParams);
  assert.deepEqual(validateQuestionnaire(normalizedParams), { ok: true });
  assert.equal(Object.hasOwn(normalizedParams.questions[0].options[0], 'description'), false);
  assert.equal(normalizedParams.questions[0].options[2].description, 'Line 1\nLine 2');

  // presentation.js omits description when absent or empty "", keeps it when non-empty
  const details = requestDetails(
    'e-launcher.ask-user-question',
    12,
    '42',
    normalizedParams.questions,
  );
  assert.ok(details !== null);

  for (const optionList of [details.presentation.questions[0].options, details.questions[0].options]) {
    assert.equal(optionList.length, 3);
    assert.deepEqual(optionList[0], { label: 'Staging' });
    assert.equal(Object.hasOwn(optionList[0], 'description'), false);

    assert.deepEqual(optionList[1], { label: 'Canary' });
    assert.equal(Object.hasOwn(optionList[1], 'description'), false);

    assert.deepEqual(optionList[2], { label: 'Production', description: 'Line 1\nLine 2' });
  }

  // Round-trip through strict wire validator succeeds for both pending and settled details
  assert.deepEqual(normalizeToolPresentation(details.presentation), details.presentation);

  const settled = settledDetails(details, 'answered', {
    cancelled: false,
    answers: [
      {
        questionIndex: 0,
        question: normalizedParams.questions[0].question,
        kind: 'option',
        answer: 'Staging',
      },
    ],
  });
  assert.deepEqual(normalizeToolPresentation(settled.presentation), settled.presentation);
});

test('frontend QA contract: ToolPresentation.tsx and desktop pet controller accept optional description and expose dockable QA API', () => {
  const tpSrc = readRepoFile('web/src/ToolPresentation.tsx');

  // checkOption accepts optional description via isOptString (never requiring non-empty description)
  const checkOptionMatch = /function checkOption\s*\([\s\S]*?\n\}/.exec(tpSrc);
  assert.ok(checkOptionMatch, 'ToolPresentation.tsx must define checkOption');
  assert.match(checkOptionMatch[0], /if\s*\(\s*!isNonEmptyString\(option\.label\)\s*\)\s*return false;/);
  assert.match(checkOptionMatch[0], /if\s*\(\s*!isOptString\(option\.description\)\s*\)\s*return false;/);
  assert.doesNotMatch(checkOptionMatch[0], /isNonEmptyString\(option\.description\)/);

  // Composite questionnairePresentationKey: `${installationId}:${conversationId}:${requestId}`
  const keyFnMatch = /function questionnairePresentationKey\s*\([\s\S]*?\n\}/.exec(tpSrc);
  assert.ok(keyFnMatch, 'ToolPresentation.tsx must define questionnairePresentationKey');
  assert.match(
    keyFnMatch[0],
    /`\$\{presentation\.installationId\}:\$\{presentation\.conversationId\}:\$\{presentation\.requestId\}`/,
  );

  // Exports findActiveDockableQuestionnaire and QuestionnaireCard with docked/collapsible props
  assert.match(tpSrc, /export interface ActiveDockableQuestionnaire\b/);
  assert.match(tpSrc, /export function findActiveDockableQuestionnaire\s*\(/);
  assert.match(tpSrc, /export interface QuestionnaireCardProps\b[\s\S]*?docked\?:\s*boolean;[\s\S]*?collapsible\?:\s*boolean;/);
  assert.match(tpSrc, /export function QuestionnaireCard\s*\(/);
  assert.match(tpSrc, /export interface ToolPresentationCardProps\b[\s\S]*?docked\?:\s*boolean;[\s\S]*?collapsible\?:\s*boolean;/);

  // QuestionnaireCard guards rendering of optional description
  assert.match(tpSrc, /Boolean\(option\.description\s*&&\s*option\.description\.trim\(\)\.length\s*>\s*0\)/);

  // desktop/web/src/pet/controller.ts accepts optional opt.description & shares composite key format
  const petSrc = readRepoFile('desktop/web/src/pet/controller.ts');
  const readQaMatch = /function readQuestionnaire\s*\([\s\S]*?\n\}/.exec(petSrc);
  assert.ok(readQaMatch, 'desktop/web/src/pet/controller.ts must define readQuestionnaire');
  assert.match(
    readQaMatch[0],
    /isNonEmpty\(opt\.label\)\s*&&\s*\(opt\.description\s*===\s*undefined\s*\|\|\s*typeof\s+opt\.description\s*===\s*'string'\)/,
  );
  assert.doesNotMatch(readQaMatch[0], /isNonEmpty\(opt\.description\)/);
  assert.match(
    petSrc,
    /function questionnaireIdentityKey[\s\S]*?`\$\{q\.installationId\}:\$\{q\.conversationId\}:\$\{q\.requestId\}`/,
  );
});

test('end-to-end suppressedQuestionnaireKey plumbing across ToolCallCard, TurnProcessRail, hub/shared, ChatTranscript, BotChats, and ChatScreen', () => {
  // 1) web/src/ToolCallCard.tsx: prop, composite key match, pending-only suppression, recursive child forwarding
  const toolCallSrc = readRepoFile('web/src/ToolCallCard.tsx');
  assert.match(toolCallSrc, /suppressedQuestionnaireKey\?:\s*string;/);
  assert.match(
    toolCallSrc,
    /presentation\.kind\s*===\s*'questionnaire'[\s\S]*?`\$\{presentation\.installationId\}:\$\{presentation\.conversationId\}:\$\{presentation\.requestId\}`/,
  );
  assert.match(
    toolCallSrc,
    /const suppressInlinePresentation\s*=\s*Boolean\([\s\S]*?suppressedQuestionnaireKey\s*&&[\s\S]*?presentation\?\.kind\s*===\s*'questionnaire'\s*&&[\s\S]*?presentation\.status\s*===\s*'pending'\s*&&[\s\S]*?presentationActive\s*&&[\s\S]*?presentationKey\s*===\s*suppressedQuestionnaireKey/,
  );
  assert.match(toolCallSrc, /presentation\s*&&\s*!suppressInlinePresentation/);
  assert.match(toolCallSrc, /suppressedQuestionnaireKey=\{suppressedQuestionnaireKey\}/);

  // 2) web/src/TurnProcessRail.tsx: AssistantTurnBodyProps + toolCardProps forwarding
  const railSrc = readRepoFile('web/src/TurnProcessRail.tsx');
  assert.match(railSrc, /export interface AssistantTurnBodyProps\b[\s\S]*?suppressedQuestionnaireKey\?:\s*string;/);
  assert.match(railSrc, /const toolCardProps\s*=\s*\{[\s\S]*?suppressedQuestionnaireKey,/);

  // 3) web/src/hub/shared.tsx: TurnToolCallsSection forwards suppressedQuestionnaireKey to ToolCallCard
  const sharedSrc = readRepoFile('web/src/hub/shared.tsx');
  const sectionMatch = /export function TurnToolCallsSection\s*\([\s\S]*?\n\}(?=\n|$)/.exec(sharedSrc);
  assert.ok(sectionMatch, 'web/src/hub/shared.tsx must export TurnToolCallsSection');
  assert.match(sectionMatch[0], /\bsuppressedQuestionnaireKey\b/);
  assert.match(sectionMatch[0], /suppressedQuestionnaireKey=\{suppressedQuestionnaireKey\}/);

  // 4) desktop/web/src/ChatTranscript.tsx: detects dockable QA, reports upstream, passes suppression into AssistantTurnBody
  const transcriptSrc = readRepoFile('desktop/web/src/ChatTranscript.tsx');
  assert.match(transcriptSrc, /findActiveDockableQuestionnaire/);
  assert.match(transcriptSrc, /suppressedQuestionnaireKey\?:\s*string;/);
  assert.match(transcriptSrc, /onActiveQuestionnaireChange\?:\s*\(questionnaire:\s*ActiveDockableQuestionnaire\s*\|\s*null\)\s*=>\s*void;/);
  assert.match(transcriptSrc, /<AssistantTurnBody[\s\S]*?suppressedQuestionnaireKey=\{suppressedQuestionnaireKey\}/);

  // 5) desktop/web/src/BotChats.tsx: hoists QuestionnaireCard into ConditionDock and passes suppressedQuestionnaireKey to ChatTranscript
  const botChatsSrc = readRepoFile('desktop/web/src/BotChats.tsx');
  assert.match(
    botChatsSrc,
    /<QuestionnaireCard[\s\S]*?key=\{activeQuestionnaire\.key\}[\s\S]*?docked[\s\S]*?collapsible/,
  );
  assert.match(
    botChatsSrc,
    /<ChatTranscript[\s\S]*?suppressedQuestionnaireKey=\{activeQuestionnaire\?\.key\}[\s\S]*?onActiveQuestionnaireChange=\{setActiveQuestionnaire\}/,
  );

  // 6) web/src/screens/ChatScreen.tsx: detects dockable QA, hoists QuestionnaireCard into ConditionDock, suppresses inline copy
  const chatScreenSrc = readRepoFile('web/src/screens/ChatScreen.tsx');
  assert.match(chatScreenSrc, /const activeDockedQa\s*=\s*useMemo\([\s\S]*?findActiveDockableQuestionnaire\(visibleTurns,/);
  assert.match(
    chatScreenSrc,
    /<QuestionnaireCard[\s\S]*?key=\{activeDockedQa\.key\}[\s\S]*?docked[\s\S]*?collapsible/,
  );
  assert.match(
    chatScreenSrc,
    /<AssistantTurnBody[\s\S]*?suppressedQuestionnaireKey=\{activeDockedQa\?\.key\}/,
  );
});
