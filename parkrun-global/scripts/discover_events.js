#!/usr/bin/env node
// Build / refresh parkrun-global/data/<country>/events_catalog.json.
//
//   node parkrun-global/scripts/discover_events.js                 # all countries, live events.json only
//   node parkrun-global/scripts/discover_events.js --country uk    # one country
//   node parkrun-global/scripts/discover_events.js --wayback       # also recover CLOSED events from
//                                                                  # Wayback Machine snapshots
//
// Why Wayback? images.parkrun.com/events.json lists live events only. Closed events
// (and whole countries such as France) still have their history pages online, but
// we need their name and coordinates. Archived copies of events.json (2019+) and the
// older geo.xml feed (2013-2019) provide those. parkrun's numeric event id is stable
// across all of these sources, so it is used as the permanent event id.
//
// Requests to web.archive.org are made sequentially with a polite delay, and
// responses are cached on disk (--cache-dir) so reruns are free.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  makeArgs, sleep, loadCountries, getCountry, countryPaths, loadCatalog, saveCatalog,
  isSaturdayEvent, httpGet, fetchLiveEventsJson, ensureCsvExists, mergeLiveEvents,
} = require('./lib/common');

const args = makeArgs();
const ONLY = args.get('--country', null);
const WAYBACK = args.has('--wayback');
const CACHE_DIR = args.get('--cache-dir', path.join(os.tmpdir(), 'parkrun-global-wayback-cache'));
const WAYBACK_DELAY_MS = args.posInt('--wayback-delay', 1500);

const WAYBACK_SOURCES = [
  { kind: 'json', url: 'images.parkrun.com/events.json' },
  { kind: 'xml', url: 'www.parkrun.org.uk/wp-content/themes/parkrun/xml/geo.xml' },
];

async function cachedGet(url, cacheName) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = path.join(CACHE_DIR, cacheName);
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 0) {
    return fs.readFileSync(cacheFile, 'utf-8');
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await sleep(WAYBACK_DELAY_MS);
      const body = await httpGet(url, { timeout: 60000 });
      fs.writeFileSync(cacheFile, body);
      return body;
    } catch (e) {
      console.warn(`[Wayback] ${url} attempt ${attempt} failed: ${e.message}`);
      if (attempt === 4) return null;
      await sleep(5000 * attempt);
    }
  }
  return null;
}

