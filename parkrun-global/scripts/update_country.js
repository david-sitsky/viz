#!/usr/bin/env node
// Fetch parkrun event histories for ONE country, politely.
//
//   node parkrun-global/scripts/update_country.js --country uk
//
// The same script performs both the initial backfill and the weekly update:
//   * an event whose CSV has no rows gets its full history (one page request);
//   * an event whose CSV is behind the latest Saturday gets only the new rows
//     (the history table is newest-first, so we stop at the last stored event #);
//   * closed events are fetched once (to backfill) and then left alone.
//
// Politeness (mirrors parkrun/scripts/update_weekly.js):
//   * one shared request scheduler: concurrency never raises the request rate
//     above one request per --delay ms (+ jitter);
//   * HTTP 403/405/429 (WAF) triggers an exponential, global cooldown;
//   * if the WAF refuses this machine outright (common/scripts/waf_guard.js) the
//     run stops early and exits with code 3 instead of retrying for hours;
//   * only the results page itself is loaded: no scripts, styles, images or the
//     www.parkrun.com frame, which shares the WAF limit (common/scripts/page_filter.js).
//
// Options:
//   --country <slug>       required (see scripts/countries.json)
//   --concurrency <n>      browser pages working in parallel (default 4)
//   --delay <ms>           minimum gap between requests (default 1000)
//   --limit <n>            only process the first n pending events (testing)
//   --batch i --total-batches n   split pending events across runs
//   --skip-location-sync   don't refresh the catalog from events.json first
//   --include-closed       also re-check closed events that already have data
//   --force                re-check every event regardless of last date
//   --backfill-only        only fetch events with no data yet (update_all_local.sh
//                          uses this for Australia, whose other CSVs it copies from
//                          Parkrun Australia)
//   --max-minutes <n>      stop taking new events after n minutes (0 = no limit) so a
//                          CI job can commit partial progress before its timeout;
//                          the next run resumes where this one stopped
//   --events a,b,c         only consider these events (e.g. to re-fetch a few
//                          after removing bad rows)
//   --dry-run              list what would be fetched, then exit
//   --count-requests       report how many requests each page sends, by host and type

const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const {
  BROWSER_UA, makeArgs, sleep, getCountry, countryPaths, loadCatalog, saveCatalog,
  fetchLiveEventsJson, mergeLiveEvents, createRequestScheduler, ensureCsvExists,
  getLatestEventInCsv, rowToCsvLine, getLatestSaturday, isSaturdayEvent, normalizeRunDate, RUN_STOPPED,
} = require('./lib/common');
const { createWafGuard, WAF_BLOCKED_EXIT_CODE } = require('../../common/scripts/waf_guard');
const { createRequestCounter } = require('../../common/scripts/request_counter');
const { allowOnlyResultsPage } = require('../../common/scripts/page_filter');
const { readResultsRows } = require('../../common/scripts/results_rows');
require('../../common/scripts/log_time').timestampConsole(); // [HH:MM:SS] on every line

const args = makeArgs();
const COUNTRY_SLUG = args.get('--country', null);
const CONCURRENCY = Math.max(1, args.posInt('--concurrency', 4));
const DELAY_MS = Math.max(250, args.posInt('--delay', 1000));
const LIMIT = args.posInt('--limit', 0);
const BATCH = Math.max(1, args.posInt('--batch', 1));
const TOTAL_BATCHES = Math.max(1, args.posInt('--total-batches', 1));
const MAX_MINUTES = args.posInt('--max-minutes', 0);
const DRY_RUN = args.has('--dry-run');
const FORCE = args.has('--force');
const BACKFILL_ONLY = args.has('--backfill-only');
const SKIP_LOCATION_SYNC = args.has('--skip-location-sync');
const INCLUDE_CLOSED = args.has('--include-closed');
const COUNT_REQUESTS = args.has('--count-requests');
const ONLY_EVENTS = args.get('--events', '') ? new Set(args.get('--events', '').split(',').map((e) => e.trim()).filter(Boolean)) : null;

