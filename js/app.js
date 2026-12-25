import { analyze, warmUp } from './engine.js';
import { deleteCount, listCounts, saveCount } from './history.js';
import { exportMarkedPhoto } from './marked-photo.js';
import { PhotoView } from './photo-view.js';
import { loadPhoto, pixelsOf, toJpeg } from './photo.js';
import { DEFAULT_SENSITIVITY, Tally } from './tally.js';

const $ = (id) => document.getElementById(id);
const MAX_EXAMPLES = 3;
const MARK_HINT = 'Arraste um retângulo em volta de um objeto solto, sem encostar em outro. Amplie com dois dedos.';
const MIN_EXAMPLE_SIDE = 8; // image pixels

const WARNINGS = {
  exampleNotFound:
    'Não consegui separar o objeto do fundo nesse exemplo. Marque outro, com uma pequena folga em volta.',
  exampleTouching:
    'O exemplo encosta em outro objeto, e isso atrapalha medir o tamanho. Se houver um solto, marque-o como exemplo.',
  touching: 'Há objetos encostados: confira os pontos. Espalhar as peças antes da foto melhora o resultado.',
  touchingLong:
    'Objetos compridos encostados são difíceis de separar. Espalhe-os e tire outra foto, ou confira ponto por ponto.',
  busyBackground: 'O fundo tem muita textura e a contagem pode estar errada. Prefira um fundo liso.',
  lowContrast: 'Os objetos quase se confundem com o fundo. Um fundo de outra cor ajuda.',
  smallObject: 'Os objetos estão pequenos demais na foto. Chegue mais perto ou divida em mais fotos.',
};

let photo = null;
let examples = [];
let tally = null;
let saved = null; // history entry being viewed
let session = 0; // discards results of a photo that is no longer open

const view = new PhotoView($('photo'), { onTap: handleTap, onRect: handleRect });

// ---------- feedback ----------

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 3200);
}

function setBusy(text) {
  $('busy').hidden = !text;
  $('busy-text').textContent = text || '';
  for (const id of ['count', 'mark-undo']) $(id).disabled = Boolean(text) || !examples.length;
}

function showWarnings(codes) {
  $('warning').hidden = !codes.length;
  // Two at most: the photo needs the space, and the first ones matter most.
  $('warning').textContent = codes.slice(0, 2).map((code) => WARNINGS[code]).join(' ');
}

// ---------- screens ----------

function showScreen(name) {
  $('home').hidden = name !== 'home';
  $('editor').hidden = name !== 'editor';
}

function setStage(stage) {
  $('mark-controls').hidden = stage !== 'mark';
  $('result-controls').hidden = stage !== 'result';
  $('saved-controls').hidden = stage !== 'saved';
  $('markers-toggle').hidden = stage === 'mark';
  setMarkersHidden(false);
}

function goHome() {
  session++;
  photo = tally = saved = null;
  examples = [];
  showScreen('home');
  renderHistory();
}

function startMarking() {
  session++;
  tally = null;
  examples = [];
  showScreen('editor');
  setStage('mark');
  $('total').textContent = '';
  $('hint').textContent = MARK_HINT;
  showWarnings([]);
  setBusy('');
  view.show(photo, 'mark');
}

async function openFile(input) {
  const [file] = input.files;
  input.value = ''; // lets the same photo be chosen again
  if (!file) return;
  warmUp();
  try {
    ({ canvas: photo } = await loadPhoto(file));
  } catch {
    toast('Não foi possível abrir essa foto.');
    return;
  }
  startMarking();
}

// ---------- marking the example ----------

function handleRect(rect) {
  if (view.mode !== 'mark' || !$('busy').hidden) return;
  if (Math.min(rect.width, rect.height) < MIN_EXAMPLE_SIDE) {
    toast('Retângulo muito pequeno. Amplie com dois dedos e marque de novo.');
    return;
  }
  if (examples.length === MAX_EXAMPLES) {
    toast('São no máximo 3 exemplos. Apague um para marcar outro.');
    return;
  }
  examples.push(rect);
  renderExamples();
}

