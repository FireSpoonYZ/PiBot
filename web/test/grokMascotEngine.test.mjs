import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GROK_EYE_STYLE_LIST,
  GROK_MOUTH_STYLE_LIST,
  computeSpeechJaw,
  getEyeGlyphSvgData,
  getMouthGlyphSvgData,
  hasCustomAvatarExpression,
  normalizeEyeStyle,
  normalizeMouthStyle,
} from '../src/grokAvatarExpressions.ts';
import * as engineModule from '../src/grokMascotEngine.ts';
import {
  GROK_POKE_TYPES,
  createGrokMascotController,
  getGrokMascotClip,
  getGrokMascotStateSpec,
  isGrokMorphState,
  normalizeGrokBodyShape,
  renderGrokMascotFrameSvg,
  renderStaticGrokAvatarMarkup,
} from '../src/grokMascotEngine.ts';

const UI_SHAPES_18 = [
  'blob',
  'cloud',
  'squircle',
  'gem',
  'bean',
  'arch',
  'crystal',
  'teardrop',
  'pebble',
  'wedge',
  'shield',
  'dome',
  'hex',
  'leaf',
  'egg',
  'tablet',
  'capsule',
  'cylinder',
];

const ALL_EYE_STYLES = GROK_EYE_STYLE_LIST.map((item) => item.id);
const ALL_MOUTH_STYLES = GROK_MOUTH_STYLE_LIST.map((item) => item.id);
const VISIBLE_MOUTHS = ALL_MOUTH_STYLES.filter((style) => style !== 'none');

function stripMouthPaths(svg) {
  return svg.replace(/<path\b[^>]*class="grok-bot-mouth"[^>]*\/>/g, '');
}

function extractPathBounds(d) {
  const tokens = d.match(/[MLAmlazZ]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let cmd = '';
  let i = 0;

  const add = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[MLAmlazZ]$/.test(tok)) {
      cmd = tok;
      i += 1;
      if (cmd === 'Z' || cmd === 'z') continue;
    }
    if (cmd === 'M' || cmd === 'L') {
      const x = Number(tokens[i++]);
      const y = Number(tokens[i++]);
      add(x, y);
    } else if (cmd === 'A') {
      // A rx ry xAxisRotation largeArcFlag sweepFlag x y
      i += 5;
      const x = Number(tokens[i++]);
      const y = Number(tokens[i++]);
      add(x, y);
    } else {
      i += 1;
    }
  }

  return { minX, maxX, minY, maxY };
}

function mergeBounds(a, b) {
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function emptyBounds() {
  return { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
}

function hasBounds(b) {
  return Number.isFinite(b.minX) && Number.isFinite(b.maxX) && Number.isFinite(b.minY) && Number.isFinite(b.maxY);
}

function parseSvgLayerBounds(svg) {
  let body = emptyBounds();
  let eyes = emptyBounds();
  let mouth = emptyBounds();
  let mouthCount = 0;
  let eyeCount = 0;

  const pathRe = /<path\b([^>]*)\/>/g;
  let match;
  while ((match = pathRe.exec(svg)) !== null) {
    const attrs = match[1];
    const dMatch = /\bd="([^"]*)"/.exec(attrs);
    if (!dMatch || !dMatch[1]) continue;
    const bounds = extractPathBounds(dMatch[1]);
    if (!hasBounds(bounds)) continue;
    const isMouth = /class="grok-bot-mouth"/.test(attrs) && /data-role="mouth"/.test(attrs);
    const isEye = !isMouth && /fill="#FAF8F5"/i.test(attrs);
    if (isMouth) {
      mouthCount += 1;
      mouth = mergeBounds(mouth, bounds);
    } else if (isEye) {
      eyeCount += 1;
      eyes = mergeBounds(eyes, bounds);
    } else {
      body = mergeBounds(body, bounds);
    }
  }

  return { body, eyes, mouth, mouthCount, eyeCount };
}

test('normalizeGrokBodyShape maps aliases and defaults unknown shapes to cloud', () => {
  assert.equal(normalizeGrokBodyShape('cloud'), 'cloud');
  assert.equal(normalizeGrokBodyShape('blob'), 'sphere');
  assert.equal(normalizeGrokBodyShape('unknown-shape'), 'cloud');
  assert.equal(normalizeGrokBodyShape(null), 'cloud');
});

