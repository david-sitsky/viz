#!/usr/bin/env node
// Checks that the committed parkrun data is up to date, so a weekly update that
// silently stopped working gets noticed. It reads only the CSVs in the repo (no
// requests to parkrun), so it can run anywhere, including GitHub Actions, where
// .github/workflows/parkrun-data-check.yml runs it every Wednesday and a
// failure sends the usual "workflow failed" email.
//
//   node parkrun-global/scripts/check_freshness.js [--as-of YYYY-MM-DD]
//
// For Parkrun Australia and each active Parkrun Worldwide country it checks:
//   * stale:    the newest run is older than the latest Saturday (minus
//               --max-missed-weeks weeks, default 0);
//   * partial:  of the events that ran in the three weeks before it, fewer than
//               --min-coverage (default 50%) have a run on the latest Saturday.
//               This catches a run that "succeeded" but fetched only a few events
//               (12 Dec 2026: 5 of ~580 Australian events). Normally 93-100%. Only
//               checked for countries with at least 20 such events: small ones
//               swing widely (Norway 57% in December) and use the same scraper.
//   * doubled:  a run in the last four weeks whose finishers read twice over
//               (e.g. 523523 for 523) and is far above the event's usual size.
//               A results page read before its stylesheet applied shows each
//               number twice (21 Dec 2026: 7 pages; see common/scripts/page_filter.js).
// Exits 1 if any check fails.

const fs = require('fs');
const path = require('path');
const { makeArgs, loadCountries, countryPaths, getLatestSaturday } = require('./lib/common');

const REPO = path.resolve(__dirname, '../..');
const DAY = 86400000;

function addDays(iso, n) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

// Last few run dates of each event CSV (rows are in date order).
function readRecentDates(eventsDir, keep = 6) {
  const out = [];
  if (!fs.existsSync(eventsDir)) return out;
  for (const f of fs.readdirSync(eventsDir)) {
    if (!f.endsWith('.csv')) continue;
    const lines = fs.readFileSync(path.join(eventsDir, f), 'utf-8').trim().split(/\r?\n/).slice(1);
    out.push(lines.slice(-keep).map((l) => l.split(',')[1]).filter(Boolean));
  }
  return out;
}

// Last few rows of each event CSV, as strings: { event, rows: [{ event_number, date, finishers, volunteers }] }.
function readRecentRows(eventsDir, keep = 15) {
  const out = [];
  if (!fs.existsSync(eventsDir)) return out;
  for (const f of fs.readdirSync(eventsDir)) {
    if (!f.endsWith('.csv')) continue;
    const lines = fs.readFileSync(path.join(eventsDir, f), 'utf-8').trim().split(/\r?\n/).slice(1);
    const rows = lines.slice(-keep).map((l) => {
      const [event_number, date, finishers, volunteers] = l.split(',');
      return { event_number, date, finishers, volunteers };
    });
    out.push({ event: f.replace(/\.csv$/, ''), rows });
  }
  return out;
}

const isDoubled = (s) => !!s && s.length >= 2 && s.length % 2 === 0 && s.slice(0, s.length / 2) === s.slice(s.length / 2);

// Rows dated on or after `since` that look read twice over: finishers doubled,
// volunteers doubled too ("00" is stored as 0), and finishers more than three
// times the median of the event's previous runs. Real counts like 22 finishers
// and 11 volunteers pass because they are close to the event's usual size.
function findDoubledCounts(events, since) {
  const found = [];
  for (const { event, rows } of events) {
    rows.forEach((r, i) => {
      if (r.date < since || !isDoubled(r.finishers)) return;
      if (!(isDoubled(r.volunteers) || r.volunteers === '0')) return;
      const prev = rows.slice(Math.max(0, i - 10), i).map((x) => Number(x.finishers)).sort((a, b) => a - b);
      if (prev.length < 3) return;
      const median = prev.length % 2 ? prev[(prev.length - 1) / 2] : (prev[prev.length / 2 - 1] + prev[prev.length / 2]) / 2;
      if (Number(r.finishers) > 3 * median + 10) found.push(`${event} #${r.event_number} ${r.date} (${r.finishers}/${r.volunteers})`);
    });
  }
  return found;
}

