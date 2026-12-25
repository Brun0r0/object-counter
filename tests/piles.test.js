'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const cv = require('../vendor/opencv.js');
const { whenReady } = require('../js/opencv-loader.js');
const { analyze } = require('../js/counter.js');
const { renderPile, rectAroundPiece, matchMarkers } = require('./piles.js');

before(() => whenReady(cv));

const WHITE = [228, 226, 220];
const WOOD = [120, 84, 56];
const DARK = [48, 50, 56];
const SWEET = { kind: 'candy', count: 30, color: [205, 160, 60], background: WOOD };
const BONBON = { kind: 'bonbon', count: 30, color: [176, 38, 44], background: WHITE };
const SPOON = { kind: 'spoon', count: 18, color: [222, 224, 226], background: [176, 134, 92], shine: 0.25 };
const STICK = { kind: 'stick', count: 18, color: [215, 185, 130], background: DARK, shine: 0.1 };

/** `error` is the accepted miscount; `marked` the share of pieces with exactly one marker. */
function check(options, exampleIndex, { error, marked }) {
  const { image, objects } = renderPile(options);
  const example = objects.at(exampleIndex);
  const result = analyze(cv, image, [rectAroundPiece(example)]);
  const markers = result.candidates.filter((c) => c.score <= 1);
  const { single } = matchMarkers(objects, markers);
  const summary = `${markers.length} counted, ${objects.length} real, ${single} marked once`;
  assert.ok(Math.abs(markers.length - objects.length) <= error * objects.length, summary);
  assert.ok(single >= marked * objects.length, summary);
  return result;
}

for (const seed of [1, 2]) {
  // The example is surrounded by neighbours a few pixels away.
  for (const options of [SWEET, BONBON, SPOON, STICK]) {
    test(`counts close ${options.kind}s exactly (seed ${seed})`, () => {
      check({ ...options, seed, gap: 5 }, 4, { error: 0, marked: 0.85 });
    });
  }
  for (const [options, marked] of [[SWEET, 0.9], [BONBON, 0.95], [SPOON, 0.7], [STICK, 0.9]]) {
    test(`separates touching ${options.kind}s from a loose example (seed ${seed})`, () => {
      check({ ...options, seed, loose: 2 }, -1, { error: 0.07, marked });
    });
  }
}

test('copes with a touching example and says so', () => {
  const { warnings } = check({ ...BONBON, seed: 1 }, 4, { error: 0.07, marked: 0.9 });
  assert.ok(warnings.includes('exampleTouching'));
});

test('suggests spreading long objects that touch', () => {
  const { warnings } = check({ ...SPOON, seed: 1, loose: 2 }, -1, { error: 0.07, marked: 0.7 });
  assert.ok(warnings.includes('touchingLong'));
});
