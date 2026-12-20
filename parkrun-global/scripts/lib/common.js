// Shared helpers for the parkrun-global data pipeline.
//
// Layout produced by these scripts:
//   parkrun-global/data/<country-slug>/events_catalog.json   (catalog of Saturday 5k events)
//   parkrun-global/data/<country-slug>/events/<eventname>.csv  (per-event history)
//   parkrun-global/data/<country-slug>/raw_events.csv        (consolidated, written by build_blob.py)
//   parkrun-global/data/parkrun.bin + metadata.json          (combined blob, written by build_blob.py)

const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT_DIR = path.resolve(__dirname, '../..');
// Overridable so tests can exercise catalog logic against a temporary directory.
const DATA_DIR = process.env.PARKRUN_GLOBAL_DATA_DIR || path.join(ROOT_DIR, 'data');
const COUNTRIES_FILE = path.join(ROOT_DIR, 'scripts', 'countries.json');
const EVENTS_JSON_URL = 'https://images.parkrun.com/events.json';

const CSV_HEADER =
  'event_number,date,finishers,volunteers\n';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// -----------------------------------------------------------------------------
// CLI helpers
// -----------------------------------------------------------------------------

function makeArgs(argv = process.argv.slice(2)) {
  const get = (flag, def) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] !== undefined ? argv[idx + 1] : def;
  };
  const has = (flag) => argv.includes(flag);
  const posInt = (flag, def) => {
    const v = parseInt(get(flag, String(def)), 10);
    if (!Number.isInteger(v) || v < 0) throw new Error(`${flag} must be a non-negative integer`);
    return v;
  };
  return { get, has, posInt };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// Countries and paths
// -----------------------------------------------------------------------------

function loadCountries() {
  return JSON.parse(fs.readFileSync(COUNTRIES_FILE, 'utf-8'));
}

function getCountry(slug) {
  const c = loadCountries().find((x) => x.slug === slug);
  if (!c) {
    const valid = loadCountries().map((x) => x.slug).join(', ');
    throw new Error(`Unknown country "${slug}". Valid: ${valid}`);
  }
  return c;
}

function countryPaths(slug) {
  const dir = path.join(DATA_DIR, slug);
  return {
    dir,
    eventsDir: path.join(dir, 'events'),
    catalogFile: path.join(dir, 'events_catalog.json'),
  };
}

function loadCatalog(slug) {
  const { catalogFile } = countryPaths(slug);
  if (!fs.existsSync(catalogFile)) return [];
  const data = JSON.parse(fs.readFileSync(catalogFile, 'utf-8'));
  if (!Array.isArray(data)) throw new Error(`${catalogFile} is not an array`);
  return data;
}

function saveCatalog(slug, catalog) {
  const { dir, catalogFile } = countryPaths(slug);
  fs.mkdirSync(dir, { recursive: true });
  catalog.sort((a, b) => a.id - b.id);
  fs.writeFileSync(catalogFile, JSON.stringify(catalog, null, 2) + '\n');
}

// Saturday 5k events only (no 2k junior events).
function isSaturdayEvent(eventname, seriesid) {
  if (seriesid !== undefined && seriesid !== null && seriesid !== 1) return false;
  return typeof eventname === 'string' && !/juniors/i.test(eventname);
}

// -----------------------------------------------------------------------------
// HTTP
// -----------------------------------------------------------------------------

function httpGet(url, { timeout = 30000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0', ...headers }, timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpGet(new URL(res.headers.location, url).toString(), { timeout, headers }));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout fetching ${url}`)));
    req.on('error', reject);
  });
}

async function fetchLiveEventsJson() {
  const body = await httpGet(EVENTS_JSON_URL, { timeout: 20000 });
  const parsed = JSON.parse(body);
  if (!parsed || !parsed.events || !Array.isArray(parsed.events.features) || parsed.events.features.length === 0) {
    throw new Error('events.json is empty or malformed');
  }
  return parsed;
}

// Thrown by waitForSlot() once the scheduler has been stopped.
const RUN_STOPPED = 'Run stopped';

// -----------------------------------------------------------------------------
// Shared request scheduler: all workers share one request interval and one
// WAF cooldown, so concurrency never increases the request rate.
// -----------------------------------------------------------------------------

