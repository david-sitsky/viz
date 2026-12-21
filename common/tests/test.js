// Playwright's test API, with CDN files (MapLibre, deck.gl, driver.js, Google
// Fonts) served from a disk cache. Every spec imports from here instead of
// '@playwright/test' (a test in common/tests/cdn_cache.spec.js checks this).
//
// Why: each test opens a fresh browser context, so under a fully parallel run
// (14 workers) every test downloaded deck.gl (~2 MB) and MapLibre again, and now
// and then a page stayed on "Initializing..." past its timeout while waiting for
// them. Each file is now downloaded once and refreshed after MAX_AGE_MS, so
// version ranges such as deck.gl@9 still pick up new releases. If the network
// fails, a stale copy is used, so the suite also runs offline once warmed.

const base = require('@playwright/test');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CACHE_DIR = process.env.VIZ_CDN_CACHE_DIR || path.resolve(__dirname, '../../node_modules/.cache/viz-cdn');
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const CDN_URL = /^https:\/\/(unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;
const KEPT_HEADERS = ['content-type', 'access-control-allow-origin', 'cross-origin-resource-policy'];

function cachePaths(url) {
  const key = crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
  return { body: path.join(CACHE_DIR, key), meta: path.join(CACHE_DIR, `${key}.json`) };
}

function readCached(url) {
  const p = cachePaths(url);
  try {
    const meta = JSON.parse(fs.readFileSync(p.meta, 'utf-8'));
    if (meta.url !== url) return null;
    return { ...meta, body: fs.readFileSync(p.body) };
  } catch {
    return null;
  }
}

// Written to temporary files and renamed, so parallel workers never read a
// half-written copy.
function writeCached(url, headers, body) {
  const p = cachePaths(url);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(p.body + tmp, body);
  fs.writeFileSync(p.meta + tmp, JSON.stringify({ url, headers, savedAt: Date.now() }));
  fs.renameSync(p.body + tmp, p.body);
  fs.renameSync(p.meta + tmp, p.meta);
}

async function serveFromCache(route) {
  const url = route.request().url();
  const cached = readCached(url);
  const fulfillCached = () => route.fulfill({ status: 200, headers: cached.headers, body: cached.body });
  if (cached && Date.now() - cached.savedAt < MAX_AGE_MS) return fulfillCached();

  let response;
  try {
    response = await route.fetch();
  } catch (e) {
    if (cached) return fulfillCached(); // offline: a stale copy beats a failed test
    return route.abort();
  }
  if (response.status() === 200) {
    const all = response.headers();
    const headers = {};
    for (const h of KEPT_HEADERS) if (all[h]) headers[h] = all[h];
    writeCached(url, headers, await response.body());
  }
  return route.fulfill({ response });
}

const test = base.test.extend({
  context: async ({ context }, use) => {
    await context.route(CDN_URL, serveFromCache);
    await use(context);
  },
});

module.exports = { ...base, test, CDN_URL, CACHE_DIR, serveFromCache };
