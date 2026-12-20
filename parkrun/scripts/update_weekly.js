
const fs = require('fs');
const path = require('path');
const https = require('https');
const { chromium } = require('@playwright/test');
const { execFileSync } = require('child_process');
const { createWafGuard, WAF_BLOCKED_EXIT_CODE } = require('../../common/scripts/waf_guard');
const { createRequestCounter } = require('../../common/scripts/request_counter');
const { allowOnlyResultsPage } = require('../../common/scripts/page_filter');
require('../../common/scripts/log_time').timestampConsole(); // [HH:MM:SS] on every line

const DATA_DIR = path.resolve(__dirname, '../data');
const EVENTS_DIR = path.resolve(DATA_DIR, 'events');
const CATALOG_FILE = path.resolve(DATA_DIR, 'events_catalog.json');
const EVENTS_JSON_URL = 'https://images.parkrun.com/events.json';

const CSV_HEADER =
  'event_number,date,finishers,volunteers\n';

const args = process.argv.slice(2);

function getArg(flag, defaultValue) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1]
    ? args[idx + 1]
    : defaultValue;
}

const hasFlag = (flag) => args.includes(flag);

const DRY_RUN = hasFlag('--dry-run');
const FORCE = hasFlag('--force');
const SKIP_LOCATION_SYNC = hasFlag('--skip-location-sync');
const INCLUDE_CLOSED = hasFlag('--include-closed');
// Report how many requests each results page sends, by host and type.
const COUNT_REQUESTS = hasFlag('--count-requests');

function positiveIntArg(flag, defaultValue) {
  const value = parseInt(getArg(flag, String(defaultValue)), 10);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return value;
}

const CONCURRENCY = positiveIntArg('--concurrency', 8);
const BATCH = positiveIntArg('--batch', 1);
const TOTAL_BATCHES = positiveIntArg('--total-batches', 1);
const DELAY_MS = positiveIntArg('--delay', 800);

