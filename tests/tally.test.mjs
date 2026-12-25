import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Tally } from '../js/tally.js';

const candidate = (id, x, score = 0.2, estimated = false) => ({ id, x, y: 100, score, estimated });
const create = () =>
  new Tally({ radius: 20, candidates: [candidate(0, 100), candidate(1, 200), candidate(2, 300, 1.5), candidate(3, 400, 9)] });

test('sensitivity decides which candidates count', () => {
  const tally = create();
  assert.equal(tally.total, 2);
  tally.sensitivity = 100;
  assert.equal(tally.total, 3);
  tally.sensitivity = 0;
  assert.equal(tally.total, 2);
});

test('tapping removes a marker, adds one, and undo reverts both', () => {
  const tally = create();
  assert.equal(tally.toggle(105, 100, 16), 'removed');
  assert.equal(tally.total, 1);
  assert.equal(tally.toggle(600, 100, 16), 'added');
  assert.equal(tally.total, 2);
  assert.equal(tally.toggle(600, 104, 16), 'removed');
  assert.equal(tally.total, 1);
  assert.equal(tally.corrections, 3);
  tally.undo();
  tally.undo();
  tally.undo();
  assert.equal(tally.total, 2);
});

test('corrections survive sensitivity changes without double counting', () => {
  const tally = create();
  tally.toggle(100, 100, 16);
  tally.toggle(303, 100, 16);
  assert.equal(tally.total, 2);
  tally.sensitivity = 100;
  assert.equal(tally.total, 2);
});