test('dead resolveGrokMascotState is removed and GROK_POKE_TYPES stays canonical', () => {
  assert.equal('resolveGrokMascotState' in engineModule, false);
  assert.deepEqual([...GROK_POKE_TYPES], ['spin', 'bounce', 'nod']);
});

test('renderGrokMascotFrameSvg renders valid 2.5D cloud SVG across working and morph states', () => {
  for (const state of ['working', 'streaming', 'thinking', 'searching', 'writing', 'finished']) {
    const svg = renderGrokMascotFrameSvg({
      id: `test_${state}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      state,
      advanceSeconds: 0.45,
      size: 36,
    });
    assert.ok(svg.startsWith('<svg '), `expected SVG root for state=${state}`);
    assert.ok(svg.includes('fill="#2B70F6"'), `expected ink fill for state=${state}`);
  }
});

test('grokAvatarExpressions exports canonical styles, normalizers, picker glyphs, and speech cadence', () => {
  assert.deepEqual(ALL_EYE_STYLES, [
    'auto',
    'happy',
    'sleepy',
    'squinted',
    'surprised',
    'inspecting',
    'calm',
    'confused',
    'sad',
    'wink',
    'lashes',
    'relieved',
    'half',
    'star',
    'cyclops',
    'cyclops_up',
  ]);
  assert.deepEqual(ALL_MOUTH_STYLES, [
    'none',
    'smile',
    'smirk',
    'oh',
    'grin',
    'flat',
    'unsure',
    'frown',
    'shock',
    'tiny',
  ]);

  assert.equal(normalizeEyeStyle('HAPPY'), 'happy');
  assert.equal(normalizeEyeStyle('CYCLOPS_UP'), 'cyclops_up');
  assert.equal(normalizeEyeStyle('invalid-eye'), 'auto');
  assert.equal(normalizeEyeStyle(null), 'auto');
  assert.equal(normalizeMouthStyle('SMIRK'), 'smirk');
  assert.equal(normalizeMouthStyle('SHOCK'), 'shock');
  assert.equal(normalizeMouthStyle('invalid-mouth'), 'none');
  assert.equal(normalizeMouthStyle(undefined), 'none');

  assert.equal(hasCustomAvatarExpression(null), false);
  assert.equal(hasCustomAvatarExpression({}), false);
  assert.equal(hasCustomAvatarExpression({ eyeStyle: 'auto', mouthStyle: 'none' }), false);
  assert.equal(hasCustomAvatarExpression({ eyeStyle: 'happy', mouthStyle: 'none' }), true);
  assert.equal(hasCustomAvatarExpression({ eyeStyle: 'cyclops', mouthStyle: 'none' }), true);
  assert.equal(hasCustomAvatarExpression({ eyeStyle: 'auto', mouthStyle: 'smirk' }), true);
  assert.equal(hasCustomAvatarExpression({ eyeStyle: 'auto', mouthStyle: 'tiny' }), true);

  for (const eye of ALL_EYE_STYLES) {
    const glyph = getEyeGlyphSvgData(eye);
    const [vx, vy, vw, vh] = glyph.viewBox.split(/\s+/).map(Number);
    assert.ok(glyph.pathD.startsWith('M'), `expected eye path for ${eye}`);
    assert.ok(!/NaN|Infinity|undefined/.test(glyph.pathD), `invalid coord in eye glyph ${eye}`);
    const b = extractPathBounds(glyph.pathD);
    assert.ok(b.minX >= vx && b.maxX <= vx + vw, `eye glyph ${eye} X out of viewBox: [${b.minX}, ${b.maxX}]`);
    assert.ok(b.minY >= vy && b.maxY <= vy + vh, `eye glyph ${eye} Y out of viewBox: [${b.minY}, ${b.maxY}]`);
  }

  assert.equal(getMouthGlyphSvgData('none').pathD, null);
  for (const mouth of VISIBLE_MOUTHS) {
    const glyph = getMouthGlyphSvgData(mouth);
    assert.ok(typeof glyph.pathD === 'string' && glyph.pathD.startsWith('M'), `expected mouth path for ${mouth}`);
    assert.ok(!/NaN|Infinity|undefined/.test(glyph.pathD), `invalid coord in mouth glyph ${mouth}`);
    const [vx, vy, vw, vh] = glyph.viewBox.split(/\s+/).map(Number);
    const b = extractPathBounds(glyph.pathD);
    assert.ok(b.minX >= vx && b.maxX <= vx + vw, `mouth glyph ${mouth} X out of viewBox`);
    assert.ok(b.minY >= vy && b.maxY <= vy + vh, `mouth glyph ${mouth} Y out of viewBox`);
  }

  // Natural speech cadence bounds & multi-cycle continuity
  assert.equal(computeSpeechJaw(-1), 0);
  assert.equal(computeSpeechJaw(Number.NaN), 0);
  let maxJaw = 0;
  let pauseJaw = 1;
  for (let i = 0; i <= 400; i++) {
    const t = i * 0.025;
    const j = computeSpeechJaw(t);
    assert.ok(Number.isFinite(j) && j >= 0 && j <= 1, `jaw out of [0,1] at t=${t}: ${j}`);
    if (t <= 2.55 && j > maxJaw) maxJaw = j;
    if (t >= 1.05 && t <= 1.18 && j < pauseJaw) pauseJaw = j;
  }
  assert.ok(maxJaw > 0.85, `expected expressive speech peak > 0.85, got ${maxJaw}`);
  assert.ok(pauseJaw < 0.05, `expected mid-phrase breath pause < 0.05, got ${pauseJaw}`);
});

test('all 18 UI shapes × 16 eyes × 10 mouths render cleanly with unique IDs and zero NaN/Infinity', () => {
  for (const shape of UI_SHAPES_18) {
    for (const eyeStyle of ALL_EYE_STYLES) {
      for (const mouthStyle of ALL_MOUTH_STYLES) {
        const idPrefix = `st_${shape}_${eyeStyle}_${mouthStyle}`;
        const svg = renderStaticGrokAvatarMarkup({
          shape,
          color: '#2B70F6',
          eyeColor: '#FAF8F5',
          eyeStyle,
          mouthStyle,
          idPrefix,
          size: 32,
        });
        assert.ok(svg.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" id="${idPrefix}"`), `missing idPrefix for ${idPrefix}`);
        assert.ok(!/NaN|Infinity|undefined/.test(svg), `invalid SVG token for ${idPrefix}`);
        assert.ok(!svg.includes('id="fitted-mouth"'), `must not emit hardcoded duplicate id="fitted-mouth" for ${idPrefix}`);
        const parsed = parseSvgLayerBounds(svg);
        assert.ok(parsed.eyeCount > 0, `expected eyes for ${idPrefix}`);
        if (mouthStyle === 'none') {
          assert.equal(parsed.mouthCount, 0, `expected no mouth for ${idPrefix}`);
        } else {
          assert.equal(parsed.mouthCount, 1, `expected exactly one mouth path for ${idPrefix}`);
        }
      }
    }
  }
});

