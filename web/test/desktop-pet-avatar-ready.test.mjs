import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  INITIAL_RESOLVED_PET_AVATAR_STATE,
  resolvePetAvatarState,
  sameBotAvatar,
} from '../../desktop/web/src/pet/avatarReady.ts';
import { derivePetMascotInput } from '../../desktop/web/src/pet/petPresentation.ts';
import { INITIAL_PET_SNAPSHOT } from '../../desktop/web/src/pet/protocol.ts';
import { resolveUnifiedMascotDecision } from '../src/mascotStateMachine.ts';

const petAppTsx = readFileSync(new URL('../../desktop/web/src/pet/PetApp.tsx', import.meta.url), 'utf8');
const petHostTs = readFileSync(new URL('../../desktop/web/src/pet/host.ts', import.meta.url), 'utf8');
const petCss = readFileSync(new URL('../../desktop/web/src/pet/pet.css', import.meta.url), 'utf8');
const petProtocolTs = readFileSync(new URL('../../desktop/web/src/pet/protocol.ts', import.meta.url), 'utf8');
const desktopPetRs = readFileSync(new URL('../../desktop/src-tauri/src/desktop_pet.rs', import.meta.url), 'utf8');

const DEFAULT_BLUE_CIRCLE = {
  id: 'jarvis-blue',
  shape: 'blob',
  color: '#2B70F6',
  rotation: 0,
  expressionIndex: 0,
  labelZh: '经典蓝',
  labelEn: 'Classic Blue',
};

const PINK_PEBBLE = {
  id: 'pink-pebble',
  shape: 'pebble',
  color: '#DF4191',
  rotation: -14,
  expressionIndex: 1,
  labelZh: '粉红胶囊',
  labelEn: 'Pink Pebble',
};

const EMERALD_LEAF = {
  id: 'emerald-leaf',
  shape: 'leaf',
  color: '#4EBD64',
  rotation: -10,
  expressionIndex: 5,
  labelZh: '翠绿果实',
  labelEn: 'Green Fruit',
};

function makeResolver(savedMap = {}) {
  return {
    resolvePreset: (botKey) => savedMap[botKey] ?? DEFAULT_BLUE_CIRCLE,
    getDefaultPreset: () => DEFAULT_BLUE_CIRCLE,
  };
}

test('resolvePetAvatarState never yields a fallback blue circle before avatarReady becomes true', () => {
  const resolver = makeResolver();

  // Initial cold-start snapshot
  const s0 = resolvePetAvatarState(INITIAL_PET_SNAPSHOT, INITIAL_RESOLVED_PET_AVATAR_STATE, resolver);
  assert.equal(s0.avatar, null);
  assert.equal(s0.seedKey, '');

  // Pre-connect offline snapshot before Center finishes connecting
  const s1 = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: null,
      botName: 'PiBot',
      avatar: null,
      avatarReady: false,
    },
    s0,
    resolver,
  );
  assert.equal(s1.avatar, null);

  // Authoritative custom avatar arrives from bot_directory
  const s2 = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: PINK_PEBBLE,
      avatarReady: true,
      avatarRevision: 2,
    },
    s1,
    resolver,
  );
  assert.deepEqual(s2.avatar, PINK_PEBBLE);
  assert.equal(s2.seedKey, 'local-device:main-1');

  // Re-receiving an equivalent JSON-cloned avatar keeps object identity stable (no effect churn)
  const s2Clone = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: { ...PINK_PEBBLE },
      avatarReady: true,
      avatarRevision: 2,
    },
    s2,
    resolver,
  );
  assert.equal(s2Clone, s2);
  assert.equal(sameBotAvatar(s2.avatar, { ...PINK_PEBBLE }), true);

  // Subsequent transient disconnect / main window reload retains previous real avatar instead of flashing blue circle
  const s3 = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: null,
      botName: 'PiBot',
      avatar: null,
      avatarReady: false,
    },
    s2,
    resolver,
  );
  assert.equal(s3, s2);
  assert.deepEqual(s3.avatar, PINK_PEBBLE);
  assert.equal(s3.seedKey, 'local-device:main-1');

  // Reconnected with an updated avatar replaces the previous one cleanly
  const s4 = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: EMERALD_LEAF,
      avatarReady: true,
      avatarRevision: 3,
    },
    s3,
    resolver,
  );
  assert.deepEqual(s4.avatar, EMERALD_LEAF);
});