function renderExamples() {
  view.rects = examples;
  view.draw();
  showWarnings([]);
  setBusy('');
  $('hint').textContent = !examples.length
    ? MARK_HINT
    : examples.length < MAX_EXAMPLES
      ? 'Toque em Contar. Se os objetos variam de cor ou posição, marque mais um exemplo.'
      : 'Toque em Contar.';
}

async function count() {
  const current = session;
  showWarnings([]);
  setBusy('Contando…');
  let result;
  try {
    result = await analyze(pixelsOf(photo), examples);
  } catch (error) {
    console.error(error);
    if (current !== session) return;
    setBusy('');
    toast('A contagem falhou. Tente de novo.');
    return;
  }
  if (current !== session) return;
  setBusy('');
  if (!result.candidates.length) {
    showWarnings(result.warnings.length ? result.warnings : ['exampleNotFound']);
    return;
  }
  tally = new Tally(result);
  $('sensitivity').value = DEFAULT_SENSITIVITY;
  setStage('result');
  $('hint').textContent = 'Toque num ponto para remover ou num objeto para adicionar.';
  showWarnings(result.warnings);
  view.mode = 'view';
  view.rects = [];
  view.markerRadius = result.radius;
  view.resetZoom();
  renderTally();
}

// ---------- reviewing the count ----------

function renderTally() {
  view.markers = $('markers-toggle').getAttribute('aria-pressed') === 'true' ? [] : tally.markers;
  view.draw();
  $('total').textContent = tally.total;
  $('undo').disabled = !tally.corrections;
}

function setMarkersHidden(hidden) {
  $('markers-toggle').setAttribute('aria-pressed', String(hidden));
  $('markers-toggle').textContent = hidden ? 'Mostrar' : 'Ocultar';
}

function handleTap(point) {
  if (view.mode === 'mark') {
    if ($('busy').hidden) toast('Arraste o dedo para desenhar o retângulo.');
    return;
  }
  if (!tally) return;
  if (!view.markers.length && tally.total) {
    toast('Mostre os pontos para corrigir a contagem.');
    return;
  }
  // Easy to hit on tiny objects, yet never reaching past a big one's neighbour.
  const reach = Math.max(12 / view.scale, 0.8 * tally.radius);
  tally.toggle(point.x, point.y, reach);
  renderTally();
}

async function save() {
  const entry = {
    name: $('save-name').value.trim(),
    date: Date.now(),
    total: tally.total,
    corrections: tally.corrections,
    markers: tally.markers.map(({ x, y, kind }) => ({ x, y, kind })),
    radius: tally.radius,
    examples,
  };
  try {
    entry.photo = await toJpeg(photo);
    entry.thumbnail = await toJpeg(photo, 168, 0.8);
    await saveCount(entry);
    navigator.storage?.persist?.().catch(() => {});
  } catch (error) {
    console.error(error);
    toast('Não foi possível salvar. Verifique o espaço livre no aparelho.');
    return;
  }
  goHome();
  toast('Contagem salva.');
}

async function exportPhoto(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const source = saved || { markers: tally.markers, examples, radius: tally.radius, total: tally.total };
    await exportMarkedPhoto({ ...source, examples: source.examples || [], photo });
  } catch (error) {
    console.error(error);
    toast('Não foi possível gerar a imagem.');
  } finally {
    button.disabled = false;
  }
}

// ---------- history ----------

const formatDate = (time) =>
  new Date(time).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

let thumbnailUrls = [];
async function renderHistory() {
  let entries;
  try {
    entries = await listCounts();
  } catch (error) {
    console.error(error);
    $('history-empty').textContent = 'O histórico não está disponível neste navegador.';
    return;
  }
  thumbnailUrls.forEach((url) => URL.revokeObjectURL(url));
  thumbnailUrls = [];
  $('history-empty').hidden = entries.length > 0;
  $('history').replaceChildren(
    ...entries.map((entry) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      const image = document.createElement('img');
      const text = document.createElement('div');
      const name = document.createElement('strong');
      const details = document.createElement('small');
      const total = document.createElement('b');
      image.src = URL.createObjectURL(entry.thumbnail);
      thumbnailUrls.push(image.src);
      image.alt = '';
      name.textContent = entry.name || 'Sem nome';
      const fixes = entry.corrections === 1 ? '1 correção' : `${entry.corrections} correções`;
      details.textContent = `${formatDate(entry.date)}, ${fixes}`;
      total.textContent = entry.total;
      text.append(name, details);
      button.type = 'button';
      button.append(image, text, total);
      button.addEventListener('click', () => openSaved(entry));
      item.append(button);
      return item;
    })
  );
}

