// Parkrun Australia on real device profiles (touch, mobile UA, pixel ratio).
// The layout shared with parkrun-global is covered for both apps in
// common/tests/compact_layout.spec.js; these tests cover Australian specifics.
// Expected values are derived from the loaded data so weekly updates keep passing.
const { test, expect, devices } = require('../../common/tests/test');

// The page pulls MapLibre/deck.gl from a CDN; under a fully parallel run that can be slow.
test.describe.configure({ timeout: 60000 });

// Device descriptors carry defaultBrowserType, which cannot be set inside a describe.
const device = (name) => {
  const { defaultBrowserType, ...rest } = devices[name];
  return rest;
};

async function openApp(page, { tour = false } = {}) {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((tour) => {
    if (tour) {
      window.localStorage.removeItem('hasSeenParkrunTour');
      window.localStorage.removeItem('parkrun_help_seen');
    } else {
      window.localStorage.setItem('hasSeenParkrunTour', 'true');
    }
  }, tour);
  await page.goto('/parkrun/index.html');
  await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
  await page.waitForFunction(() => window.app && window.app.map && window.app.map.fitMode);
  return errors;
}

// Venues drawn outside the part of the map the panels leave visible.
async function venuesOutsideVisibleArea(page) {
  return page.evaluate(() => {
    const map = window.app.map.map;
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const compact = document.body.classList.contains('compact');
    const top = compact ? r('stats-bar').bottom : 0;
    const bottom = compact ? r('bottom-panel').top : window.innerHeight;
    const left = compact ? 0 : r('top-left-panel').right;
    return window.app.data.metadata.events
      .filter((ev) => {
        const p = map.project([ev.lon, ev.lat]);
        return p.x < left || p.x > window.innerWidth || p.y < top || p.y > bottom;
      })
      .map((ev) => ev.eventname);
  });
}

test.describe('Parkrun Australia on an iPhone', () => {
  test.use(device('iPhone 13'));

  test('a real tap on a venue circle pins its popup and filters the stats until closed', async ({ page }) => {
    const errors = await openApp(page);
    const scrubber = page.locator('#scrubber');
    await scrubber.fill(await scrubber.getAttribute('max'));
    await scrubber.dispatchEvent('input');
    const before = await page.locator('#stat-established').textContent();

    // The most isolated open venue on screen, so the tap cannot pick a neighbour.
    const target = await page.evaluate(() => {
      const map = window.app.map.map;
      const top = document.getElementById('stats-bar').getBoundingClientRect().bottom + 20;
      const bottom = document.getElementById('bottom-panel').getBoundingClientRect().top - 20;
      const pts = window.app.data.metadata.events.map((ev) => ({ ev, p: map.project([ev.lon, ev.lat]) }));
      const week = window.app.currentWeek;
      const active = pts.filter(({ ev, p }) => (window.app.data.eventWeeklyFinishers.get(ev.id)?.[week] || 0) > 0 &&
        p.x > 30 && p.x < window.innerWidth - 30 && p.y > top && p.y < bottom);
      let lonely = null;
      let best = 0;
      for (const a of active) {
        const gap = Math.min(...pts.filter((b) => b !== a).map(({ p }) => Math.hypot(p.x - a.p.x, p.y - a.p.y)));
        if (gap > best) { best = gap; lonely = a; }
      }
      return lonely ? { x: lonely.p.x, y: lonely.p.y, name: lonely.ev.shortName || lonely.ev.longName } : null;
    });
    expect(target).not.toBeNull();

    await page.touchscreen.tap(target.x, target.y);
    const tooltip = page.locator('#map-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(page.locator('#tooltip-close')).toBeVisible();
    await expect(page.locator('#tooltip-title')).toContainText(target.name);
    await expect(page.locator('#stat-established')).toHaveText('1');
    // The collapsed chart strip follows the selected venue.
    await expect(page.locator('#summary-growth-val')).toHaveText(await page.locator('#growth-bottom-val').textContent());
    const box = await tooltip.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1);

    await page.locator('#tooltip-close').tap();
    await expect(tooltip).not.toBeVisible();
    await expect(page.locator('#stat-established')).toHaveText(before);
    expect(errors).toEqual([]);
  });

  test('the first-visit help tour fits the phone layout and leaves settings closed', async ({ page }) => {
    await openApp(page, { tour: true });
    const popover = page.locator('.driver-popover');
    await expect(popover).toBeVisible({ timeout: 6000 });
    const titles = [];
    for (let i = 0; i < 20; i++) {
      const title = await popover.locator('.driver-popover-title').innerText();
      titles.push(title);
      // Steps about settings open the sheet; the others keep it closed.
      const open = await page.locator('#mobile-toggle').evaluate((el) => el.checked);
      expect(open, title).toBe(title.startsWith('Filter by State') || title === 'Adjust Speed');
      const b = await popover.boundingBox();
      expect(b.x, title).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width, title).toBeLessThanOrEqual(page.viewportSize().width + 1);
      await popover.locator('.driver-popover-next-btn').tap();
      // Wait for the next step (a new title) or the end of the tour.
      await page.waitForFunction((prev) => {
        const t = document.querySelector('.driver-popover-title');
        return !t || t.textContent !== prev;
      }, title);
      if (!(await popover.count())) break;
      await page.waitForTimeout(300); // let the popover settle on its new target
    }
    expect(titles[0]).toBe('Welcome');
    expect(titles).toContain('Interactive Graphs');
    expect(titles).not.toContain('All-Time Growth');
    expect(titles[titles.length - 1]).toBe('Back to Home');
    expect(await page.locator('#mobile-toggle').evaluate((el) => el.checked)).toBe(false);
    expect(await page.evaluate(() => localStorage.getItem('hasSeenParkrunTour'))).toBe('true');
  });
});

