/** Parsing and metrics for measuring accuracy against hand-counted photos. */
const COLUMNS = [
  'arquivo', 'tipo', 'dificuldade', 'contagem_real',
  'exemplar_x', 'exemplar_y', 'exemplar_largura', 'exemplar_altura',
];

/** Accepts comma or semicolon separators (spreadsheets in Portuguese use the latter). */
export function parseLabels(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) throw new Error('O CSV está vazio.');
  const separator = lines[0].includes(';') ? ';' : ',';
  const header = lines[0].split(separator).map((cell) => cell.trim());
  const missing = COLUMNS.filter((column) => !header.includes(column));
  if (missing.length) throw new Error(`Faltam colunas no CSV: ${missing.join(', ')}.`);
  return lines.slice(1).map((line, i) => {
    const cells = line.split(separator).map((cell) => cell.trim());
    const get = (column) => cells[header.indexOf(column)] ?? '';
    const number = (column) => {
      const value = Number(get(column));
      if (get(column) === '' || !Number.isFinite(value)) {
        throw new Error(`Linha ${i + 2} do CSV: valor inválido em ${column}.`);
      }
      return value;
    };
    return {
      file: get('arquivo'),
      type: get('tipo'),
      difficulty: get('dificuldade'),
      actual: number('contagem_real'),
      rect: {
        x: number('exemplar_x'),
        y: number('exemplar_y'),
        width: number('exemplar_largura'),
        height: number('exemplar_altura'),
      },
    };
  });
}

/** Metrics per difficulty. `rows`: { difficulty, actual, counted, ms } */
export function summarize(rows) {
  const groups = new Map();
  for (const row of rows) groups.set(row.difficulty, [...(groups.get(row.difficulty) || []), row]);
  return [...groups].map(([difficulty, group]) => {
    const mean = (pick) => group.reduce((sum, row) => sum + pick(row), 0) / group.length;
    const error = (row) => Math.abs(row.counted - row.actual);
    const mae = mean(error);
    return {
      difficulty,
      photos: group.length,
      mae,
      relativeMae: mae / Math.max(1, mean((row) => row.actual)),
      exact: mean((row) => Number(error(row) === 0)),
      within5: mean((row) => Number(error(row) <= 0.05 * row.actual)),
      ms: mean((row) => row.ms),
    };
  });
}