// The interval adapts: every WAF block makes requests 1.5x slower (up to maxDelayMs)
// and every 20 successes make them 10% faster again (down to delayMs), so a run
// settles just under parkrun's limit instead of repeatedly bursting into it.
// Blocks reported while a cooldown is already running (requests that were in
// flight) do not escalate it; consecutive blocks double it (60s, 120s, ... 300s).
function createRequestScheduler(delayMs, opts = {}) {
  const {
    maxDelayMs = 15000,
    baseCooldownMs = 60000,
    maxCooldownMs = 300000,
    jitterMs = 400,
    now = () => Date.now(),
    sleepFn = sleep,
  } = opts;
  let interval = delayMs;
  let nextRequestAt = 0;
  let blockedUntil = 0;
  let strikes = 0;
  let successes = 0;
  let stopped = false;
  return {
    async waitForSlot() {
      while (true) {
        if (stopped) throw new Error(RUN_STOPPED);
        const waitMs = Math.max(nextRequestAt, blockedUntil) - now();
        if (waitMs > 0) {
          // Sleep in short steps so stop() is noticed during a long cooldown.
          await sleepFn(Math.min(waitMs, 5000));
          continue;
        }
        nextRequestAt = now() + interval + Math.floor(Math.random() * jitterMs);
        return;
      }
    },
    onSuccess() {
      strikes = 0;
      successes++;
      if (successes % 20 === 0) interval = Math.max(delayMs, Math.round(interval * 0.9));
    },
    // Returns the cooldown (ms) now in force.
    onBlocked() {
      const t = now();
      if (t < blockedUntil) return blockedUntil - t;
      strikes++;
      interval = Math.min(maxDelayMs, Math.round(interval * 1.5));
      const ms = Math.min(maxCooldownMs, baseCooldownMs * Math.pow(2, strikes - 1));
      blockedUntil = t + ms;
      return ms;
    },
    cooldown(ms) {
      blockedUntil = Math.max(blockedUntil, now() + ms);
    },
    // Makes every waiting and future waitForSlot() throw RUN_STOPPED.
    stop() { stopped = true; },
    get stopped() { return stopped; },
    get interval() { return interval; },
    get strikes() { return strikes; },
  };
}

// -----------------------------------------------------------------------------
// CSV helpers
// -----------------------------------------------------------------------------

function ensureCsvExists(csvPath) {
  fs.mkdirSync(path.dirname(csvPath), { recursive: true });
  if (!fs.existsSync(csvPath) || fs.statSync(csvPath).size === 0) {
    fs.writeFileSync(csvPath, CSV_HEADER);
  }
}

function getLatestEventInCsv(csvPath) {
  if (!fs.existsSync(csvPath)) return null;
  const content = fs.readFileSync(csvPath, 'utf-8').trim();
  if (!content) return null;
  const lines = content.split(/\r?\n/);
  if (lines.length <= 1) return null;
  const parts = lines[lines.length - 1].split(',');
  return { event_number: parseInt(parts[0], 10), date: parts[1] };
}

// All parkrun country sites render event-history dates as DD/MM/YYYY
// (verified for every live domain, including .us and .jp).
function parseDateDDMMYYYY(str) {
  const parts = String(str).split('/');
  if (parts.length === 3) {
    return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
  }
  return str;
}

// Accepts 'YYYY-MM-DD' or 'DD/MM/YYYY' (parkrun's format on every country site,
// including parkrun.us) and returns 'YYYY-MM-DD', or '' if it is not a real date.
function normalizeRunDate(str) {
  const s = String(str || '').trim();
  let y, m, d;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (match) [, y, m, d] = match;
  else if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) [, d, m, y] = match;
  else return '';
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso) return '';
  return iso;
}

function rowToCsvLine(r) {
  return [
    r.event_number,
    normalizeRunDate(r.date) || parseDateDDMMYYYY(r.date),
    r.finishers,
    r.volunteers
  ].join(',');
}

// -----------------------------------------------------------------------------
// Dates
// -----------------------------------------------------------------------------