test.describe('Parkrun Australia on an Android phone (Pixel 7)', () => {
  test.use(device('Pixel 7'));

  test('frames every venue between the panels with no horizontal overflow', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.locator('body')).toHaveClass(/compact/);
    expect(await page.evaluate(() => window.app.map.fitMode)).toBe('all');
    expect(await venuesOutsideVisibleArea(page)).toEqual([]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
});

test.describe('Parkrun Australia on a tablet (iPad)', () => {
  test.use(device('iPad (gen 7)'));

  test('keeps the side panel with charts and frames every venue beside it', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.locator('body')).not.toHaveClass(/compact/);
    await expect(page.locator('#growth-card')).toBeVisible();
    await expect(page.locator('#weekly-chart-card')).toBeVisible();
    await expect(page.locator('#bottom-panel')).not.toBeVisible();
    expect(await venuesOutsideVisibleArea(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test.describe('Parkrun Australia charts', () => {
  test('the COVID band covers the Australian pause, 14 Mar to 17 Oct 2020', async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(() => {
      const c = window.app.growthChart;
      const start = window.app.data.metadata.startDate;
      const weekOf = (iso) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / (7 * 864e5));
      const charts = [window.app.growthChart, window.app.growthChartBottom, window.app.weeklyChart, window.app.weeklyChartBottom];
      return {
        ends: charts.map((ch) => ch.covidEnd),
        startIdx: c._weekIndexOf(c.covidStart),
        endIdx: c._weekIndexOf(c.covidEnd),
        expectStart: weekOf('2020-03-14'),
        expectEnd: weekOf('2020-10-17'),
        // The band is the pause: every week in it is a tiny fraction of the week before
        // (a few events restarted early in places with no local cases).
        before: window.app.data.metadata.weekStats[weekOf('2020-03-14')].finishers,
        busiestInBand: Math.max(...window.app.data.metadata.weekStats
          .slice(weekOf('2020-03-21'), weekOf('2020-10-17')).map((w) => w.finishers)),
      };
    });
    expect(r.ends).toEqual(['2020-10-17', '2020-10-17', '2020-10-17', '2020-10-17']);
    expect(r.startIdx).toBe(r.expectStart);
    expect(r.endIdx).toBe(r.expectEnd);
    expect(r.busiestInBand).toBeLessThan(r.before * 0.02);
  });
});
