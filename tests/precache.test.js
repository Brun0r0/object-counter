'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the service worker stores every file the app is made of', () => {
  const root = path.join(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const listed = [...source.matchAll(/^\s+'([^']+)',$/gm)].map((m) => m[1]).concat('vendor/opencv.js');
  const shipped = ['css', 'icons', 'js', 'vendor']
    .flatMap((dir) => fs.readdirSync(path.join(root, dir)).map((file) => `${dir}/${file}`))
    .filter((file) => !file.endsWith('LICENSE'))
    .concat(['./', 'index.html', 'diagnostics.html', 'manifest.webmanifest']);
  assert.deepEqual(listed.sort(), shipped.sort());
});
