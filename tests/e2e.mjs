/*
 * Drives the real app in Chromium with an iPhone-sized touch screen, under a
 * sub-path like GitHub Pages: count, correct, save, reopen, then all of it again
 * with the server down. Set SCREENSHOTS=<dir> to keep pictures of each screen.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const { render, scatter, rectAround } = require('./scenes.js');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE = '/object-counter/';
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const file = path.startsWith(BASE) && normalize(path.slice(BASE.length) || 'index.html');
  try {
    if (!file || file.startsWith('..')) throw new Error('outside the app');
    const body = await readFile(join(ROOT, file));
    response.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, resolve));
const url = `http://localhost:${server.address().port}${BASE}`;

const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['iPhone 13'], locale: 'pt-BR' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
page.on('dialog', (dialog) => dialog.accept());
const shot = (name) => process.env.SCREENSHOTS && page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}.png`) });
const total = async () => Number(await page.textContent('#total'));

const objects = scatter({ shape: 'screw', count: 60, color: [92, 96, 104] });
objects.push({ shape: 'screw', color: [165, 60, 50], x: 1135, y: 800, angle: 0.4 }); // odd one out
const scene = render({ background: [226, 222, 214], gradient: 0.25, objects });

async function makePhoto() {
  const base64 = await page.evaluate(({ bytes, width, height }) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const data = Uint8ClampedArray.from(atob(bytes), (c) => c.charCodeAt(0));
    canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
    return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, { bytes: Buffer.from(scene.data).toString('base64'), width: scene.width, height: scene.height });
  return { name: 'screws.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(base64, 'base64') };
}

/** Screen position of an image point while the photo is not zoomed. */
async function toScreen({ x, y }) {
  const box = await page.locator('#photo').boundingBox();
  const scale = Math.min(box.width / scene.width, box.height / scene.height);
  return {
    x: box.x + box.width / 2 + (x - scene.width / 2) * scale,
    y: box.y + box.height / 2 + (y - scene.height / 2) * scale,
  };
}

const touch = await context.newCDPSession(page);
const send = (type, points) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: points });

async function dragAround(object) {
  const rect = rectAround(object);
  const from = await toScreen(rect);
  const to = await toScreen({ x: rect.x + rect.width, y: rect.y + rect.height });
  await send('touchStart', [from]);
  await send('touchMove', [{ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }]);
  await send('touchMove', [to]);
  await send('touchEnd', []);
}

async function tap(point) {
  const { x, y } = await toScreen(point);
  await page.touchscreen.tap(x, y);
}

async function countPhoto(photo) {
  await page.setInputFiles('#library', photo);
  await page.waitForSelector('#mark-controls:visible');
  assert.ok(await page.isDisabled('#count'));
  await dragAround(objects[24]);
  await page.waitForSelector('#count:enabled');
  await shot('mark');
  const start = Date.now();
  await page.click('#count');
  await page.waitForSelector('#result-controls:visible', { timeout: 60000 });
  console.log(`count took ${Date.now() - start} ms`);
}

try {
  await page.goto(url);
  await page.waitForSelector('#offline-status:has-text("Pronto")', { timeout: 60000 });
  await shot('home');
  const photo = await makePhoto();

  await countPhoto(photo);
  assert.equal(await total(), 60);
  assert.ok(await page.isHidden('#warning'));
  await shot('result');

  await tap(objects[0]);
  assert.equal(await total(), 59);
  await tap(objects[60]);
  assert.equal(await total(), 60);
  await page.click('#undo');
  assert.equal(await total(), 59);
  await tap(objects[60]);

  // Pinching must zoom without changing the count.
  const middle = await toScreen({ x: 600, y: 450 });
  await send('touchStart', [{ x: middle.x - 30, y: middle.y, id: 0 }, { x: middle.x + 30, y: middle.y, id: 1 }]);
  await send('touchMove', [{ x: middle.x - 120, y: middle.y, id: 0 }, { x: middle.x + 120, y: middle.y, id: 1 }]);
  await send('touchEnd', []);
  assert.equal(await total(), 60);
  await shot('zoomed');

  const [picture] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  assert.match(picture.suggestedFilename(), /^contagem-.*\.jpg$/);
  if (process.env.SCREENSHOTS) await picture.saveAs(join(process.env.SCREENSHOTS, 'export.jpg'));
  assert.ok((await readFile(await picture.path())).length > 50000);

  await page.click('#save');
  await page.fill('#save-name', 'Parafusos M6');
  await shot('save');
  await page.press('#save-name', 'Enter');
  await page.waitForSelector('#history li');
  assert.match(await page.textContent('#history li'), /Parafusos M6.*2 correções.*60/);

  // Offline from here on.
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await page.reload();
  await page.waitForSelector('#history li');
  await shot('history');
  await countPhoto(photo);
  assert.equal(await total(), 60);
  await page.click('#back');

  await page.click('#history button');
  await page.waitForSelector('#saved-controls:visible');
  assert.equal(await total(), 60);
  await shot('saved');
  await Promise.all([page.waitForEvent('download'), page.click('#export-saved')]);
  await page.click('#delete');
  await page.waitForSelector('#history-empty:visible');

  await page.goto(`${url}diagnostics.html`);
  const { x, y, width, height } = rectAround(objects[24]);
  const csv = `arquivo,tipo,dificuldade,contagem_real,exemplar_x,exemplar_y,exemplar_largura,exemplar_altura
screws.jpg,parafuso,facil,60,${x},${y},${width},${height}`;
  await page.setInputFiles('#photos', photo);
  await page.setInputFiles('#labels', { name: 'labels.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.click('#run');
  await page.waitForSelector('#details table', { timeout: 60000 });
  assert.match(await page.textContent('#summary'), /facil100%100%100%/);
  await shot('diagnostics');

  assert.deepEqual(errors, []);
  console.log('e2e passed');
} finally {
  await browser.close();
  server.close();
}
