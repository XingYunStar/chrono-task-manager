import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');

test('every cached element id exists in index.html', () => {
  const ids = [...script.matchAll(/\$\('#([a-z0-9-]+)'\)/g)].map((match) => match[1]);
  assert.ok(ids.length > 20);
  for (const id of new Set(ids)) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少元素 #${id}`);
  }
});

test('every icon referenced by the interface has an SVG symbol', () => {
  const staticSymbols = [...html.matchAll(/<symbol id="i-([a-z0-9-]+)"/g)].map((match) => match[1]);
  const dynamicIcons = [...script.matchAll(/icon\('([a-z0-9-]+)'/g)].map((match) => match[1]);
  const symbols = new Set([...staticSymbols, ...dynamicIcons]);

  for (const name of new Set(dynamicIcons)) {
    assert.ok(symbols.has(name), `缺少图标 i-${name}`);
    assert.match(html, new RegExp(`id="i-${name}"`), `缺少图标 i-${name}`);
  }

  const usedSymbols = [...html.matchAll(/href="#i-([a-z0-9-]+)"/g)].map((match) => match[1]);
  for (const name of new Set(usedSymbols)) {
    assert.ok(symbols.has(name), `缺少图标 i-${name}`);
  }
});

test('the page loads local assets only', () => {
  assert.match(html, /<script src="\/theme\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.match(html, /<script src="\/app\.js" defer><\/script>/);
  assert.doesNotMatch(html, /<script[^>]+src="https?:/);
  assert.doesNotMatch(html, /<link[^>]+href="https?:/);
});

test('the light theme and theme switch are wired', () => {
  assert.match(script, /THEME_STORAGE_KEY/);
  assert.match(script, /'toggle-theme'/);
  assert.match(html, /data-action="toggle-theme"/);
  assert.match(html, /id="theme-toggle"/);
  const css = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');
  assert.match(css, /html\[data-theme="light"\]/);
  assert.match(css, /\.theme-icon-moon/);
});

test('the document has no duplicate ids', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, '存在重复的 HTML id');
});