async function openSaved(entry) {
  try {
    ({ canvas: photo } = await loadPhoto(entry.photo));
  } catch {
    toast('Não foi possível abrir essa contagem.');
    return;
  }
  session++;
  saved = entry;
  tally = null;
  showScreen('editor');
  setStage('saved');
  setBusy('');
  showWarnings([]);
  $('total').textContent = entry.total;
  $('hint').textContent = entry.name || formatDate(entry.date);
  view.show(photo, 'view');
  view.markerRadius = entry.radius;
  view.markers = entry.markers;
  view.draw();
}

// ---------- wiring ----------

$('camera').addEventListener('change', (e) => openFile(e.target));
$('library').addEventListener('change', (e) => openFile(e.target));
$('back').addEventListener('click', () => {
  if (tally?.corrections && !confirm('Sair sem salvar? As correções serão perdidas.')) return;
  goHome();
});
$('mark-undo').addEventListener('click', () => {
  examples.pop();
  renderExamples();
});
$('count').addEventListener('click', count);
$('remark').addEventListener('click', () => {
  if (tally.corrections && !confirm('Marcar outro exemplo? As correções serão perdidas.')) return;
  startMarking();
});
$('undo').addEventListener('click', () => {
  tally.undo();
  renderTally();
});
$('sensitivity').addEventListener('input', (e) => {
  tally.sensitivity = Number(e.target.value);
  renderTally();
});
$('markers-toggle').addEventListener('click', () => {
  const hidden = $('markers-toggle').getAttribute('aria-pressed') !== 'true';
  setMarkersHidden(hidden);
  if (tally) renderTally();
  else {
    view.markers = hidden ? [] : saved.markers;
    view.draw();
  }
});
$('save').addEventListener('click', () => {
  $('save-name').value = '';
  $('save-dialog').returnValue = '';
  $('save-dialog').showModal();
});
$('save-dialog').addEventListener('close', () => {
  if ($('save-dialog').returnValue === 'save') save();
});
// Enter in the name field must save, not trigger the first (cancel) button.
$('save-name').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  $('save-dialog').close('save');
});
$('export').addEventListener('click', exportPhoto);
$('export-saved').addEventListener('click', exportPhoto);
$('delete').addEventListener('click', async () => {
  if (!confirm('Excluir esta contagem?')) return;
  await deleteCount(saved.id);
  goHome();
});

// Safari would otherwise zoom the whole page while the photo is pinched.
document.addEventListener('gesturestart', (e) => {
  if (!$('editor').hidden) e.preventDefault();
});

// ---------- offline and install ----------

async function prepareOffline() {
  const status = $('offline-status');
  if (!('serviceWorker' in navigator)) {
    status.textContent = 'Este navegador não permite usar o app sem internet.';
    return;
  }
  try {
    const registration = await navigator.serviceWorker.register('sw.js');
    const installing = registration.installing;
    if (installing && !registration.active) {
      await new Promise((resolve, reject) => {
        installing.addEventListener('statechange', () => {
          if (installing.state === 'activated') resolve();
          else if (installing.state === 'redundant') reject(new Error('install failed'));
        });
      });
    }
    await navigator.serviceWorker.ready;
    status.textContent = 'Pronto para usar sem internet.';
  } catch (error) {
    console.error(error);
    status.textContent = 'O uso sem internet ainda não está pronto. Abra o app de novo com conexão.';
  }
}

const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
const isInstalled = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
$('install-tip').hidden = !isIos || Boolean(isInstalled);

renderHistory();
prepareOffline();