test('INVARIANT 1 (只调嘴、不动眼): removing mouth path leaves SVG byte-for-byte identical to mouthStyle:none', () => {
  // Static avatar parity across all 18 UI shapes × 16 eyes × 9 visible mouths
  for (const shape of UI_SHAPES_18) {
    for (const eyeStyle of ALL_EYE_STYLES) {
      const idPrefix = `parity_static_${shape}_${eyeStyle}`;
      const baseline = renderStaticGrokAvatarMarkup({
        shape,
        color: '#EA403C',
        eyeColor: '#FAF8F5',
        eyeStyle,
        mouthStyle: 'none',
        idPrefix,
        size: 40,
      });
      for (const mouthStyle of VISIBLE_MOUTHS) {
        const withMouth = renderStaticGrokAvatarMarkup({
          shape,
          color: '#EA403C',
          eyeColor: '#FAF8F5',
          eyeStyle,
          mouthStyle,
          idPrefix,
          size: 40,
        });
        assert.equal(
          stripMouthPaths(withMouth),
          baseline,
          `static eye-parity mismatch for ${shape}/${eyeStyle}/${mouthStyle}`,
        );
      }
    }
  }

  // Animated frame parity across all 18 UI shapes × key eyes × all visible mouths × jaw 0 & 1
  for (const shape of UI_SHAPES_18) {
    for (const eyeStyle of ['auto', 'happy', 'surprised', 'inspecting', 'star', 'cyclops', 'relieved']) {
      const id = `parity_anim_${shape}_${eyeStyle}`;
      const omitted = renderGrokMascotFrameSvg({
        id,
        body: shape,
        inkColor: '#2B70F6',
        eyeColor: '#FAF8F5',
        state: 'humming',
        advanceSeconds: 0.25,
        size: 88,
        seed: 7,
      });
      const baseline = renderGrokMascotFrameSvg({
        id,
        body: shape,
        inkColor: '#2B70F6',
        eyeColor: '#FAF8F5',
        eyeStyle,
        mouthStyle: 'none',
        state: 'humming',
        advanceSeconds: 0.25,
        size: 88,
        seed: 7,
      });
      if (eyeStyle === 'auto') {
        assert.equal(baseline, omitted, `auto+none must match stock omitted options on ${shape}`);
      }
      for (const mouthStyle of VISIBLE_MOUTHS) {
        for (const jaw of [0, 1]) {
          const withMouth = renderGrokMascotFrameSvg({
            id,
            body: shape,
            inkColor: '#2B70F6',
            eyeColor: '#FAF8F5',
            eyeStyle,
            mouthStyle,
            jaw,
            state: 'humming',
            advanceSeconds: 0.25,
            size: 88,
            seed: 7,
          });
          assert.equal(
            stripMouthPaths(withMouth),
            baseline,
            `animated eye-parity mismatch for ${shape}/${eyeStyle}/${mouthStyle}/jaw=${jaw}`,
          );
        }
      }
    }
  }
});