if (!COUNTRY_SLUG) {
  console.error('Usage: node update_country.js --country <slug> [options]');
  process.exit(2);
}
if (BATCH > TOTAL_BATCHES) throw new Error('--batch cannot exceed --total-batches');

const WAF_STATUSES = new Set([403, 405, 429]);

async function scrapeHistory(page, domain, eventName, lastEventNum, scheduler, retries = 5) {
  const url = `https://${domain}/${eventName}/results/eventhistory/`;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await scheduler.waitForSlot();
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (!resp) throw new Error('Navigation returned no response');
      const status = resp.status();

      if (status === 404) return { status: 'not-found', rows: [] };

      if (WAF_STATUSES.has(status)) {
        const cooldownMs = scheduler.onBlocked();
        console.warn(`[WAF ${status}] ${eventName}: attempt ${attempt}/${retries}. Global cooldown ` +
          `${Math.round(cooldownMs / 1000)}s; request interval now ${(scheduler.interval / 1000).toFixed(1)}s`);
        if (attempt === retries) {
          const err = new Error(`WAF ${status} persisted after ${retries} attempts`);
          err.wafBlocked = true;
          throw err;
        }
        continue;
      }
      if (status !== 200) throw new Error(`Unexpected HTTP status ${status}`);
      scheduler.onSuccess();

      if (!(await page.$('table.Results-table'))) {
        // A brand-new event that hasn't run yet has no table. Callers track how
        // often this happens so a site redesign can't silently produce no data.
        return { status: 'no-table', rows: [] };
      }
      const newRows = [];
      for (const r of await readResultsRows(page)) { // CSS independent; never reads names
        if (r.eventNumber <= lastEventNum) break; // newest-first: everything below is already stored
        // data-date is ISO on current sites; the visible date is DD/MM/YYYY on every
        // country site, including the USA.
        const date = normalizeRunDate(r.date);
        if (!date) throw new Error(`Unrecognised date "${r.date}" in run #${r.eventNumber}`);
        newRows.push({ event_number: r.eventNumber, date, finishers: r.finishers, volunteers: r.volunteers });
      }
      newRows.sort((a, b) => a.event_number - b.event_number);
      return { status: 'ok', rows: newRows };
    } catch (e) {
      if (e.message === RUN_STOPPED) throw e;
      if (attempt === retries) {
        const err = new Error(`Failed ${eventName} after ${retries} attempts: ${e.message}`);
        err.wafBlocked = !!e.wafBlocked;
        throw err;
      }
      if (!/WAF/.test(e.message)) {
        const delay = Math.min(3000 * attempt, 15000);
        console.warn(`[Retry] ${eventName}: attempt ${attempt}/${retries} failed: ${e.message}. Retrying in ${delay / 1000}s.`);
        await sleep(delay);
      }
    }
  }
  throw new Error(`Unexpected retry termination for ${eventName}`);
}

