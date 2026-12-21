// The test wrapper in common/tests/test.js serves CDN files from a disk cache.
const { test, expect, CDN_URL, CACHE_DIR } = require('./test');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '../..');

test('every spec uses the CDN-caching test wrapper instead of @playwright/test directly', () => {
  const specs = [];
  for (const dir of fs.readdirSync(REPO)) {
    const tests = path.join(REPO, dir, 'tests');
    if (dir === 'node_modules' || !fs.existsSync(tests)) continue;
    for (const f of fs.readdirSync(tests)) if (f.endsWith('.spec.js')) specs.push(path.join(dir, 'tests', f));
  }
  expect(specs.length).toBeGreaterThan(20);
  const direct = specs.filter((f) => fs.readFileSync(path.join(REPO, f), 'utf-8').includes("require('@playwright" + "/test')"));
  expect(direct).toEqual([]);
});

test('every CDN the apps load is served from the cache', () => {
  const urls = new Set();
  for (const dir of fs.readdirSync(REPO)) {
    const html = path.join(REPO, dir, 'index.html');
    if (!fs.existsSync(html)) continue;
    for (const m of fs.readFileSync(html, 'utf-8').matchAll(/(?:src|href)="(https:\/\/[^"]+)"/g)) urls.add(m[1]);
  }
  const scriptsAndStyles = [...urls].filter((u) => /\.(js|css)(\?|$)|fonts\.googleapis/.test(u));
  expect(scriptsAndStyles.length).toBeGreaterThan(0);
  expect(scriptsAndStyles.filter((u) => !CDN_URL.test(u))).toEqual([]);
});

test('a cached CDN file is served from disk without a network request', async ({ page }) => {
  const url = `https://unpkg.com/viz-cache-probe@0.0.0/probe-${process.pid}-${Date.now()}.js`;
  const key = crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
  const body = path.join(CACHE_DIR, key);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(body, 'window.__probe = 42;');
  fs.writeFileSync(`${body}.json`, JSON.stringify({ url, headers: { 'content-type': 'application/javascript' }, savedAt: Date.now() }));
  try {
    // The package does not exist, so 42 can only have come from the cache.
    await page.setContent(`<script src="${url}"></script>`);
    expect(await page.evaluate(() => window.__probe)).toBe(42);
  } finally {
    fs.rmSync(body, { force: true });
    fs.rmSync(`${body}.json`, { force: true });
  }
});