test('INVARIANT 2 (嘴巴不要太靠下，不要重叠): mouth clears eyes, stays inside chin, and opens downward across all 18 UI shapes', () => {
  // 1. Exhaustive static geometry audit across all 18 UI shapes × 16 eyes × 9 visible mouths
  for (const shape of UI_SHAPES_18) {
    for (const eyeStyle of ALL_EYE_STYLES) {
      for (const mouthStyle of VISIBLE_MOUTHS) {
        const svg = renderStaticGrokAvatarMarkup({
          shape,
          color: '#2B70F6',
          eyeColor: '#FAF8F5',
          eyeStyle,
          mouthStyle,
          idPrefix: `geo_${shape}_${eyeStyle}_${mouthStyle}`,
          size: 192,
        });
        const { body, eyes, mouth, mouthCount } = parseSvgLayerBounds(svg);
        assert.equal(mouthCount, 1, `missing mouth on ${shape}/${eyeStyle}/${mouthStyle}`);
        const bodyH = body.maxY - body.minY;
        assert.ok(bodyH > 20, `invalid body height on ${shape}`);

        // Strict non-overlap: mouth top must stay strictly below eye bottom
        assert.ok(
          mouth.minY > eyes.maxY,
          `eye-mouth overlap on ${shape}/${eyeStyle}/${mouthStyle}: eyeMaxY=${eyes.maxY.toFixed(2)}, mouthMinY=${mouth.minY.toFixed(2)}`,
        );

        // Strictly inside body chin and horizontal silhouette
        assert.ok(
          mouth.maxY < body.maxY,
          `mouth clips chin on ${shape}/${eyeStyle}/${mouthStyle}: mouthMaxY=${mouth.maxY.toFixed(2)}, bodyMaxY=${body.maxY.toFixed(2)}`,
        );
        assert.ok(
          mouth.minX > body.minX && mouth.maxX < body.maxX,
          `mouth overflows width on ${shape}/${eyeStyle}/${mouthStyle}: mouthX=[${mouth.minX.toFixed(2)},${mouth.maxX.toFixed(2)}], bodyX=[${body.minX.toFixed(2)},${body.maxX.toFixed(2)}]`,
        );

        // Resting non-surprised mouths must not hang too low toward the chin, and even surprised must preserve chin room
        const mouthBotFrac = (mouth.maxY - body.minY) / bodyH;
        if (eyeStyle !== 'surprised') {
          assert.ok(
            mouthBotFrac <= 0.85,
            `mouth hangs too low (${(mouthBotFrac * 100).toFixed(1)}%) on ${shape}/${eyeStyle}/${mouthStyle}`,
          );
        } else {
          assert.ok(
            mouthBotFrac <= 0.925,
            `surprised mouth hugs chin too closely (${(mouthBotFrac * 100).toFixed(1)}%) on ${shape}/${eyeStyle}/${mouthStyle}`,
          );
        }
      }
    }
  }

  // 2. Jaw sweep (0 -> 0.5 -> 1) across all 18 UI shapes × short/medium/tall/custom eyes × all 9 visible mouths
  for (const shape of UI_SHAPES_18) {
    for (const eyeStyle of ['happy', 'auto', 'surprised', 'cyclops', 'star']) {
      for (const mouthStyle of VISIBLE_MOUTHS) {
        const restSvg = renderGrokMascotFrameSvg({
          id: `jaw0_${shape}_${eyeStyle}_${mouthStyle}`,
          body: shape,
          inkColor: '#2B70F6',
          eyeColor: '#FAF8F5',
          eyeStyle,
          mouthStyle,
          jaw: 0,
          state: 'humming',
          advanceSeconds: 0.1,
          size: 192,
          seed: 3,
        });
        const rest = parseSvgLayerBounds(restSvg);
        assert.equal(rest.mouthCount, 1, `expected rest mouth on ${shape}/${eyeStyle}/${mouthStyle}`);

        for (const jaw of [0.5, 1]) {
          const openSvg = renderGrokMascotFrameSvg({
            id: `jaw${jaw}_${shape}_${eyeStyle}_${mouthStyle}`,
            body: shape,
            inkColor: '#2B70F6',
            eyeColor: '#FAF8F5',
            eyeStyle,
            mouthStyle,
            jaw,
            state: 'humming',
            advanceSeconds: 0.1,
            size: 192,
            seed: 3,
          });
          const open = parseSvgLayerBounds(openSvg);
          assert.equal(open.mouthCount, 1, `expected open mouth on ${shape}/${eyeStyle}/${mouthStyle}/jaw=${jaw}`);
          assert.ok(
            open.mouth.minY > open.eyes.maxY,
            `talking eye-mouth overlap on ${shape}/${eyeStyle}/${mouthStyle}/jaw=${jaw}: eyeMaxY=${open.eyes.maxY.toFixed(2)}, mouthMinY=${open.mouth.minY.toFixed(2)}`,
          );
          assert.ok(
            open.mouth.maxY < open.body.maxY,
            `talking mouth clips chin on ${shape}/${eyeStyle}/${mouthStyle}/jaw=${jaw}: mouthMaxY=${open.mouth.maxY.toFixed(2)}, bodyMaxY=${open.body.maxY.toFixed(2)}`,
          );
          // Upper lip must never rise into the eyes as jaw opens
          assert.ok(
            open.mouth.minY >= rest.mouth.minY - 0.5,
            `upper lip rose during speech on ${shape}/${eyeStyle}/${mouthStyle}/jaw=${jaw}: restMinY=${rest.mouth.minY.toFixed(2)}, openMinY=${open.mouth.minY.toFixed(2)}`,
          );
          if (jaw === 1) {
            assert.ok(
              open.mouth.maxY > rest.mouth.maxY + 0.5,
              `mouth failed to open downward on ${shape}/${eyeStyle}/${mouthStyle}: restMaxY=${rest.mouth.maxY.toFixed(2)}, openMaxY=${open.mouth.maxY.toFixed(2)}`,
            );
          }
        }
      }
    }
  }
});

