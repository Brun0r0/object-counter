'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const cv = require('../vendor/opencv.js');
const { whenReady } = require('../js/opencv-loader.js');
const { analyze } = require('../js/counter.js');
const { renderMatches, rectAroundMatch, review } = require('./matches.js');

before(() => whenReady(cv));

/** 40 matches in every direction, 18 of them heaped, on a textured table with reflections. */
function check(options, pick) {
  const { image, matches } = renderMatches(options);
  const example = matches.filter((m) => m.loose === pick.loose)[pick.index];
  const { candidates } = analyze(cv, image, [rectAroundMatch(example)]);
  const markers = candidates.filter((c) => c.score <= 1);
  const { looseFound, looseTotal, stray } = review(matches, markers);
  const summary = `${markers.length}/${matches.length}, loose ${looseFound}/${looseTotal}, stray ${stray}`;
  assert.equal(looseFound, looseTotal, summary);
  assert.equal(stray, 0, summary);
  assert.ok(Math.abs(markers.length - matches.length) <= 0.08 * matches.length, summary);
}

const LOOSE = { loose: true, index: 3 };
const HEAPED = { loose: false, index: 2 };
const LAMP = { dx: 12, dy: 16, depth: 0.68 }; // hard shadows, apart from their match
const COOL = { dx: 12, dy: 14, depth: 0.55, tint: [-0.08, 0, 0.1] };
const PALE = [216, 190, 140]; // sticks almost the colour of the table

for (const seed of [1, 2]) {
  test(`finds every loose match (seed ${seed})`, () => check({ seed }, LOOSE));
  test(`finds them when the example is in a heap (seed ${seed})`, () => check({ seed }, HEAPED));
  test(`finds pale matches (seed ${seed})`, () => check({ seed, stick: PALE }, LOOSE));
  for (const index of [3, 9]) {
    test(`does not count shadows (seed ${seed}, example ${index})`, () => check({ seed, cast: LAMP }, { loose: true, index }));
  }
  test(`does not count bluish shadows (seed ${seed})`, () => check({ seed, cast: COOL }, HEAPED));
  test(`tells pale matches from shadows (seed ${seed})`, () => check({ seed, stick: PALE, cast: LAMP }, LOOSE));
  test(`ignores spots with the colours of a match (seed ${seed})`, () => check({ seed, distractors: 12 }, LOOSE));
}