test('resolvePetAvatarState distinguishes legacy local override (rev 0) from Center reset-to-default (rev > 0)', () => {
  const resolver = makeResolver({ 'local-device:main-1': PINK_PEBBLE });

  // Legacy local override (avatarRevision === 0 and avatar === null) uses saved preset
  const legacy = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: null,
      avatarReady: true,
      avatarRevision: 0,
    },
    INITIAL_RESOLVED_PET_AVATAR_STATE,
    resolver,
  );
  assert.deepEqual(legacy.avatar, PINK_PEBBLE);

  // Center explicit reset-to-default (avatarRevision > 0 and avatar === null) ignores stale localStorage entry
  const reset = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: null,
      avatarReady: true,
      avatarRevision: 4,
    },
    legacy,
    resolver,
  );
  assert.deepEqual(reset.avatar, DEFAULT_BLUE_CIRCLE);
});

test('desktop pet startup reveal contract defers native window show and avatar mount until avatar is ready', () => {
  assert.match(petProtocolTs, /'reveal'/);
  assert.match(petProtocolTs, /avatarReady:\s*boolean\s*;/);
  assert.match(petAppTsx, /resolvePetAvatarState/);
  assert.match(petAppTsx, /data-avatar-ready=\{hasResolvedAvatar \? 'true' : 'false'\}/);
  assert.match(petAppTsx, /\{resolvedAvatar \? \([\s\S]*?<GrokBotAnimatedMark/);
  assert.match(petAppTsx, /petWindow\('reveal'\)/);
  assert.match(petCss, /\.pet-stage\[data-avatar-ready="false"\]\s*\{[\s\S]*?visibility:\s*hidden\s*;/);
  assert.match(desktopPetRs, /"reveal"\s*=>/);
  assert.match(desktopPetRs, /should_show_window_on_show_action/);
  assert.match(desktopPetRs, /should_show_window_on_reveal_action/);
});

test('sameBotAvatar and resolvePetAvatarState normalize default eyeStyle/mouthStyle and detect eye/mouth-only edits', () => {
  const resolver = makeResolver();

  // Omitted eyeStyle/mouthStyle match canonical defaults ('auto' / 'none')
  assert.equal(
    sameBotAvatar(PINK_PEBBLE, { ...PINK_PEBBLE, eyeStyle: 'auto', mouthStyle: 'none' }),
    true,
  );
  assert.equal(
    sameBotAvatar({ ...PINK_PEBBLE, eyeStyle: undefined, mouthStyle: undefined }, { ...PINK_PEBBLE, eyeStyle: 'auto', mouthStyle: 'none' }),
    true,
  );

  // Eye-only and mouth-only edits are detected immediately
  assert.equal(
    sameBotAvatar(PINK_PEBBLE, { ...PINK_PEBBLE, eyeStyle: 'happy' }),
    false,
  );
  assert.equal(
    sameBotAvatar({ ...PINK_PEBBLE, eyeStyle: 'happy' }, { ...PINK_PEBBLE, eyeStyle: 'sleepy' }),
    false,
  );
  assert.equal(
    sameBotAvatar(PINK_PEBBLE, { ...PINK_PEBBLE, mouthStyle: 'smirk' }),
    false,
  );
  assert.equal(
    sameBotAvatar({ ...PINK_PEBBLE, mouthStyle: 'smirk' }, { ...PINK_PEBBLE, mouthStyle: 'smile' }),
    false,
  );
  assert.equal(
    sameBotAvatar({ ...PINK_PEBBLE, mouthStyle: 'smirk' }, { ...PINK_PEBBLE, mouthStyle: 'none' }),
    false,
  );
  assert.equal(
    sameBotAvatar({ ...PINK_PEBBLE, mouthStyle: 'smirk' }, PINK_PEBBLE),
    false,
  );

  // resolvePetAvatarState preserves identity for equivalent defaults and updates on eye/mouth-only changes
  const s1 = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: PINK_PEBBLE,
      avatarReady: true,
      avatarRevision: 2,
    },
    INITIAL_RESOLVED_PET_AVATAR_STATE,
    resolver,
  );
  const s1ExplicitDefaults = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: { ...PINK_PEBBLE, eyeStyle: 'auto', mouthStyle: 'none' },
      avatarReady: true,
      avatarRevision: 2,
    },
    s1,
    resolver,
  );
  assert.equal(s1ExplicitDefaults, s1);

  const s2Smirk = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: { ...PINK_PEBBLE, eyeStyle: 'happy', mouthStyle: 'smirk' },
      avatarReady: true,
      avatarRevision: 3,
    },
    s1,
    resolver,
  );
  assert.notEqual(s2Smirk, s1);
  assert.equal(s2Smirk.avatar?.eyeStyle, 'happy');
  assert.equal(s2Smirk.avatar?.mouthStyle, 'smirk');

  const s3Smile = resolvePetAvatarState(
    {
      deviceId: 'local-device',
      botId: 'main-1',
      botName: 'Luna',
      avatar: { ...PINK_PEBBLE, eyeStyle: 'happy', mouthStyle: 'smile' },
      avatarReady: true,
      avatarRevision: 4,
    },
    s2Smirk,
    resolver,
  );
  assert.notEqual(s3Smile, s2Smirk);
  assert.equal(s3Smile.avatar?.mouthStyle, 'smile');
});