test('eyeStyle persists across state transitions while auto keeps state-driven stock expressions', () => {
  const autoSleeping = renderGrokMascotFrameSvg({
    id: 'persist_eye',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    state: 'sleeping',
    advanceSeconds: 0.2,
    size: 88,
    seed: 11,
  });
  const autoSurprised = renderGrokMascotFrameSvg({
    id: 'persist_eye',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    state: 'surprised',
    advanceSeconds: 0.2,
    size: 88,
    seed: 11,
  });
  assert.notEqual(autoSleeping, autoSurprised, 'auto eyeStyle must preserve distinct stock state expressions');

  // With locked custom eyeStyle ('happy'), both states share Idle_B pose and keep 'happy' eyes!
  const happySleeping = renderGrokMascotFrameSvg({
    id: 'persist_eye',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'smirk',
    state: 'sleeping',
    advanceSeconds: 0.2,
    size: 88,
    seed: 11,
  });
  const happySurprised = renderGrokMascotFrameSvg({
    id: 'persist_eye',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'smirk',
    state: 'surprised',
    advanceSeconds: 0.2,
    size: 88,
    seed: 11,
  });
  assert.equal(happySleeping, happySurprised, 'locked eyeStyle must persist across state transitions');
  assert.notEqual(stripMouthPaths(happySleeping), autoSleeping, 'locked happy eyes must override sleeping state face');

  // Controller exposes full extended API cleanly without throwing
  const ctrl = createGrokMascotController({
    id: 'ctrl_test',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'smirk',
    isTalking: false,
    state: 'idle',
    isStatic: true,
    isPlaying: false,
  });
  assert.equal(typeof ctrl.setFaceStyle, 'function');
  assert.equal(typeof ctrl.setTalking, 'function');
  assert.equal(typeof ctrl.setJawOverride, 'function');
  assert.equal(typeof ctrl.setGaze, 'function');
  assert.equal(typeof ctrl.setGazeAlways, 'function');
  assert.equal(typeof ctrl.blink, 'function');
  assert.equal(typeof ctrl.poke, 'function');
  ctrl.setFaceStyle({ eyeStyle: 'calm', mouthStyle: 'grin' });
  ctrl.setTalking(true);
  ctrl.setJawOverride(0.5);
  ctrl.setJawOverride(null);
  ctrl.setGazeAlways(true);
  ctrl.setGaze([0.4, -0.2]);
  ctrl.setGaze(null);
  ctrl.blink();
  ctrl.poke('bounce', { turns: 1 });
  ctrl.setState('streaming');
  ctrl.update({ isEmphasized: true, eyeStyle: 'happy', mouthStyle: 'oh' });
});

