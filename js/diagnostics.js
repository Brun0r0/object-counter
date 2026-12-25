import { analyze } from './engine.js';
import { parseLabels, summarize } from './evaluation.js';
import { loadPhoto, pixelsOf } from './photo.js';
import { Tally } from './tally.js';

const $ = (id) => document.getElementById(id);
const percent = (value) => `${(value * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
const decimal = (value) => value.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const seconds = (ms) => `${decimal(ms / 1000)} s`;

function table(headers, rows) {
  const element = document.createElement('table');
  const addRow = (cells, tag) => {
    const row = element.insertRow();
    for (const cell of cells) {
      const node = document.createElement(tag);
      node.textContent = cell;
      row.append(node);
    }
  };
  addRow(headers, 'th');
  rows.forEach((row) => addRow(row, 'td'));
  return element;
}

function updateInputs() {
  const photos = $('photos').files.length;
  $('photos-label').textContent = photos ? `Fotos escolhidas: ${photos}` : 'Escolher fotos';
  $('labels-label').textContent = $('labels').files[0]?.name || 'Escolher CSV';
  $('run').disabled = !photos || !$('labels').files.length;
}

async function evaluate(label, file) {
  const { canvas, scale } = await loadPhoto(file);
  const rect = Object.fromEntries(Object.entries(label.rect).map(([key, value]) => [key, value * scale]));
  const start = performance.now();
  const result = await analyze(pixelsOf(canvas), [rect]);
  return { ...label, counted: new Tally(result).total, ms: performance.now() - start };
}

async function run() {
  $('run').disabled = true;
  $('summary').replaceChildren();
  $('details').replaceChildren();
  try {
    const labels = parseLabels(await $('labels').files[0].text());
    const files = new Map([...$('photos').files].map((file) => [file.name, file]));
    const rows = [];
    const problems = [];
    for (const [i, label] of labels.entries()) {
      $('progress').textContent = `Avaliando ${i + 1} de ${labels.length}…`;
      if (!files.has(label.file)) {
        problems.push(label.file);
        continue;
      }
      try {
        rows.push(await evaluate(label, files.get(label.file)));
      } catch (error) {
        console.error(label.file, error);
        problems.push(label.file);
      }
    }
    $('progress').textContent = problems.length
      ? `Fotos avaliadas: ${rows.length}. Sem resultado: ${problems.join(', ')}.`
      : `Fotos avaliadas: ${rows.length}.`;
    if (!rows.length) return;
    $('summary').append(
      table(
        ['Dificuldade', 'Fotos', 'Erro médio', 'Erro %', 'Exatas', 'Até ±5%', 'Tempo'],
        summarize(rows).map((s) => [
          s.difficulty, s.photos, decimal(s.mae), percent(s.relativeMae), percent(s.exact), percent(s.within5), seconds(s.ms),
        ])
      )
    );
    $('details').append(
      table(
        ['Arquivo', 'Real', 'Contado', 'Diferença', 'Tempo'],
        rows.map((r) => [r.file, r.actual, r.counted, r.counted - r.actual, seconds(r.ms)])
      )
    );
  } catch (error) {
    $('progress').textContent = error.message;
  } finally {
    updateInputs();
  }
}

$('photos').addEventListener('change', updateInputs);
$('labels').addEventListener('change', updateInputs);
$('run').addEventListener('click', run);
updateInputs();