test('desktop pet wires eyeStyle, mouthStyle, talking mouth animation, pointer gaze, and live avatar sync', () => {
  // PetApp passes eyeStyle, mouthStyle, isTalking, and mouse gaze to GrokBotAnimatedMark
  assert.match(
    petAppTsx,
    /\{resolvedAvatar \? \([\s\S]*?<GrokBotAnimatedMark[\s\S]*?eyeStyle=\{resolvedAvatar\.eyeStyle\}[\s\S]*?mouthStyle=\{resolvedAvatar\.mouthStyle\}[\s\S]*?isTalking=\{isPetTalking\}[\s\S]*?isFollowingPointer=\{pageVisible\}/,
  );
  // Speaking uses 'streaming' when a custom mouth is active and keeps 'dictating' otherwise
  assert.match(petAppTsx, /const hasCustomMouth = normalizeMouthStyle\(resolvedAvatar\?\.mouthStyle\) !== 'none';/);
  assert.match(petAppTsx, /derivePetMascotInput\(snapshot,\s*\{[\s\S]*?speaking,[\s\S]*?hasCustomMouth,/);
  assert.equal(
    resolveUnifiedMascotDecision(
      derivePetMascotInput(INITIAL_PET_SNAPSHOT, { speaking: true, hasCustomMouth: true }),
    ).state,
    'streaming',
  );
  assert.equal(
    resolveUnifiedMascotDecision(
      derivePetMascotInput(INITIAL_PET_SNAPSHOT, { speaking: true, hasCustomMouth: false }),
    ).state,
    'dictating',
  );
  assert.match(petAppTsx, /const isPetTalking = displayedMascotState === 'streaming' \|\| \(speaking && hasCustomMouth\);/);

  // PetApp storage listener refreshes rev-0 local fallback when bot-hub-avatar-config-v2 changes
  assert.match(petAppTsx, /const AVATAR_CONFIG_STORE_KEY = 'bot-hub-avatar-config-v2';/);
  assert.match(petAppTsx, /event\.key === AVATAR_CONFIG_STORE_KEY/);
  assert.match(petAppTsx, /window\.addEventListener\('storage',\s*onStorage\)/);
  assert.match(petAppTsx, /window\.removeEventListener\('storage',\s*onStorage\)/);

  // Host subscribes to directory-changed, avatar-updated, and storage events and cleans up on dispose
  assert.match(petHostTs, /'pibot:bot-directory-changed'/);
  assert.match(petHostTs, /'pibot:avatar-updated'/);
  assert.match(petHostTs, /'bot-hub-avatar-config-v2'/);
  assert.match(petHostTs, /controller\.refresh\(\)/);
  assert.match(petHostTs, /unlistenDirectory\(\)/);
  assert.match(petHostTs, /window\.removeEventListener\('storage',\s*onStorage\)/);
  assert.match(petHostTs, /window\.removeEventListener\(AVATAR_UPDATED_EVENT,\s*onAvatarUpdated\)/);
});