test('mouth hides cleanly when morph hides the face (morph.amount >= 0.5) and shows on face-visible states', () => {
  for (const morphState of ['thinking', 'searching', 'dictating', 'writing', 'powering-down']) {
    for (const shape of ['blob', 'cloud', 'dome']) {
      const svg = renderGrokMascotFrameSvg({
        id: `morph_${morphState}_${shape}`,
        body: shape,
        inkColor: '#2B70F6',
        eyeColor: '#FAF8F5',
        eyeStyle: 'happy',
        mouthStyle: 'smirk',
        jaw: 0.8,
        state: morphState,
        advanceSeconds: 0.6,
        size: 88,
        seed: 5,
      });
      const parsed = parseSvgLayerBounds(svg);
      assert.equal(parsed.eyeCount, 0, `expected eyes hidden during ${morphState} on ${shape}`);
      assert.equal(parsed.mouthCount, 0, `expected mouth hidden during ${morphState} on ${shape}`);
    }
  }

  // Face-visible states keep both eyes and mouth visible (check guaranteed front-facing humming
  // plus streaming whenever eyes are on the front hemisphere)
  for (const shape of ['blob', 'cloud', 'dome']) {
    const hummingSvg = renderGrokMascotFrameSvg({
      id: `humming_${shape}`,
      body: shape,
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      eyeStyle: 'happy',
      mouthStyle: 'smirk',
      jaw: 0.7,
      state: 'humming',
      advanceSeconds: 0.6,
      size: 88,
      seed: 5,
    });
    const humming = parseSvgLayerBounds(hummingSvg);
    assert.ok(humming.eyeCount > 0, `expected eyes visible during humming on ${shape}`);
    assert.equal(humming.mouthCount, 1, `expected mouth visible during humming on ${shape}`);

    let sawVisibleStreaming = false;
    for (const seed of [1, 2, 3, 4]) {
      const streamSvg = renderGrokMascotFrameSvg({
        id: `stream_${shape}_${seed}`,
        body: shape,
        inkColor: '#2B70F6',
        eyeColor: '#FAF8F5',
        eyeStyle: 'happy',
        mouthStyle: 'smirk',
        jaw: 0.7,
        state: 'streaming',
        advanceSeconds: 0.6,
        size: 88,
        seed,
      });
      const parsed = parseSvgLayerBounds(streamSvg);
      if (parsed.eyeCount > 0) {
        sawVisibleStreaming = true;
        assert.equal(parsed.mouthCount, 1, `expected mouth visible whenever eyes are visible during streaming on ${shape}`);
      } else {
        assert.equal(parsed.mouthCount, 0, `expected mouth hidden whenever eyes are on back hemisphere during streaming on ${shape}`);
      }
    }
    assert.ok(sawVisibleStreaming, `expected at least one front-facing streaming sample on ${shape}`);
  }
});

test('custom polygon & single-eye styles blink and semantic-override morph cleanly without NaN or phantom eyes', () => {
  for (const eyeStyle of ['sad', 'wink', 'lashes', 'relieved', 'half', 'star', 'cyclops', 'cyclops_up']) {
    for (const shape of ['blob', 'cloud', 'wedge', 'squircle']) {
      const yieldedSvg = renderGrokMascotFrameSvg({
        id: `sem_${shape}_${eyeStyle}`,
        body: shape,
        inkColor: '#EA403C',
        eyeColor: '#FAF8F5',
        eyeStyle,
        mouthStyle: 'shock',
        allowSemanticEyeOverride: true,
        state: 'waking',
        advanceSeconds: 1.9,
        size: 88,
        seed: 9,
      });
      assert.ok(!/NaN|Infinity|undefined/.test(yieldedSvg), `invalid SVG during waking->idle transition for ${shape}/${eyeStyle}`);
      const parsed = parseSvgLayerBounds(yieldedSvg);
      assert.ok(parsed.eyeCount > 0, `expected visible restored eyes for ${shape}/${eyeStyle}`);
      assert.equal(parsed.mouthCount, 1, `expected visible mouth for ${shape}/${eyeStyle}`);
      if ((eyeStyle === 'cyclops' || eyeStyle === 'cyclops_up') && shape !== 'blob') {
        assert.equal(parsed.eyeCount, 1, `cyclops style ${eyeStyle} must keep exactly 1 eye path on ${shape}`);
      }
    }
  }
});