// events: array of per-event arrays of ISO run dates (ascending).
function assessCountry(events, latestSaturday, { maxMissedWeeks = 0, minCoverage = 0.5, minRegular = 20 } = {}) {
  let newest = '';
  for (const dates of events) {
    const last = dates[dates.length - 1];
    if (last && last > newest) newest = last;
  }
  // Coverage is measured on the latest Saturday the data reaches (normally the
  // latest Saturday itself; earlier when --max-missed-weeks allows a gap).
  const target = newest && newest < latestSaturday ? newest : latestSaturday;
  const windowStart = addDays(target, -21);
  const regular = events.filter((d) => d.some((x) => x >= windowStart && x < target));
  const covered = regular.filter((d) => d.includes(target));
  const coverage = regular.length ? covered.length / regular.length : 1;

  const problems = [];
  if (!newest || newest < addDays(latestSaturday, -7 * maxMissedWeeks)) {
    problems.push(`stale: newest run ${newest || 'none'}, expected ${latestSaturday}`);
  } else if (regular.length >= minRegular && coverage < minCoverage) {
    problems.push(`partial: only ${covered.length} of ${regular.length} regular events have ${target}`);
  }
  return { newest, target, regular: regular.length, covered: covered.length, coverage, problems };
}

function main() {
  const args = makeArgs();
  const asOf = args.get('--as-of', null);
  const now = asOf ? new Date(`${asOf}T12:00:00Z`) : new Date();
  const opts = {
    maxMissedWeeks: args.posInt('--max-missed-weeks', 0),
    minCoverage: Number(args.get('--min-coverage', '0.5')),
  };

  const targets = [{ name: 'Parkrun Australia', timezone: 'Australia/Sydney', eventsDir: path.join(REPO, 'parkrun/data/events') }];
  for (const c of loadCountries()) {
    if (c.status !== 'active') continue;
    targets.push({ name: `Worldwide ${c.name}`, timezone: c.timezone, eventsDir: countryPaths(c.slug).eventsDir });
  }

  let failed = 0;
  for (const t of targets) {
    const latest = getLatestSaturday(t.timezone, now);
    const r = assessCountry(readRecentDates(t.eventsDir), latest, opts);
    const doubled = findDoubledCounts(readRecentRows(t.eventsDir), addDays(latest, -27));
    if (doubled.length) {
      r.problems.push(`doubled: ${doubled.length} run(s) with counts read twice over: ${doubled.slice(0, 5).join(', ')}` +
        (doubled.length > 5 ? ', ...' : ''));
    }
    const pct = r.regular ? `${Math.round(r.coverage * 100)}%` : '-';
    const status = r.problems.length ? `FAIL ${r.problems.join('; ')}` : 'ok';
    console.log(`${t.name.padEnd(28)} newest ${r.newest || 'none'}  ${r.target}: ${String(r.covered).padStart(4)}/` +
      `${String(r.regular).padEnd(4)} ${pct.padStart(4)}  ${status}`);
    if (r.problems.length) failed++;
  }
  if (failed) {
    console.error(`\n${failed} dataset(s) failed. Stale or partial data: run parkrun-global/scripts/update_all_local.sh from a ` +
      'home connection and push the result (parkrun blocks GitHub Actions). Doubled counts: delete those rows ' +
      'and re-fetch the events with update_country.js --events.');
    process.exit(1);
  }
  console.log('\nAll parkrun data is up to date.');
}

if (require.main === module) main();

module.exports = { assessCountry, readRecentDates, readRecentRows, findDoubledCounts, addDays };