async function main() {
  const country = getCountry(COUNTRY_SLUG);
  const { eventsDir } = countryPaths(country.slug);
  fs.mkdirSync(eventsDir, { recursive: true });

  let catalog = loadCatalog(country.slug);

  if (!SKIP_LOCATION_SYNC && country.status === 'active') {
    try {
      console.log(`Syncing ${country.name} locations with events.json...`);
      const master = await fetchLiveEventsJson();
      const res = mergeLiveEvents(country, catalog, master);
      if (res.liveCount === 0 && catalog.some((e) => e.status !== 'closed')) {
        // Never mass-close a country because of a bad/empty feed.
        console.warn('[Locations Sync] events.json lists 0 events for this country; keeping catalog unchanged.');
        catalog = loadCatalog(country.slug);
      } else {
        catalog = res.catalog;
        saveCatalog(country.slug, catalog);
        console.log(`[Locations Sync] live ${res.liveCount}, added ${res.added}, closed ${res.closed}, ` +
          `reopened ${res.reopened}, renamed ${res.renamed}. Catalog: ${catalog.length}`);
      }
    } catch (err) {
      console.warn(`[Locations Sync] Could not check events.json (${err.message}). Using existing catalog.`);
    }
  }

  if (catalog.length === 0) {
    throw new Error(`No catalog for ${country.slug}. Run discover_events.js first.`);
  }

  const latestSaturday = getLatestSaturday(country.timezone);
  console.log(`${country.name}: checking for results up to ${latestSaturday} (${country.timezone})`);

  const pending = [];
  for (const ev of catalog) {
    if (!isSaturdayEvent(ev.eventname, ev.seriesid)) continue;
    if (ev.historyUnavailable && !FORCE) continue;
    if (ONLY_EVENTS && !ONLY_EVENTS.has(ev.eventname)) continue;
    const csvPath = path.join(eventsDir, `${ev.eventname}.csv`);
    const last = getLatestEventInCsv(csvPath);
    const isClosed = ev.status === 'closed';
    let needs;
    if (!last) needs = true; // never fetched -> full backfill (also for closed events)
    else if (BACKFILL_ONLY) needs = false;
    else if (isClosed) needs = INCLUDE_CLOSED || FORCE;
    else needs = FORCE || last.date < latestSaturday;
    if (needs) {
      pending.push({ ev, csvPath, lastEventNum: last ? last.event_number : 0, lastDate: last ? last.date : null });
    }
  }

  if (ONLY_EVENTS) {
    const known = new Set(catalog.map((ev) => ev.eventname));
    const unknown = [...ONLY_EVENTS].filter((e) => !known.has(e));
    if (unknown.length) throw new Error(`--events: not in the ${country.name} catalog: ${unknown.join(', ')}`);
  }

  // Backfills first (they are the most valuable), then incremental updates.
  const rank = (p) => (p.lastDate === null ? 0 : 1);
  pending.sort((a, b) => rank(a) - rank(b));

  let work = pending;
  if (TOTAL_BATCHES > 1) {
    const size = Math.ceil(pending.length / TOTAL_BATCHES);
    work = pending.slice((BATCH - 1) * size, BATCH * size);
  }
  if (LIMIT > 0) work = work.slice(0, LIMIT);

  const nBackfill = work.filter((p) => p.lastDate === null).length;
  console.log(`Events needing a fetch: ${pending.length} of ${catalog.length}; this run: ${work.length} ` +
    `(${nBackfill} full-history backfills, ${work.length - nBackfill} incremental)`);

  if (work.length === 0) {
    console.log('All events are up to date.');
    return;
  }
  if (DRY_RUN) {
    console.log('Dry run. First pending events:', work.slice(0, 15).map((p) => `${p.ev.eventname} (last: ${p.lastDate || 'none'})`));
    return;
  }

  const browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] });
  const scheduler = createRequestScheduler(DELAY_MS);
  const guard = createWafGuard();
  const requestCounter = COUNT_REQUESTS ? createRequestCounter() : null;
  const stats = { fetched: 0, updated: 0, runsAdded: 0, noTable: 0, notFound: 0, failed: [], stoppedEarly: false };
  let catalogDirty = false;
  let next = 0;
  const startedAt = Date.now();

  async function worker(workerId) {
    const context = await browser.newContext({ userAgent: BROWSER_UA });
    try {
      const page = await context.newPage();
      if (requestCounter) requestCounter.attach(page);
      // Only the results page itself: its frame from www.parkrun.com would
      // double each event's cost against the WAF limit (common/scripts/page_filter.js).
      await allowOnlyResultsPage(page, country.domain);
      while (true) {
        if (MAX_MINUTES > 0 && Date.now() - startedAt > MAX_MINUTES * 60000) {
          stats.stoppedEarly = true;
          break;
        }
        if (guard.tripped) break;
        const i = next++;
        if (i >= work.length) break;
        const { ev, csvPath, lastEventNum } = work[i];
        const tag = `[W${workerId}] [${i + 1}/${work.length}] ${ev.eventname}`;
        try {
          ensureCsvExists(csvPath);
          const result = await scrapeHistory(page, country.domain, ev.eventname, lastEventNum, scheduler);
          guard.onPageLoaded();
          stats.fetched++;
          if (result.status === 'not-found') {
            stats.notFound++;
            if (ev.status === 'closed') {
              ev.historyUnavailable = true; // don't keep asking for a page that is gone
              catalogDirty = true;
            }
            console.warn(`${tag}: 404 (history page not found)`);
          } else if (result.status === 'no-table') {
            stats.noTable++;
            console.log(`${tag}: no results table yet`);
          } else if (result.rows.length > 0) {
            fs.appendFileSync(csvPath, result.rows.map(rowToCsvLine).join('\n') + '\n');
            stats.updated++;
            stats.runsAdded += result.rows.length;
            const latest = result.rows[result.rows.length - 1];
            if (ev.status === 'closed') {
              const lastDate = getLatestEventInCsv(csvPath).date;
              if (ev.closedDate !== lastDate) {
                ev.closedDate = lastDate;
                catalogDirty = true;
              }
            }
            console.log(`${tag}: +${result.rows.length} run(s) (latest #${latest.event_number} ${latest.date})`);
          } else {
            console.log(`${tag}: up to date`);
          }
        } catch (err) {
          if (err.message === RUN_STOPPED) {
            next = Math.min(next, i); // not attempted; counted as still pending
            break;
          }
          stats.failed.push(ev.eventname);
          console.error(`${tag}: ERROR ${err.message}`);
          if (err.wafBlocked) {
            guard.onEventBlocked();
            if (guard.tripped) scheduler.stop();
          }
        }
      }
    } finally {
      await context.close();
    }
  }

  try {
    const workers = [];
    for (let w = 0; w < Math.min(CONCURRENCY, work.length); w++) workers.push(worker(w + 1));
    await Promise.all(workers);
  } finally {
    await browser.close();
    if (catalogDirty) saveCatalog(country.slug, catalog);
  }

  const mins = ((Date.now() - startedAt) / 60000).toFixed(1);
  console.log(`\n${country.name} done in ${mins} min: fetched ${stats.fetched}, updated ${stats.updated} events ` +
    `(+${stats.runsAdded} runs), no-table ${stats.noTable}, 404 ${stats.notFound}, failed ${stats.failed.length}`);
  if (stats.failed.length) console.log('Failed events:', stats.failed.join(', '));
  if (requestCounter) console.log(requestCounter.report(country.domain));
  if (stats.stoppedEarly) {
    console.log(`Stopped after the ${MAX_MINUTES}-minute budget with ${Math.max(0, work.length - next)} event(s) ` +
      'still pending; they will be picked up by the next run.');
  }

  if (guard.tripped) {
    console.error(`\nGave up early: ${guard.reason}. ${Math.max(0, work.length - next)} event(s) were not ` +
      'attempted. Data fetched before this point has been kept. parkrun blocks cloud servers such as ' +
      'GitHub Actions, so run the update from a home connection (parkrun-global/scripts/update_all_local.sh).');
    process.exit(WAF_BLOCKED_EXIT_CODE);
  }

  // Safety net: if most pages had no results table the site layout has probably
  // changed. Fail loudly instead of committing silently-empty data.
  if (stats.fetched >= 10 && stats.noTable / stats.fetched > 0.5) {
    console.error('More than half of the fetched pages had no results table: page structure may have changed.');
    process.exit(1);
  }
  // Partial progress is still written (the run is resumable), but if nothing at
  // all succeeded something is wrong (blocked, offline, ...).
  if (stats.failed.length > 0 && stats.fetched === 0) process.exit(1);
}

main().catch((err) => {
  console.error('\nFATAL ERROR:', err);
  process.exit(1);
});