test('new face-visible action clips, compact *_S variants, loop seams, loader morph, 36px stroke guards, and periodic face reveals', () => {
  const primaryClips = ['Read_A', 'Code_A', 'Run_A', 'Compute_A', 'Control_A'];
  const allNewClipNames = [...primaryClips, 'Run_B', ...primaryClips.map((n) => `${n}_S`)];

  for (const name of allNewClipNames) {
    const clip = getGrokMascotClip(name);
    assert.ok(clip && typeof clip === 'object', `missing clip ${name} in co`);
    assert.ok(clip.duration > 0, `invalid duration on ${name}`);

    // Verify monotonic keyframe timestamps and seamless loop boundaries (za tolerances)
    for (const [trackName, maxTol] of [
      ['rotation', 4],
      ['position', 0.015],
      ['squash', 0.02],
      ['scale', 0.02],
    ]) {
      const kfs = clip.tracks?.[trackName];
      assert.ok(Array.isArray(kfs) && kfs.length >= 2, `missing track ${trackName} on ${name}`);
      for (let i = 1; i < kfs.length; i += 1) {
        assert.ok(
          kfs[i].t > kfs[i - 1].t,
          `non-increasing keyframe t on ${name}.${trackName}: ${kfs[i - 1].t} -> ${kfs[i].t}`,
        );
      }
      const first = kfs[0].v;
      const last = kfs[kfs.length - 1].v;
      const dist = Math.hypot(...first.map((v, idx) => v - last[idx]));
      assert.ok(
        dist < maxTol,
        `loop seam gap on ${name}.${trackName}: dist=${dist} >= ${maxTol}`,
      );
    }
  }

  // Action states wire distinct clips + compactClips and keep face visible at t=0 (isStatic) and during playback
  const actionStates = ['reading', 'coding', 'running', 'computing', 'controlling'];
  const workingSvg = renderGrokMascotFrameSvg({
    id: 'cmp_working',
    body: 'cloud',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'star',
    mouthStyle: 'smirk',
    state: 'working',
    advanceSeconds: 0.45,
    size: 88,
    seed: 17,
  });
  const actionSvgs = new Set();
  for (const state of actionStates) {
    const spec = getGrokMascotStateSpec(state);
    assert.ok(spec && Array.isArray(spec.compactClips) && spec.compactClips.length > 0, `expected compactClips on ${state}`);
    assert.equal(isGrokMorphState(state), false, `${state} must be non-morph`);

    const staticSvg = renderGrokMascotFrameSvg({
      id: `static_${state}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      eyeStyle: 'star',
      mouthStyle: 'smirk',
      state,
      isStatic: true,
      size: 36,
      seed: 17,
    });
    const staticBounds = parseSvgLayerBounds(staticSvg);
    assert.ok(staticBounds.eyeCount > 0, `expected visible eyes at t=0 static pose for ${state}`);
    assert.equal(staticBounds.mouthCount, 1, `expected visible mouth at t=0 static pose for ${state}`);

    const animSvg = renderGrokMascotFrameSvg({
      id: `cmp_${state}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      eyeStyle: 'star',
      mouthStyle: 'smirk',
      state,
      advanceSeconds: 0.45,
      size: 88,
      seed: 17,
    });
    assert.notEqual(animSvg, workingSvg, `${state} must not fall back to Working_A~F`);
    actionSvgs.add(animSvg.replace(`id="cmp_${state}"`, 'id="cmp"').replaceAll(`cmp_${state}-`, 'cmp-'));
  }
  assert.equal(actionSvgs.size, actionStates.length, 'each action state must produce distinct choreography');

  // Exhaustive render across new states × 18 UI shapes × {28, 36, 88, 176}
  for (const state of [...actionStates, 'loading']) {
    for (const shape of UI_SHAPES_18) {
      for (const size of [28, 36, 88, 176]) {
        const svg = renderGrokMascotFrameSvg({
          id: `m_${state}_${shape}_${size}`,
          body: shape,
          inkColor: '#2B70F6',
          eyeColor: '#FAF8F5',
          eyeStyle: 'happy',
          mouthStyle: 'smile',
          state,
          advanceSeconds: 0.55,
          size,
          seed: 21,
        });
        assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
        assert.ok(!/NaN|Infinity|undefined/.test(svg), `invalid SVG token for ${state}/${shape}/${size}`);
      }
    }
  }

  // 36px minimum stroke guard (>= 1.2 CSS px) on searching, loading, writing
  const markScale192 = (0.6 * 192) / (2 * 114.2705);
  for (const [state, zoomAt36] of [
    ['searching', 1.14],
    ['loading', 1.32],
    ['writing', 1.18],
  ]) {
    const svg36 = renderGrokMascotFrameSvg({
      id: `guard_${state}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      state,
      advanceSeconds: 0.8,
      size: 36,
      seed: 5,
    });
    const widths = [...svg36.matchAll(/stroke-width="([^"]+)"/g)].map((m) => Number(m[1]));
    assert.ok(widths.length > 0, `expected stroke elements for ${state} at 36px`);
    for (const w of widths) {
      const cssPx = w * markScale192 * (36 / 192) * zoomAt36;
      assert.ok(cssPx >= 1.2, `36px stroke too thin on ${state}: width=${w}, cssPx=${cssPx}`);
    }
  }

  // Loader morph: distinct from progress, round linecap, breathing arc fraction within [0.14, 0.60]
  const loadingSvg = renderGrokMascotFrameSvg({
    id: 'cmp_loader',
    body: 'cloud',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    state: 'loading',
    advanceSeconds: 0.9,
    size: 88,
    seed: 5,
  });
  const progressSvg = renderGrokMascotFrameSvg({
    id: 'cmp_loader',
    body: 'cloud',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    state: 'progress',
    advanceSeconds: 0.9,
    size: 88,
    seed: 5,
  });
  assert.notEqual(loadingSvg, progressSvg, 'loading (loader) must be visually distinct from progress');
  assert.ok(loadingSvg.includes('stroke-linecap="round"'), 'loader arc must use round linecap');

  for (const t of [0.5, 0.85, 1.2, 1.55, 1.9, 2.25]) {
    const sample = renderGrokMascotFrameSvg({
      id: 'loader_frac',
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      state: 'loading',
      advanceSeconds: t,
      size: 88,
      seed: 5,
    });
    const dashMatch = /stroke-dasharray="([0-9.]+)\s+([0-9.]+)"/.exec(sample);
    assert.ok(dashMatch, `expected loader arc dasharray at t=${t}`);
    const frac = Number(dashMatch[1]) / Number(dashMatch[2]);
    assert.ok(frac >= 0.139 && frac <= 0.601, `loader fraction out of [0.14, 0.60] at t=${t}: ${frac}`);
  }

  // Periodic face reveal on long-running morphs (searching: 4.0s, waiting: 3.5s, writing: 5.0s)
  for (const [state, revealSampleTime] of [
    ['waiting', 4.2],
    ['searching', 4.7],
    ['writing', 5.7],
  ]) {
    const revealSvg = renderGrokMascotFrameSvg({
      id: `reveal_${state}`,
      body: 'blob',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      eyeStyle: 'happy',
      mouthStyle: 'smile',
      state,
      advanceSeconds: revealSampleTime,
      size: 88,
      seed: 5,
    });
    const parsed = parseSvgLayerBounds(revealSvg);
    assert.ok(parsed.eyeCount > 0, `expected periodic face reveal eyes on ${state} at t=${revealSampleTime}s`);
  }

  // isGrokMorphState covers every morph state in so
  const expectedMorphStates = [
    'thinking',
    'searching',
    'waiting',
    'orbit',
    'radar',
    'progress',
    'loading',
    'spawning',
    'dictating',
    'sending',
    'receiving',
    'uploading',
    'writing',
    'alerting',
    'bouncing',
    'powering-down',
  ];
  for (const s of expectedMorphStates) {
    assert.equal(isGrokMorphState(s), true, `expected ${s} to be a morph state`);
  }
  for (const s of ['idle', 'streaming', 'working', ...actionStates]) {
    assert.equal(isGrokMorphState(s), false, `expected ${s} to be a non-morph state`);
  }
});