async function listSnapshots(source) {
  const cdx = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(source.url)}` +
    '&output=json&fl=timestamp&filter=statuscode:200&collapse=timestamp:6';
  const body = await cachedGet(cdx, `cdx-${source.kind}.json`);
  if (!body) return [];
  const rows = JSON.parse(body);
  return rows.slice(1).map((r) => r[0]);
}

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

function parseSnapshot(kind, body) {
  // Returns [{ id, eventname, longName, shortName, location, countrycode, lon, lat }]
  const out = [];
  if (kind === 'json') {
    let parsed;
    try { parsed = JSON.parse(body); } catch { return out; }
    const features = parsed?.events?.features || [];
    for (const f of features) {
      const p = f.properties || {};
      if (!isSaturdayEvent(p.eventname, p.seriesid)) continue;
      const c = f.geometry?.coordinates;
      if (!c || typeof f.id !== 'number') continue;
      out.push({
        id: f.id,
        eventname: p.eventname,
        longName: p.EventLongName || p.eventname,
        shortName: p.EventShortName || p.eventname,
        location: p.EventLocation || '',
        countrycode: p.countrycode,
        lon: c[0],
        lat: c[1],
      });
    }
  } else {
    const re = /<e\s+([^>]*?)\/?>/g;
    let m;
    while ((m = re.exec(body))) {
      const attrs = {};
      for (const a of m[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = decodeXmlEntities(a[2]);
      const id = parseInt(attrs.id, 10);
      const eventname = (attrs.n || '').toLowerCase();
      if (!id || !isSaturdayEvent(eventname)) continue;
      const lat = parseFloat(attrs.la);
      const lon = parseFloat(attrs.lo);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const shortName = attrs.m || eventname;
      out.push({
        id,
        eventname,
        longName: `${shortName} parkrun`,
        shortName,
        location: '',
        countrycode: parseInt(attrs.c, 10),
        lon,
        lat,
      });
    }
  }
  return out;
}

async function collectArchivedEvents() {
  // id -> latest-seen record, with firstSeen / lastSeen snapshot dates
  const byId = new Map();
  const unknownCountries = new Map();

  for (const source of WAYBACK_SOURCES) {
    const stamps = await listSnapshots(source);
    console.log(`[Wayback] ${source.url}: ${stamps.length} monthly snapshots`);
    for (const ts of stamps) {
      const url = `https://web.archive.org/web/${ts}id_/https://${source.url}`;
      const body = await cachedGet(url, `${source.kind}-${ts}`);
      if (!body) continue;
      const events = parseSnapshot(source.kind, body);
      const seen = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
      for (const ev of events) {
        const prev = byId.get(ev.id);
        if (!prev) {
          byId.set(ev.id, { ...ev, firstSeen: seen, lastSeen: seen });
        } else {
          prev.firstSeen = prev.firstSeen < seen ? prev.firstSeen : seen;
          if (seen >= prev.lastSeen) {
            // Prefer the newest name/details, but keep a richer location if the newer one is blank.
            const location = ev.location || prev.location;
            Object.assign(prev, ev, { location, firstSeen: prev.firstSeen, lastSeen: seen });
          }
        }
      }
      process.stdout.write('.');
    }
    process.stdout.write('\n');
  }

  const codes = new Set(loadCountries().map((c) => c.code));
  for (const ev of byId.values()) {
    if (!codes.has(ev.countrycode)) {
      unknownCountries.set(ev.countrycode, (unknownCountries.get(ev.countrycode) || 0) + 1);
    }
  }
  if (unknownCountries.size) {
    console.warn('[Wayback] Events with country codes not in countries.json (ignored):',
      Object.fromEntries(unknownCountries));
  }
  return byId;
}

async function main() {
  const countries = ONLY ? [getCountry(ONLY)] : loadCountries();

  console.log('Fetching live events.json...');
  const master = await fetchLiveEventsJson();
  const liveIds = new Set(master.events.features.map((f) => f.id));

  const archived = WAYBACK ? await collectArchivedEvents() : new Map();

  for (const country of countries) {
    const { eventsDir } = countryPaths(country.slug);
    let catalog = loadCatalog(country.slug);
    console.log(`\n== ${country.name} (${country.slug}): ${catalog.length} events in existing catalog`);

    const res = mergeLiveEvents(country, catalog, master, (msg) => console.log('  ' + msg));
    catalog = res.catalog;

    let recovered = 0;
    if (WAYBACK) {
      const known = new Set(catalog.map((e) => e.id));
      const knownNames = new Set(catalog.map((e) => e.eventname));
      for (const ev of archived.values()) {
        if (ev.countrycode !== country.code || known.has(ev.id) || liveIds.has(ev.id)) continue;
        if (knownNames.has(ev.eventname)) {
          // Same URL slug reused by a different (newer) event: the history page now
          // belongs to that event, so the old one cannot be fetched separately.
          console.log(`  [Skip] archived id ${ev.id} "${ev.eventname}" shares its URL with a current event`);
          continue;
        }
        knownNames.add(ev.eventname);
        catalog.push({
          id: ev.id,
          eventname: ev.eventname,
          longName: ev.longName,
          shortName: ev.shortName,
          location: ev.location,
          seriesid: 1,
          lon: ev.lon,
          lat: ev.lat,
          status: 'closed',
          source: 'wayback',
          lastListed: ev.lastSeen,
        });
        ensureCsvExists(path.join(eventsDir, `${ev.eventname}.csv`));
        recovered++;
      }
    }

    saveCatalog(country.slug, catalog);
    const nClosed = catalog.filter((e) => e.status === 'closed').length;
    console.log(
      `  live: ${res.liveCount}, added: ${res.added}, renamed: ${res.renamed}, newly closed: ${res.closed}, ` +
      `reopened: ${res.reopened}, recovered from Wayback: ${recovered} -> catalog ${catalog.length} (${nClosed} closed)`
    );
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
