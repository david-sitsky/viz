// Unit tests for the parkrun-global data pipeline helpers (no browser needed).
const { test, expect } = require('../../common/tests/test');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point the pipeline at a throwaway data directory before loading it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'parkrun-global-test-'));
process.env.PARKRUN_GLOBAL_DATA_DIR = TMP;
const lib = require('../scripts/lib/common');
const REPO = path.resolve(__dirname, '../..');

test.afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function feature(id, eventname, countrycode, seriesid = 1, extra = {}) {
  return {
    id,
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [10 + id / 100, 50 + id / 100] },
    properties: {
      eventname,
      EventLongName: `${eventname} parkrun`,
      EventShortName: eventname,
      EventLocation: `${eventname} park`,
      countrycode,
      seriesid,
      ...extra,
    },
  };
}

test.describe('parkrun-global pipeline helpers', () => {
  test('countries.json is well formed with unique slugs, codes and domains', () => {
    const countries = lib.loadCountries();
    expect(countries.length).toBeGreaterThanOrEqual(20);
    for (const key of ['slug', 'code', 'domain']) {
      const values = countries.map((c) => c[key]);
      expect(new Set(values).size, `duplicate ${key}`).toBe(values.length);
    }
    for (const c of countries) {
      expect(c.slug).toMatch(/^[a-z]+$/);
      expect(c.domain).toMatch(/^www\.parkrun\./);
      expect(['active', 'closed']).toContain(c.status);
      // Must be a valid IANA zone, or getLatestSaturday would throw.
      expect(() => lib.getLatestSaturday(c.timezone)).not.toThrow();
    }
  });

  test('every scheduled country workflow refers to a known country slug', () => {
    const slugs = new Set(lib.loadCountries().map((c) => c.slug));
    const wfDir = path.resolve(__dirname, '../../.github/workflows');
    const files = fs.readdirSync(wfDir).filter((f) => /^parkrun-global-.+\.yml$/.test(f) && f !== 'parkrun-global-update-country.yml');
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const body = fs.readFileSync(path.join(wfDir, f), 'utf-8');
      const m = body.match(/country:\s*([a-z]+)/);
      expect(m, `${f} has no country input`).not.toBeNull();
      expect(slugs.has(m[1]), `${f} uses unknown country ${m[1]}`).toBe(true);
      expect(f).toBe(`parkrun-global-${m[1]}.yml`);
    }
  });

  test('DD/MM/YYYY dates from every country site are converted to ISO', () => {
    expect(lib.parseDateDDMMYYYY('12/12/2026')).toBe('2026-12-12');
    expect(lib.parseDateDDMMYYYY('2/10/2004')).toBe('2004-10-02');
    expect(lib.parseDateDDMMYYYY('2026-01-03')).toBe('2026-01-03');
  });

  test('latest Saturday is computed in each country\'s own time zone', () => {
    // 00:00 UTC on Sat 19 Dec 2026: already Saturday afternoon in Auckland,
    // but still Friday in Los Angeles.
    const now = new Date('2026-12-19T00:00:00Z');
    expect(lib.getLatestSaturday('Pacific/Auckland', now)).toBe('2026-12-19');
    expect(lib.getLatestSaturday('America/Los_Angeles', now)).toBe('2026-12-12');
    // A Sunday maps back to the previous day.
    expect(lib.getLatestSaturday('Europe/London', new Date('2026-12-13T12:00:00Z'))).toBe('2026-12-12');
  });

  test('CSV rows hold only run number, date, finishers and volunteers (no personal data)', () => {
    expect(lib.CSV_HEADER).toBe('event_number,date,finishers,volunteers\n');
    const line = lib.rowToCsvLine({
      event_number: 3, date: '05/01/2019', finishers: 10, volunteers: 2,
      male_first_finisher: "O'Brien, Pat", male_time: '17:00',
    });
    expect(line).toBe('3,2019-01-05,10,2');
  });

  test('no event CSV in either parkrun app records names or finish times', () => {
    const dirs = [path.join(REPO, 'parkrun/data/events')];
    const gdata = path.join(REPO, 'parkrun-global/data');
    for (const c of fs.readdirSync(gdata)) {
      const d = path.join(gdata, c, 'events');
      if (fs.existsSync(d)) dirs.push(d);
    }
    // Collect problems and assert once: ~500k lines is far too many for per-line expect().
    const row = /^\d+,\d{4}-\d{2}-\d{2},\d+,\d+$/;
    const bad = [];
    let files = 0;
    for (const d of dirs) {
      for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.csv'))) {
        const lines = fs.readFileSync(path.join(d, f), 'utf-8').split('\n').filter(Boolean);
        if (lines[0] !== 'event_number,date,finishers,volunteers') bad.push(`${d}/${f}: header ${lines[0]}`);
        for (const l of lines.slice(1)) if (!row.test(l)) bad.push(`${d}/${f}: ${l.slice(0, 40)}`);
        files++;
      }
    }
    expect(bad.slice(0, 10)).toEqual([]);
    expect(files).toBeGreaterThan(500);
  });

  test('mergeLiveEvents adds, renames, closes and reopens events by parkrun id', () => {
    const country = { slug: 'testland', code: 999, name: 'Testland' };
    const { eventsDir } = lib.countryPaths(country.slug);
    const quiet = () => {};

    // Week 1: two Saturday events, plus a junior event and another country's event.
    let master = { events: { features: [
      feature(1, 'alpha', 999),
      feature(2, 'bravo', 999),
      feature(3, 'alpha-juniors', 999, 2),
      feature(4, 'elsewhere', 111),
    ] } };
    let res = lib.mergeLiveEvents(country, [], master, quiet);
    expect(res.added).toBe(2);
    expect(res.catalog.map((e) => e.eventname).sort()).toEqual(['alpha', 'bravo']);
    expect(fs.readFileSync(path.join(eventsDir, 'alpha.csv'), 'utf-8')).toBe(lib.CSV_HEADER);

    // Give bravo some history, then drop it from the feed: it must be marked closed
    // with closedDate taken from its last run.
    fs.appendFileSync(path.join(eventsDir, 'bravo.csv'), '1,2026-11-28,50,5,,,,\n2,2026-12-05,60,6,,,,\n');
    master = { events: { features: [feature(1, 'alpha', 999)] } };
    res = lib.mergeLiveEvents(country, res.catalog, master, quiet);
    const bravo = res.catalog.find((e) => e.id === 2);
    expect(res.closed).toBe(1);
    expect(bravo.status).toBe('closed');
    expect(bravo.closedDate).toBe('2026-12-05');

    // Rename alpha (same id, new URL slug): history file follows the new name.
    fs.appendFileSync(path.join(eventsDir, 'alpha.csv'), '1,2026-12-05,70,7,,,,\n');
    master = { events: { features: [feature(1, 'alphapark', 999), feature(2, 'bravo', 999)] } };
    res = lib.mergeLiveEvents(country, res.catalog, master, quiet);
    expect(res.renamed).toBe(1);
    expect(res.reopened).toBe(1);
    expect(fs.existsSync(path.join(eventsDir, 'alpha.csv'))).toBe(false);
    expect(fs.readFileSync(path.join(eventsDir, 'alphapark.csv'), 'utf-8')).toContain('2026-12-05,70');
    const reopened = res.catalog.find((e) => e.id === 2);
    expect(reopened.status).toBe('active');
    expect(reopened.closedDate).toBeUndefined();
  });

  test('run dates are accepted as ISO or DD/MM/YYYY, and impossible dates are rejected', () => {
    // parkrun.us shows "28/11/2026" like every other site; rows also carry data-date.
    expect(lib.normalizeRunDate('28/11/2026')).toBe('2026-11-28');
    expect(lib.normalizeRunDate('2026-11-28')).toBe('2026-11-28');
    expect(lib.normalizeRunDate(' 2/10/2004 ')).toBe('2004-10-02');
    // A US-style MM/DD date would be month 28: rejected rather than silently swapped.
    expect(lib.normalizeRunDate('11/28/2026')).toBe('');
    expect(lib.normalizeRunDate('31/02/2026')).toBe('');
    expect(lib.normalizeRunDate('')).toBe('');
    expect(lib.normalizeRunDate(undefined)).toBe('');
    expect(lib.rowToCsvLine({ event_number: 1, date: '2026-11-28', finishers: 3, volunteers: 1 }))
      .toBe('1,2026-11-28,3,1');
  });

  test('request scheduler slows down after WAF blocks and recovers after successes', async () => {
    let t = 0;
    const s = lib.createRequestScheduler(1000, { now: () => t, sleepFn: async (ms) => { t += ms; }, jitterMs: 0 });
    await s.waitForSlot();
    await s.waitForSlot();
    expect(t).toBe(1000); // second request waits one interval

    expect(s.onBlocked()).toBe(60000);
    expect(s.interval).toBe(1500);
    // Other requests that were in flight report the same block: no escalation.
    t += 1000;
    expect(s.onBlocked()).toBe(59000);
    expect(s.interval).toBe(1500);
    // Nobody may request during the cooldown.
    const before = t;
    await s.waitForSlot();
    expect(t).toBeGreaterThanOrEqual(before + 59000);
    // A second block straight after the cooldown doubles it.
    expect(s.onBlocked()).toBe(120000);
    expect(s.interval).toBe(2250);
    t += 120000;
    // Successes reset the strike count and gradually restore the base rate.
    for (let i = 0; i < 20; i++) s.onSuccess();
    expect(s.strikes).toBe(0);
    expect(s.interval).toBe(2025);
    for (let i = 0; i < 400; i++) s.onSuccess();
    expect(s.interval).toBe(1000);
    expect(s.onBlocked()).toBe(60000);
    // Bounded at both ends.
    for (let i = 0; i < 20; i++) { t += 400000; s.onBlocked(); }
    expect(s.interval).toBe(15000);
    expect(s.onBlocked()).toBeLessThanOrEqual(300000);
  });

  test('WAF guard gives up when this machine is refused outright, not on temporary blocks', () => {
    const { createWafGuard } = require('../../common/scripts/waf_guard');

    // GitHub Actions (Dec 2026): the very first event used up all its retries.
    const blocked = createWafGuard();
    blocked.onEventBlocked();
    expect(blocked.tripped).toBe(true);
    expect(blocked.reason).toMatch(/appears to be blocked/);

    // Home connection: a run that starts in a cooldown and then gets through
    // (Canada, straight after Japan) never trips, and neither do occasional
    // refused events between successful ones.
    const home = createWafGuard();
    home.onPageLoaded();
    for (let i = 0; i < 10; i++) {
      home.onEventBlocked();
      home.onEventBlocked();
      home.onPageLoaded();
    }
    expect(home.tripped).toBe(false);

    // Blocked mid-run: three refused events in a row.
    home.onEventBlocked();
    home.onEventBlocked();
    expect(home.tripped).toBe(false);
    home.onEventBlocked();
    expect(home.tripped).toBe(true);
    expect(home.reason).toMatch(/3 events in a row/);
  });

  test('a stopped request scheduler releases workers that are waiting out a cooldown', async () => {
    let t = 0;
    const s = lib.createRequestScheduler(1000, { now: () => t, sleepFn: async (ms) => { t += ms; }, jitterMs: 0 });
    await s.waitForSlot();
    s.onBlocked(); // 60 s cooldown
    const waiting = s.waitForSlot();
    s.stop();
    await expect(waiting).rejects.toThrow(lib.RUN_STOPPED);
    expect(t).toBeLessThan(60000); // gave up without sitting out the cooldown
    await expect(s.waitForSlot()).rejects.toThrow(lib.RUN_STOPPED);
  });

  test('both parkrun scrapers give up through the WAF guard with exit code 3', () => {
    const { WAF_BLOCKED_EXIT_CODE } = require('../../common/scripts/waf_guard');
    expect(WAF_BLOCKED_EXIT_CODE).toBe(3);
    for (const f of ['parkrun/scripts/update_weekly.js', 'parkrun-global/scripts/update_country.js']) {
      const src = fs.readFileSync(path.join(REPO, f), 'utf-8');
      expect(src, f).toContain("require('../../common/scripts/waf_guard')");
      expect(src, f).toContain('guard.onEventBlocked()');
      expect(src, f).toContain('guard.onPageLoaded()');
      expect(src, f).toContain('process.exit(WAF_BLOCKED_EXIT_CODE)');
    }
    const local = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_all_local.sh'), 'utf-8');
    expect(local).toMatch(/-eq 3/); // the local runner stops every country on a block
  });

  test('no parkrun scraping workflow runs on a schedule (parkrun blocks GitHub runners)', () => {
    const wfDir = path.join(REPO, '.github/workflows');
    const files = fs.readdirSync(wfDir).filter((f) => /^parkrun.*\.yml$/.test(f));
    const scheduled = files.filter((f) => {
      const body = fs.readFileSync(path.join(wfDir, f), 'utf-8');
      return /update_weekly\.js|update_country\.js|parkrun-global-update-country\.yml/.test(body) &&
        /^\s*schedule:/m.test(body);
    });
    expect(scheduled).toEqual([]);
  });

  test('data check flags stale data and runs that fetched only a few events', () => {
    const { assessCountry, addDays } = require('../scripts/check_freshness');
    const sat = '2026-12-19';
    const weeks = (n, last) => Array.from({ length: n }, (_, i) => addDays(last, -7 * (n - 1 - i)));
    const ranLastSat = () => weeks(4, sat);
    const missedLastSat = () => weeks(4, addDays(sat, -7));

    // Normal week: almost every regular event has last Saturday.
    const normal = [...Array(95)].map(ranLastSat).concat([...Array(5)].map(missedLastSat));
    expect(assessCountry(normal, sat).problems).toEqual([]);

    // The whole update was skipped: newest run is a week old.
    const stale = [...Array(100)].map(missedLastSat);
    expect(assessCountry(stale, sat).problems[0]).toMatch(/^stale/);
    expect(assessCountry(stale, sat, { maxMissedWeeks: 1 }).problems).toEqual([]);

    // 12 Dec 2026: a "successful" run that updated 5 of ~550 events.
    const partial = [...Array(5)].map(ranLastSat).concat([...Array(545)].map(missedLastSat));
    const r = assessCountry(partial, sat);
    expect(r.problems[0]).toMatch(/^partial: only 5 of 550/);

    // Small countries swing widely (Norway 8/14 in December): no coverage check.
    const small = [...Array(3)].map(ranLastSat).concat([...Array(11)].map(missedLastSat));
    expect(assessCountry(small, sat).problems).toEqual([]);

    // No data at all is stale, not a crash.
    expect(assessCountry([], sat).problems[0]).toMatch(/^stale: newest run none/);
  });

  test('data check reads the latest dates from event CSVs', () => {
    const { readRecentDates } = require('../scripts/check_freshness');
    // Its own folder: in a fully parallel run the shared TMP can already have
    // been removed by this file's afterAll in the same worker.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parkrun-fresh-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.csv'), 'event_number,date,finishers,volunteers\n1,2026-12-05,10,2\n2,2026-12-12,12,3\n');
      fs.writeFileSync(path.join(dir, 'b.csv'), 'event_number,date,finishers,volunteers\n');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
      const got = readRecentDates(dir).sort((x, y) => y.length - x.length);
      expect(got).toEqual([['2026-12-05', '2026-12-12'], []]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('GitHub checks the data every week and the local update reports the same check', () => {
    const wf = fs.readFileSync(path.join(REPO, '.github/workflows/parkrun-data-check.yml'), 'utf-8');
    expect(wf).toMatch(/^\s*schedule:\s*\n\s*- cron: '[^']+'/m);
    expect(wf).toContain('node parkrun-global/scripts/check_freshness.js');
    expect(wf).not.toMatch(/update_weekly\.js|update_country\.js/); // never scrapes from GitHub
    const local = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_all_local.sh'), 'utf-8');
    expect(local).toMatch(/if ! node parkrun-global\/scripts\/check_freshness\.js; then/);
    expect(local).toMatch(/\[ "\$failures" -gt 0 \] && .*exit 1/);
  });

  test('request counter reports requests per results page by host and type, ignoring our own aborts', () => {
    const { EventEmitter } = require('events');
    const { createRequestCounter } = require('../../common/scripts/request_counter');
    const counter = createRequestCounter();
    const page = new EventEmitter();
    counter.attach(page);
    const respond = (url, type) => page.emit('response', { url: () => url, status: () => 200, request: () => ({ resourceType: () => type }) });
    const fail = (errorText) => page.emit('requestfailed', { failure: () => ({ errorText }) });

    for (let i = 0; i < 2; i++) {
      respond('https://www.parkrun.co.nz/lowerhutt/results/eventhistory/', 'document');
      respond('https://www.parkrun.co.nz/js/app.js', 'script');
      respond('https://www.parkrun.co.nz/api/thing', 'xhr');
      respond('https://cdn.example.net/lib.js', 'script');
      respond('https://www.parkrun.com/parkrun-smart-cookie/', 'document'); // a frame
      fail('net::ERR_FAILED'); // an image the scraper's route filter aborted
    }
    respond('data:image/png;base64,AAAA', 'image'); // no host: ignored
    fail('net::ERR_CONNECTION_RESET');

    const s = counter.summary('www.parkrun.co.nz');
    expect(s.pages).toBe(2);
    expect(s.perPage).toBe(3);
    expect(s.failed).toBe(1);
    expect(s.hosts.map((h) => [h.host, h.total])).toEqual([['www.parkrun.co.nz', 6], ['cdn.example.net', 2], ['www.parkrun.com', 2]]);
    expect(s.otherDocuments).toEqual(['200 https://www.parkrun.com/parkrun-smart-cookie/ x2']);
    expect(s.hosts[0].byType).toEqual({ document: 2, script: 2, xhr: 2 });
    expect(counter.report('www.parkrun.co.nz')).toMatch(/www\.parkrun\.co\.nz\s+6 .*3\.0 per page/);

    // Both scrapers and the local update offer it, and only when asked.
    for (const f of ['parkrun/scripts/update_weekly.js', 'parkrun-global/scripts/update_country.js']) {
      const src = fs.readFileSync(path.join(REPO, f), 'utf-8');
      expect(src, f).toContain("hasFlag('--count-requests')".replace('hasFlag', f.includes('global') ? 'args.has' : 'hasFlag'));
      expect(src, f).toContain('COUNT_REQUESTS ? createRequestCounter() : null');
      expect(src, f).toContain('if (requestCounter) requestCounter.attach(page);');
    }
    const local = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_all_local.sh'), 'utf-8');
    expect(local).toContain('--count-requests) SCRAPER_OPTS+=(--count-requests)');
  });

  test('page filter lets through only the results page, its stylesheets and the WAF check', () => {
    const { isAllowedRequest } = require('../../common/scripts/page_filter');
    const main = 'www.parkrun.lt';
    const ok = (url, type, nav = false) => isAllowedRequest(url, type, nav, main);
    expect(ok('https://www.parkrun.lt/vingis/results/eventhistory/', 'document', true)).toBe(true);
    // Measured Dec 2026: this frame is behind the same WAF, doubling each event's cost.
    expect(ok('https://www.parkrun.com/parkrun-smart-cookie/', 'document')).toBe(false);
    expect(ok('https://www.parkrun.com/parkrun-smart-cookie/', 'document', true)).toBe(false);
    // Needed: numbers are in each cell twice and CSS hides one copy ("7575" otherwise).
    expect(ok('https://static.parkrun.com/css/main.css?v=123', 'stylesheet')).toBe(true);
    expect(ok('https://fonts.googleapis.com/css?family=Montserrat', 'stylesheet')).toBe(true);
    expect(ok('https://www.parkrun.lt/some.css', 'stylesheet')).toBe(false);
    expect(ok('https://www.parkrun.com/some.css', 'stylesheet')).toBe(false);
    // Scripts, data and media are not needed.
    expect(ok('https://static.parkrun.com/js/app.js', 'script')).toBe(false);
    expect(ok('https://static.zdassets.com/ekr/snippet.js', 'script')).toBe(false);
    expect(ok('https://parkrun.zendesk.com/embeddable/config', 'fetch')).toBe(false);
    expect(ok('https://www.parkrun.lt/api/x', 'xhr')).toBe(false);
    expect(ok('https://static.parkrun.com/img/logo.png', 'image')).toBe(false);
    // The WAF's own challenge runs as it would for a visitor.
    expect(ok('https://abc.eu-west-1.token.awswaf.com/abc/challenge.js', 'script')).toBe(true);
    expect(ok('https://abc.eu-west-1.token.awswaf.com/abc/verify', 'fetch')).toBe(true);
    expect(ok('not a url', 'document', true)).toBe(false);

    for (const f of ['parkrun/scripts/update_weekly.js', 'parkrun-global/scripts/update_country.js']) {
      const src = fs.readFileSync(path.join(REPO, f), 'utf-8');
      expect(src, f).toContain('await allowOnlyResultsPage(page, ');
      expect(src, f).not.toMatch(/\*\*\/\*\.\{png,jpg/); // the old filter that let CSS and scripts through
    }
  });

  test('scraper log lines carry a timestamp, and the local summary still finds failed events', () => {
    const { withStamp, timestampConsole } = require('../../common/scripts/log_time');
    const t = new Date(2026, 11, 20, 18, 5, 9);
    expect(withStamp(['[W1] [3/9] vingis: up to date'], t)).toEqual(['[18:05:09] [W1] [3/9] vingis: up to date']);
    expect(withStamp(['\nLithuania done in 0.1 min'], t)).toEqual(['\n[18:05:09] Lithuania done in 0.1 min']);
    expect(withStamp([{ a: 1 }], t)).toEqual(['[18:05:09]', { a: 1 }]);

    const lines = [];
    const fake = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    timestampConsole(fake);
    fake.log('Failed events:', 'a, b');
    fake.error('x');
    expect(lines[0]).toMatch(/^\[\d\d:\d\d:\d\d\] Failed events: a, b$/);
    expect(lines[1]).toMatch(/^\[\d\d:\d\d:\d\d\] x$/);

    for (const f of ['parkrun/scripts/update_weekly.js', 'parkrun-global/scripts/update_country.js']) {
      expect(fs.readFileSync(path.join(REPO, f), 'utf-8'), f).toContain("require('../../common/scripts/log_time').timestampConsole()");
    }
    const local = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_all_local.sh'), 'utf-8');
    expect(local).toContain("grep -hE '^(\\[[0-9:]{8}\\] )?(Failed events|Refused by the WAF):'");
  });

  test('results rows are read from row attributes, without CSS and without names', async ({ page }) => {
    // 21 Dec 2026: on 7 pages the stylesheet hid neither copy of each number, and
    // innerText stored 523523 finishers and 4141 volunteers for 523 and 41.
    const { readResultsRows, parseRows } = require('../../common/scripts/results_rows');
    const num = (n) => `<td class="Results-table-td Results--grey"><span class="Results-hideTablet">${n}</span>` +
      `<span class="Results-tablet hideDetailed">${n}</span><span class="Results-tablet detailed"> finishers </span></td>`;
    const row = (attrs, n, date, fin, vol) => `<tr class="Results-table-row"${attrs}>` +
      `<td class="Results-table-td Results-table-td--position"><a href="../${n}">${n}</a></td>` +
      `<td class="Results-table-td"><div class="compact"><a href="../${n}"><span class="format-date">${date}</span></a></div>` +
      '<div class="detailed Results-mobile"><div><a href="/x/parkrunner/1/">Alex EXAMPLE</a> (M) 18:13</div></div></td>' +
      `${num(fin)}${num(vol)}<td>first finisher Alex EXAMPLE</td></tr>`;
    const table = (rows) => `<!DOCTYPE html><html><body><table class="Results-table"><tbody>${rows}</tbody></table></body></html>`;

    await page.setContent(table(
      row(' data-parkrun="868" data-date="2026-12-19" data-finishers="523" data-volunteers="41"', 868, '2026-12-19', 523, 41) +
      '<tr><td colspan="2">not a run</td></tr>' +
      // Without the attributes, the first copy of each number is used.
      row('', 867, '2026-12-12', 260, 52)));
    expect(await page.$eval('table.Results-table tbody td:nth-child(3)', (td) => td.innerText)).toMatch(/^523523/); // the old misread
    const rows = await readResultsRows(page);
    expect(rows).toEqual([
      { eventNumber: 868, date: '2026-12-19', finishers: 523, volunteers: 41 },
      { eventNumber: 867, date: '2026-12-12', finishers: 260, volunteers: 52 },
    ]);
    expect(JSON.stringify(rows)).not.toContain('EXAMPLE');

    // Anything unrecognised stops the event instead of storing a guess.
    await page.setContent(table('<tr><td>12</td><td>01/02/2020</td><td>34</td><td>5</td></tr>'));
    await expect(readResultsRows(page)).rejects.toThrow(/Unrecognised run number/);
    expect(() => parseRows([{ number: '5', date: '2020-01-04', finishers: '7575 finishers', volunteers: '9' }])).toThrow(/finishers/);
    expect(() => parseRows([{ number: '5', date: null, finishers: '75', volunteers: '9' }])).toThrow(/No date/);
    expect(parseRows([{ number: '1', date: '2004-10-02', finishers: '13', volunteers: '' }])[0].volunteers).toBe(0);

    for (const f of ['parkrun/scripts/update_weekly.js', 'parkrun-global/scripts/update_country.js']) {
      const src = fs.readFileSync(path.join(REPO, f), 'utf-8');
      expect(src, f).toContain('for (const r of await readResultsRows(page))');
      expect(src, f).not.toContain('innerText');
    }
  });

  test('data check flags runs whose counts were read twice over, but not real counts like 22 and 11', () => {
    const { findDoubledCounts } = require('../scripts/check_freshness');
    const run = (n, date, f, v) => ({ event_number: String(n), date, finishers: String(f), volunteers: String(v) });
    const history = (sizes) => sizes.map((f, i) => run(i + 1, `2026-10-${String(i + 1).padStart(2, '0')}`, f, 10));
    const events = [
      { event: 'bramhall', rows: [...history([320, 330, 310, 340]), run(5, '2026-12-19', 523523, 4141)] },
      { event: 'claudy', rows: [...history([30, 33, 28]), run(4, '2026-12-19', 2222, 1212)] },
      { event: 'olawa', rows: [...history([20, 22, 21]), run(4, '2026-12-19', 1919, 0)] }, // "00" volunteers stored as 0
      { event: 'burrum', rows: [...history([27, 17, 13]), run(4, '2026-12-19', 22, 11)] }, // real
      { event: 'special', rows: [...history([120, 130, 125]), run(4, '2026-12-19', 1111, 17)] }, // volunteers not doubled
      { event: 'old', rows: [run(1, '2016-01-02', 20, 9), run(2, '2016-01-09', 20, 9), run(3, '2016-01-16', 20, 9), run(4, '2016-01-23', 9999, 99)] },
      { event: 'new', rows: [run(1, '2026-12-12', 10, 5), run(2, '2026-12-19', 5555, 55)] }, // too little history to judge
    ];
    expect(findDoubledCounts(events, '2026-11-22')).toEqual([
      'bramhall #5 2026-12-19 (523523/4141)',
      'claudy #4 2026-12-19 (2222/1212)',
      'olawa #4 2026-12-19 (1919/0)',
    ]);
  });

  test('the Worldwide scraper can re-fetch just the named events', () => {
    const src = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_country.js'), 'utf-8');
    expect(src).toContain("if (ONLY_EVENTS && !ONLY_EVENTS.has(ev.eventname)) continue;");
    expect(src).toMatch(/--events: not in the/);
  });

  test('the local update fetches Worldwide Australia only for events it has no data for', () => {
    const local = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_all_local.sh'), 'utf-8');
    expect(local).toMatch(/update_country\.js --country australia --backfill-only/);
    const src = fs.readFileSync(path.join(REPO, 'parkrun-global/scripts/update_country.js'), 'utf-8');
    expect(src).toMatch(/if \(!last\) needs = true;[^\n]*\n\s*else if \(BACKFILL_ONLY\) needs = false;/);
  });

  test('every active country has a manual workflow; closed countries have none', () => {
    const wfDir = path.join(REPO, '.github/workflows');
    for (const c of lib.loadCountries()) {
      const exists = fs.existsSync(path.join(wfDir, `parkrun-global-${c.slug}.yml`));
      expect(exists, c.slug).toBe(c.status === 'active');
    }
  });

  test('the four pre-2020 Australian events recovered via Wayback are identical in both apps', () => {
    for (const name of ['brokenhill', 'doomadgee', 'townofseaside', 'woodford']) {
      const g = fs.readFileSync(path.join(REPO, 'parkrun-global/data/australia/events', `${name}.csv`), 'utf-8');
      const a = fs.readFileSync(path.join(REPO, 'parkrun/data/events', `${name}.csv`), 'utf-8');
      expect(a, name).toBe(g);
    }
  });
});
