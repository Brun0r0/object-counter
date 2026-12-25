import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLabels, summarize } from '../js/evaluation.js';

const HEADER = 'arquivo,tipo,dificuldade,contagem_real,exemplar_x,exemplar_y,exemplar_largura,exemplar_altura';

test('reads labels with comma or semicolon', () => {
  const text = `${HEADER}\r\na.jpg,parafuso,facil,42,512,300,64,40\r\n`;
  const expected = [
    { file: 'a.jpg', type: 'parafuso', difficulty: 'facil', actual: 42, rect: { x: 512, y: 300, width: 64, height: 40 } },
  ];
  assert.deepEqual(parseLabels(text), expected);
  assert.deepEqual(parseLabels(`\uFEFF${text.replaceAll(',', ';')}`), expected);
});

test('rejects missing columns and bad numbers', () => {
  assert.throws(() => parseLabels('arquivo,tipo\na,b'), /contagem_real/);
  assert.throws(() => parseLabels(`${HEADER}\na.jpg,p,facil,x,1,1,1,1`), /Linha 2/);
});

test('summarizes by difficulty', () => {
  const [easy] = summarize([
    { difficulty: 'facil', actual: 100, counted: 100, ms: 100 },
    { difficulty: 'facil', actual: 100, counted: 96, ms: 300 },
  ]);
  assert.deepEqual(easy, {
    difficulty: 'facil', photos: 2, mae: 2, relativeMae: 0.02, exact: 0.5, within5: 1, ms: 200,
  });
});