if (BATCH > TOTAL_BATCHES) {
  throw new Error('--batch cannot exceed --total-batches');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// Shared request scheduler
// Ensures all workers share the same request interval and WAF cooldown.
// -----------------------------------------------------------------------------

const RUN_STOPPED = 'Run stopped';

function createRequestScheduler(delayMs) {
  let nextRequestAt = 0;
  let blockedUntil = 0;
  let stopped = false;

  return {
    async waitForSlot() {
      while (true) {
        if (stopped) throw new Error(RUN_STOPPED);
        const now = Date.now();
        const waitUntil = Math.max(nextRequestAt, blockedUntil);
        const waitMs = waitUntil - now;

        if (waitMs > 0) {
          // Short steps, so stop() is noticed during a long cooldown.
          await sleep(Math.min(waitMs, 5000));
          continue;
        }

        // Reserve the next request slot.
        nextRequestAt = Date.now() + delayMs + Math.floor(Math.random() * 400);
        return;
      }
    },

    cooldown(ms) {
      blockedUntil = Math.max(blockedUntil, Date.now() + ms);
    },

    // Makes every waiting and future waitForSlot() throw RUN_STOPPED.
    stop() {
      stopped = true;
    }
  };
}

// -----------------------------------------------------------------------------
// Fetch parkrun's master events list
// -----------------------------------------------------------------------------

function fetchEventsJson() {
  return new Promise((resolve, reject) => {
    const req = https.get(
      EVENTS_JSON_URL,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0'
        },
        timeout: 15000
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }

        let rawData = '';

        res.on('data', (chunk) => {
          rawData += chunk;
        });

        res.on('end', () => {
          try {
            resolve(JSON.parse(rawData));
          } catch (e) {
            reject(new Error(`Invalid events.json: ${e.message}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Timeout fetching events.json'));
    });

    req.on('error', reject);
  });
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

  const lastLine = lines[lines.length - 1];
  const parts = lastLine.split(',');

  return {
    event_number: parseInt(parts[0], 10),
    date: parts[1]
  };
}

function parseDateDDMMYYYY(str) {
  const parts = str.split('/');

  if (parts.length === 3) {
    const d = parts[0].padStart(2, '0');
    const m = parts[1].padStart(2, '0');
    const y = parts[2];

    return `${y}-${m}-${d}`;
  }

  return str;
}

// -----------------------------------------------------------------------------
// Latest Australian Saturday
// Uses Sydney local date rather than UTC.
// -----------------------------------------------------------------------------

function getLatestSaturday() {
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const dateParts = {};
  for (const part of parts) {
    dateParts[part.type] = part.value;
  }

  const localDate = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;

  const date = new Date(`${localDate}T00:00:00Z`);
  const day = date.getUTCDay();

  const diffDays = (day + 1) % 7;

  date.setUTCDate(date.getUTCDate() - diffDays);

  return date.toISOString().slice(0, 10);
}

// -----------------------------------------------------------------------------
// Synchronise Australian event locations
// -----------------------------------------------------------------------------

async function syncLocations(catalog) {
  try {
    console.log(
      'Checking images.parkrun.com/events.json for new Australian locations...'
    );

    const master = await fetchEventsJson();

    if (
      !master ||
      !master.events ||
      !Array.isArray(master.events.features) ||
      master.events.features.length === 0
    ) {
      console.warn(
        '[Locations Sync] Invalid or empty events list. ' +
        'Keeping existing catalog unchanged.'
      );
      return catalog;
    }

    const ausSaturdayFeatures = master.events.features.filter((f) => {
      const p = f.properties;

      return p &&
        p.countrycode === 3 &&
        p.seriesid === 1 &&
        typeof p.eventname === 'string' &&
        !p.eventname.includes('-juniors');
    });

    if (ausSaturdayFeatures.length === 0) {
      console.warn(
        '[Locations Sync] No Australian Saturday events found. ' +
        'Keeping existing catalog unchanged.'
      );
      return catalog;
    }

    const liveNames = new Set(
      ausSaturdayFeatures.map((f) => f.properties.eventname)
    );

    const existingNames = new Set(
      catalog.map((e) => e.eventname)
    );

    let newLocationsCount = 0;
    let closedLocationsCount = 0;

    // 1. Discover new locations.

    let nextId = Math.max(0, ...catalog.map((e) => e.id || 0)) + 1;

    for (const f of ausSaturdayFeatures) {
      const p = f.properties;
      const ename = p.eventname;

      if (!existingNames.has(ename)) {
        const coordinates = f.geometry?.coordinates;

        const newEntry = {
          id: nextId++,
          eventname: ename,
          longName: p.EventLongName || ename,
          shortName: p.EventShortName || ename,
          location: p.EventLocation || '',
          seriesid: p.seriesid,
          status: 'active',
          lon: coordinates?.[0] ?? null,
          lat: coordinates?.[1] ?? null
        };

        catalog.push(newEntry);
        existingNames.add(ename);
        newLocationsCount++;

        const csvPath = path.join(EVENTS_DIR, `${ename}.csv`);
        ensureCsvExists(csvPath);

        console.log(
          `[New Location] Discovered new parkrun: ${newEntry.longName} (${ename})`
        );
      }
    }

    // 2. Detect events that have disappeared from the live list.

    for (const ev of catalog) {
      if (
        ev.seriesid === 1 &&
        !ev.eventname.includes('-juniors')
      ) {
        if (ev.status !== 'closed' && !liveNames.has(ev.eventname)) {
          ev.status = 'closed';

          const csvPath = path.join(
            EVENTS_DIR,
            `${ev.eventname}.csv`
          );

          const last = getLatestEventInCsv(csvPath);

          if (last) {
            ev.closedDate = last.date;
          }

          closedLocationsCount++;

          console.log(
            `[Event Closed/Relocated] ${ev.longName || ev.eventname} ` +
            `is no longer in live events.json. ` +
            `Marked as closed (last event: ${ev.closedDate || 'unknown'}).`
          );
        }
      }
    }

    if (newLocationsCount > 0 || closedLocationsCount > 0) {
      fs.writeFileSync(
        CATALOG_FILE,
        JSON.stringify(catalog, null, 2)
      );

      console.log(
        `[Locations Sync] Added ${newLocationsCount} new, ` +
        `marked ${closedLocationsCount} closed. ` +
        `Total locations: ${catalog.length}`
      );
    } else {
      console.log(
        `[Locations Sync] All ${catalog.length} Saturday locations are up to date.`
      );
    }

  } catch (err) {
    console.warn(
      `[Locations Sync] Could not check live events.json (${err.message}). ` +
      'Using existing catalog.'
    );
  }

  return catalog;
}

// -----------------------------------------------------------------------------
// Scrape an individual event
// -----------------------------------------------------------------------------

async function scrapeNewEvents(
  page,
  eventName,
  lastRecordedEventNum,
  scheduler,
  retries = 5
) {
  const url =
    `https://www.parkrun.com.au/${eventName}/results/eventhistory/`;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      // All workers share the same request scheduler.
      await scheduler.waitForSlot();

      const resp = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });

      if (!resp) {
        throw new Error('Navigation returned no response');
      }

      const status = resp.status();

      // A 404 is treated as a missing/removed event.
      if (status === 404) {
        console.warn(`[404] Event page not found: ${eventName}`);
        return [];
      }

      // WAF protection.
      if (status === 405) {
        const cooldownMs = Math.min(
          60000 * Math.pow(2, attempt - 1),
          300000
        );

        console.warn(
          `[WAF 405] ${eventName}: attempt ${attempt}/${retries}. ` +
          `Global cooldown ${Math.round(cooldownMs / 1000)}s...`
        );

        scheduler.cooldown(cooldownMs);

        if (attempt === retries) {
          const err = new Error(
            `WAF 405 persisted after ${retries} attempts`
          );
          err.wafBlocked = true;
          throw err;
        }

        continue;
      }

      // Retry other HTTP errors rather than treating them as empty results.
      if (status !== 200) {
        throw new Error(`Unexpected HTTP status ${status}`);
      }

      const hasTable = await page.$('table.Results-table');

      if (!hasTable) {
        throw new Error(
          'Results table not found. Page structure may have changed.'
        );
      }

      const rows = await page.$$eval(
        'table.Results-table tbody tr',
        (trs) => {
          return trs.map((tr) =>
            // Only run number, date, finishers and volunteers: no personal data.
            Array.from(tr.querySelectorAll('td')).slice(0, 4).map(
              (td) => td.innerText.trim()
            )
          );
        }
      );

      const newRows = [];

      for (const cells of rows) {
        if (!cells || cells.length < 3) continue;

        const eventNum = parseInt(cells[0], 10);

        if (
          isNaN(eventNum) ||
          eventNum <= lastRecordedEventNum
        ) {
          break;
        }

        newRows.push({
          event_number: eventNum,
          date: cells[1],
          finishers: parseInt(cells[2], 10) || 0,
          volunteers: parseInt(cells[3], 10) || 0,
        });
      }

      newRows.reverse();

      return newRows;

    } catch (e) {
      if (e.message === RUN_STOPPED) throw e;

      if (attempt === retries) {
        const err = new Error(
          `Failed to scrape ${eventName} after ${retries} attempts: ${e.message}`
        );
        err.wafBlocked = !!e.wafBlocked;
        throw err;
      }

      // Ordinary transient errors use shorter retries.
      // WAF responses use the shared cooldown above.
      if (!e.message.includes('WAF 405')) {
        const delay = Math.min(2000 * attempt, 10000);

        console.warn(
          `[Retry] ${eventName}: attempt ${attempt}/${retries} failed: ` +
          `${e.message}. Retrying in ${delay / 1000}s.`
        );

        await sleep(delay);
      }
    }
  }

  throw new Error(`Unexpected retry termination for ${eventName}`);
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(CATALOG_FILE)) {
    throw new Error(`Catalog ${CATALOG_FILE} not found!`);
  }

  fs.mkdirSync(EVENTS_DIR, { recursive: true });

  let catalog = JSON.parse(
    fs.readFileSync(CATALOG_FILE, 'utf-8')
  );

  if (!Array.isArray(catalog)) {
    throw new Error('Event catalog is not a valid array');
  }

  if (!SKIP_LOCATION_SYNC) {
    catalog = await syncLocations(catalog);
  }

  const saturdayEvents = catalog.filter(
    (ev) =>
      ev.seriesid === 1 &&
      !ev.eventname.includes('-juniors') &&
      (ev.status !== 'closed' || INCLUDE_CLOSED)
  );

  const latestSaturday = getLatestSaturday();

  console.log(
    `Checking for Saturday Parkrun updates up to: ${latestSaturday}`
  );

  const pendingEvents = [];

  for (const ev of saturdayEvents) {
    const csvPath = path.join(
      EVENTS_DIR,
      `${ev.eventname}.csv`
    );

    const last = getLatestEventInCsv(csvPath);

    if (!last || last.date < latestSaturday || FORCE) {
      pendingEvents.push({
        ...ev,
        lastEventNum: last ? last.event_number : 0,
        lastDate: last ? last.date : 'none'
      });
    }
  }

  console.log(
    `Events needing updates: ${pendingEvents.length} of ${saturdayEvents.length}`
  );

  // Batch processing.

  let batchEvents = pendingEvents;

  if (TOTAL_BATCHES > 1) {
    const batchSize = Math.ceil(
      pendingEvents.length / TOTAL_BATCHES
    );

    const startIdx = (BATCH - 1) * batchSize;

    batchEvents = pendingEvents.slice(
      startIdx,
      startIdx + batchSize
    );

    console.log(
      `Processing Batch ${BATCH}/${TOTAL_BATCHES}: ` +
      `${batchEvents.length} events`
    );
  }

  if (batchEvents.length === 0) {
    console.log('All Saturday events are already up to date!');
    return;
  }

  if (DRY_RUN) {
    console.log(
      'Dry run complete. Sample pending events:',
      batchEvents
        .slice(0, 10)
        .map((e) => `${e.eventname} (last: ${e.lastDate})`)
    );
    return;
  }

  // Browser setup.

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled']
  });

  const scheduler = createRequestScheduler(DELAY_MS);

  const workerCount = Math.min(
    CONCURRENCY,
    batchEvents.length
  );

  console.log(
    `Launching ${workerCount} concurrent worker(s) to fetch updates...`
  );

  let currentIndex = 0;
  let totalNewRunsAdded = 0;
  let updatedCount = 0;
  const guard = createWafGuard();
  const requestCounter = COUNT_REQUESTS ? createRequestCounter() : null;
  const wafFailed = [];

  async function worker(workerId) {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/126.0.0.0 Safari/537.36'
    });

    try {
      const page = await context.newPage();
      if (requestCounter) requestCounter.attach(page);

      // Only the results page itself: its frame from www.parkrun.com would
      // double each event's cost against the WAF limit (common/scripts/page_filter.js).
      await allowOnlyResultsPage(page, 'www.parkrun.com.au');

      while (true) {
        if (guard.tripped) break;

        const i = currentIndex++;

        if (i >= batchEvents.length) break;

        const ev = batchEvents[i];

        const csvPath = path.join(
          EVENTS_DIR,
          `${ev.eventname}.csv`
        );

        ensureCsvExists(csvPath);

        let newRows;

        try {
          newRows = await scrapeNewEvents(
            page,
            ev.eventname,
            ev.lastEventNum,
            scheduler
          );
          guard.onPageLoaded();
        } catch (err) {
          if (err.message === RUN_STOPPED) break;

          // Other errors (e.g. a page without a results table) still end
          // the run, as before; WAF refusals go through the guard.
          if (!err.wafBlocked) throw err;

          wafFailed.push(ev.eventname);
          console.error(
            `[Worker ${workerId + 1}] [${i + 1}/${batchEvents.length}] ` +
            `${ev.eventname}: ERROR ${err.message}`
          );
          guard.onEventBlocked();
          if (guard.tripped) scheduler.stop();
          continue;
        }

        if (newRows.length > 0) {
          const appendLines = [];

          for (const r of newRows) {
            appendLines.push([
              r.event_number,
              parseDateDDMMYYYY(r.date),
              r.finishers,
              r.volunteers
            ].join(','));
          }

          fs.appendFileSync(
            csvPath,
            appendLines.join('\n') + '\n'
          );

          totalNewRunsAdded += newRows.length;
          updatedCount++;

          console.log(
            `[Worker ${workerId + 1}] ` +
            `[${i + 1}/${batchEvents.length}] ` +
            `${ev.eventname}: +${newRows.length} new run(s) added ` +
            `(latest: ${newRows[newRows.length - 1].date})`
          );

        } else {
          console.log(
            `[Worker ${workerId + 1}] ` +
            `[${i + 1}/${batchEvents.length}] ` +
            `${ev.eventname}: up to date`
          );
        }
      }

    } finally {
      await context.close();
    }
  }

  try {
    const workers = [];

    for (let w = 0; w < workerCount; w++) {
      workers.push(worker(w));
    }

    await Promise.all(workers);

    console.log(
      `\nWeekly check complete. Updated ${updatedCount} events ` +
      `(+${totalNewRunsAdded} runs added).`
    );

    if (wafFailed.length) {
      console.log(`Refused by the WAF: ${wafFailed.join(', ')}`);
    }

    if (requestCounter) {
      console.log(requestCounter.report('www.parkrun.com.au'));
    }

    if (totalNewRunsAdded > 0) {
      console.log('Recompiling binary blob...');

      execFileSync(
        'python3',
        [path.join(__dirname, 'build_blob.py')],
        { stdio: 'inherit' }
      );
    }

  } finally {
    await browser.close();
  }

  if (guard.tripped) {
    console.error(
      `\nGave up early: ${guard.reason}. Data fetched before this ` +
      'point has been kept. parkrun blocks cloud servers such as GitHub ' +
      'Actions, so run the update from a home connection ' +
      '(parkrun-global/scripts/update_all_local.sh).'
    );
    process.exit(WAF_BLOCKED_EXIT_CODE);
  }
}

// -----------------------------------------------------------------------------
// Entry point
// -----------------------------------------------------------------------------

main().catch((err) => {
  console.error('\nFATAL ERROR:', err);
  process.exit(1);
});