// Most recent Saturday (inclusive of today) in the given IANA time zone.
function getLatestSaturday(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const p = {};
  for (const part of parts) p[part.type] = part.value;
  const date = new Date(`${p.year}-${p.month}-${p.day}T00:00:00Z`);
  const diffDays = (date.getUTCDay() + 1) % 7;
  date.setUTCDate(date.getUTCDate() - diffDays);
  return date.toISOString().slice(0, 10);
}

// -----------------------------------------------------------------------------
// Catalog sync against the live events.json
// -----------------------------------------------------------------------------

function catalogEntryFromFeature(f, status = 'active') {
  const p = f.properties;
  const coords = f.geometry && f.geometry.coordinates;
  return {
    id: f.id,
    eventname: p.eventname,
    longName: p.EventLongName || p.eventname,
    shortName: p.EventShortName || p.eventname,
    location: p.EventLocation || '',
    seriesid: 1,
    lon: coords ? coords[0] : null,
    lat: coords ? coords[1] : null,
    status,
  };
}

/**
 * Merge the live events.json into a country's catalog:
 *  - new Saturday events are added (status active)
 *  - renamed events (same parkrun id) take the new name / details
 *  - events no longer listed are marked closed (closedDate = last CSV date)
 *  - previously closed events that reappear are re-activated
 * Returns { catalog, added, closed, reopened, renamed }.
 */
function mergeLiveEvents(country, catalog, master, log = console.log) {
  const { eventsDir } = countryPaths(country.slug);
  const live = master.events.features.filter(
    (f) => f.properties && f.properties.countrycode === country.code &&
      isSaturdayEvent(f.properties.eventname, f.properties.seriesid)
  );

  const byId = new Map(catalog.map((e) => [e.id, e]));
  const liveIds = new Set();
  let added = 0, closed = 0, reopened = 0, renamed = 0;

  for (const f of live) {
    liveIds.add(f.id);
    const fresh = catalogEntryFromFeature(f);
    const existing = byId.get(f.id);
    if (!existing) {
      catalog.push(fresh);
      byId.set(f.id, fresh);
      ensureCsvExists(path.join(eventsDir, `${fresh.eventname}.csv`));
      added++;
      log(`[New Location] ${fresh.longName} (${fresh.eventname}, id ${fresh.id})`);
      continue;
    }
    if (existing.eventname !== fresh.eventname) {
      // parkrun renamed the event URL; keep the history under the new name.
      const oldCsv = path.join(eventsDir, `${existing.eventname}.csv`);
      const newCsv = path.join(eventsDir, `${fresh.eventname}.csv`);
      if (fs.existsSync(oldCsv) && !fs.existsSync(newCsv)) fs.renameSync(oldCsv, newCsv);
      log(`[Renamed] ${existing.eventname} -> ${fresh.eventname} (id ${f.id})`);
      renamed++;
    }
    if (existing.status === 'closed') {
      log(`[Reopened] ${fresh.longName} is listed again in events.json`);
      delete existing.closedDate;
      reopened++;
    }
    // Refresh descriptive fields but keep any curated extras (note, relocatedTo, ...)
    Object.assign(existing, fresh);
  }

  for (const ev of catalog) {
    if (ev.status !== 'closed' && !liveIds.has(ev.id)) {
      ev.status = 'closed';
      const last = getLatestEventInCsv(path.join(eventsDir, `${ev.eventname}.csv`));
      if (last) ev.closedDate = last.date;
      closed++;
      log(`[Closed] ${ev.longName || ev.eventname} is no longer in events.json (last event: ${ev.closedDate || 'unknown'})`);
    }
  }

  return { catalog, added, closed, reopened, renamed, liveCount: live.length };
}

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  CSV_HEADER,
  BROWSER_UA,
  makeArgs,
  sleep,
  loadCountries,
  getCountry,
  countryPaths,
  loadCatalog,
  saveCatalog,
  isSaturdayEvent,
  httpGet,
  fetchLiveEventsJson,
  createRequestScheduler,
  RUN_STOPPED,
  ensureCsvExists,
  getLatestEventInCsv,
  parseDateDDMMYYYY,
  normalizeRunDate,
  rowToCsvLine,
  getLatestSaturday,
  catalogEntryFromFeature,
  mergeLiveEvents,
};
