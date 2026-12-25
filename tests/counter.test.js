'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const cv = require('../vendor/opencv.js');
const { whenReady } = require('../js/opencv-loader.js');
const { analyze } = require('../js/counter.js');
const { render, scatter, rectAround } = require('./scenes.js');

before(() => whenReady(cv));

const WHITE = [232, 230, 226];
const WOOD = [176, 134, 92];
const accepted = (result) => result.candidates.filter((c) => c.score <= 1);

/** Checks the total and that every object has exactly one marker on it. */
function assertFound(result, objects, tolerance = 14) {
  const found = accepted(result);
  assert.equal(found.length, objects.length);
  for (const o of objects) {
    const near = found.filter((c) => Math.hypot(c.x - o.x, c.y - o.y) < tolerance);
    assert.equal(near.length, 1, `object at ${Math.round(o.x)},${Math.round(o.y)}`);
  }
}

const EASY = [
  ['dark discs on white', 'disc', [60, 62, 70], WHITE, 0],
  ['light discs on dark', 'disc', [225, 225, 220], [45, 48, 52], 0],
  ['red discs on wood under uneven light', 'disc', [190, 40, 45], WOOD, 0.45],
  ['steel screws on white under uneven light', 'screw', [120, 124, 130], WHITE, 0.4],
  ['thin sticks on dark', 'stick', [215, 185, 130], [40, 44, 60], 0.2],
  ['washers on white', 'washer', [140, 142, 146], WHITE, 0.2],
  ['green discs as bright as the background', 'disc', [90, 170, 90], [150, 150, 150], 0],
];
for (const [name, shape, color, background, gradient] of EASY) {
  test(`counts ${name}`, () => {
    const objects = scatter({ shape, count: 64, color });
    const result = analyze(cv, render({ background, gradient, objects }), [rectAround(objects[23])]);
    assertFound(result, objects);
    assert.deepEqual(result.warnings, []);
  });
}

test('tolerates loose and tight rectangles', () => {
  const objects = scatter({ shape: 'screw', count: 40, color: [70, 70, 80] });
  const image = render({ background: WHITE, objects });
  for (const margin of [-3, 0, 14]) {
    assertFound(analyze(cv, image, [rectAround(objects[12], margin)]), objects);
  }
});

test('ignores objects of another colour, size or shape', () => {
  const wanted = scatter({ shape: 'disc', count: 20, color: [40, 80, 190] });
  const others = [
    ...scatter({ shape: 'disc', count: 10, color: [200, 50, 40] }).map((o) => ({ ...o, y: o.y + 330 })),
    ...scatter({ shape: 'disc', count: 10, color: [40, 80, 190], scale: 0.45 }).map((o) => ({ ...o, y: o.y + 450 })),
    ...scatter({ shape: 'stick', count: 10, color: [40, 80, 190] }).map((o) => ({ ...o, y: o.y + 570 })),
  ];
  const image = render({ background: WHITE, objects: [...wanted, ...others] });
  assertFound(analyze(cv, image, [rectAround(wanted[5])]), wanted);
});

test('a second example includes another colour', () => {
  const objects = scatter({ shape: 'disc', count: 40, color: (i) => (i % 2 ? [200, 50, 40] : [40, 80, 190]) });
  const image = render({ background: WHITE, objects });
  assert.equal(accepted(analyze(cv, image, [rectAround(objects[4])])).length, 20);
  assertFound(analyze(cv, image, [rectAround(objects[4]), rectAround(objects[5])]), objects);
});

test('separates touching discs', () => {
  const color = [60, 62, 70];
  const objects = scatter({ shape: 'disc', count: 20, color });
  for (const [x, y] of [[100, 400], [300, 400], [500, 400], [100, 560], [300, 560]]) {
    objects.push({ shape: 'disc', color, x, y }, { shape: 'disc', color, x: x + 50, y });
    objects.push({ shape: 'disc', color, x: x + 25, y: y + 44 });
  }
  assertFound(analyze(cv, render({ background: WHITE, objects }), [rectAround(objects[3])]), objects);
});

test('estimates blobs that cannot be split and warns about them', () => {
  const color = [215, 185, 130];
  const objects = scatter({ shape: 'stick', count: 10, color }).map((o) => ({ ...o, angle: 0, scale: 1 }));
  for (let i = 0; i < 6; i++) objects.push({ shape: 'stick', color, x: 500, y: 400 + i * 14 });
  const result = analyze(cv, render({ background: [40, 44, 60], objects }), [rectAround(objects[2])]);
  assert.equal(accepted(result).length, 16);
  assert.equal(accepted(result).filter((c) => c.estimated).length, 6);
  assert.ok(result.warnings.includes('touching'));
});

test('reports when the rectangle holds no object', () => {
  const objects = scatter({ shape: 'disc', count: 10, color: [60, 62, 70] });
  const image = render({ background: WHITE, objects });
  const result = analyze(cv, image, [{ x: 600, y: 600, width: 60, height: 60 }]);
  assert.deepEqual(result, { candidates: [], radius: 0, warnings: ['exampleNotFound'] });
});

test('warns about a busy background', () => {
  const objects = scatter({ shape: 'disc', count: 30, color: [60, 62, 70] });
  const image = render({ background: [170, 165, 160], noise: 330, objects });
  const { warnings } = analyze(cv, image, [rectAround(objects[3])]);
  assert.ok(warnings.includes('busyBackground'), String(warnings));
});

test('does not leak WebAssembly memory', () => {
  const objects = scatter({ shape: 'disc', count: 64, color: [60, 62, 70] });
  const image = render({ background: WHITE, objects });
  const run = () => analyze(cv, image, [rectAround(objects[3])]);
  for (let i = 0; i < 3; i++) run();
  const before = cv.HEAPU8.length;
  for (let i = 0; i < 12; i++) run();
  assert.equal(cv.HEAPU8.length, before);
});
