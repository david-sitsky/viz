// Mobile / responsive tests for parkrun-global.
// Uses Playwright device emulation (touch, mobile UA, device pixel ratio) rather than
// only a resized desktop window. Expected values are derived from the loaded data so
// the tests keep working as more countries are downloaded.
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
  if (!tour) {
    await page.addInitScript(() => window.localStorage.setItem('hasSeenParkrunGlobalTour', 'true'));
  } else {
    await page.addInitScript(() => window.localStorage.removeItem('hasSeenParkrunGlobalTour'));
  }
  await page.goto('/parkrun-global/index.html');
  await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
  await page.waitForFunction(() => window.app && window.app.data && window.app.map && window.app.map.fitMode);
  return errors;
}

// Venue with the most finishers in a given week (or overall last active week).
async function busiestVenue(page) {
  return page.evaluate(() => {
    const d = window.app.data;
    const m = d.metadata;
    let week = m.totalWeeks - 1;
    while (week > 0 && m.weekStats[week].finishers === 0) week--;
    let best = null;
    for (const [id, series] of d.eventWeeklyFinishers) {
      const ev = d.eventMap.get(id);
      if (!best || series[week] > best.fin) best = { id, fin: series[week] };
    }
    const ev = d.eventMap.get(best.id);
    return {
      week, id: best.id, fin: best.fin, shortName: ev.shortName, longName: ev.longName,
      eventname: ev.eventname, lon: ev.lon, lat: ev.lat, date: m.weekStats[week].date,
    };
  });
}

// Share of all finishers whose venue is drawn inside the unobstructed map area.
async function visibleFinisherShare(page) {
  return page.evaluate(() => {
    const d = window.app.data;
    const map = window.app.map.map;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const compact = document.body.classList.contains('compact');
    const top = compact ? r('stats-bar').bottom : 0;
    const bottom = compact ? r('bottom-panel').top : H;
    const left = compact ? 0 : r('top-left-panel').right;
    const totals = new Map();
    for (let i = 0; i < d.eventIds.length; i++) totals.set(d.eventIds[i], (totals.get(d.eventIds[i]) || 0) + d.finishers[i]);
    let inside = 0, all = 0;
    for (const ev of d.metadata.events) {
      const t = totals.get(ev.id) || 0;
      if (!t) continue;
      all += t;
      // Any world copy counts.
      for (const dx of [-360, 0, 360]) {
        const p = map.project([ev.lon + dx, ev.lat]);
        if (p.x >= left && p.x <= W && p.y >= top && p.y <= bottom) { inside += t; break; }
      }
    }
    return all ? inside / all : 0;
  });
}

test.describe('parkrun-global on a phone (iPhone 13)', () => {
  test.use(device('iPhone 13'));

  test('portrait layout: stats bar and chart panel visible, settings and desktop charts hidden', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.locator('#stats-bar')).toBeVisible();
    await expect(page.locator('#bottom-panel')).toBeVisible();
    for (const id of ['#legend-card', '#growth-card', '#weekly-chart-card', '#controls', '#filter-panel']) {
      await expect(page.locator(id)).not.toBeVisible();
    }
    const stats = await page.locator('#stats-bar').boundingBox();
    const bottom = await page.locator('#bottom-panel').boundingBox();
    const vp = page.viewportSize();
    expect(stats.height).toBeLessThanOrEqual(130);
    // Panels stay on screen and leave a usable strip of map between them.
    expect(stats.x).toBeGreaterThanOrEqual(0);
    expect(stats.x + stats.width).toBeLessThanOrEqual(vp.width + 1);
    expect(bottom.y + bottom.height).toBeLessThanOrEqual(vp.height + 1);
    expect(bottom.y - (stats.y + stats.height)).toBeGreaterThan(250);
    // Touch device: emulation really is mobile.
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(errors).toEqual([]);
  });

  test('map is framed on the busiest regions between the top and bottom panels', async ({ page }) => {
    await openApp(page);
    // A phone is too narrow for New Zealand-to-USA at once, so the busiest window is shown.
    const state = await page.evaluate(() => ({
      mode: window.app.map.fitMode,
      zoom: window.app.map.map.getZoom(),
    }));
    expect(['all', 'window']).toContain(state.mode);
    expect(await visibleFinisherShare(page)).toBeGreaterThan(0.6);

    // The single busiest venue is on screen and not hidden behind a panel.
    const v = await busiestVenue(page);
    const pt = await page.evaluate((v) => window.app.map.map.project([v.lon, v.lat]), v);
    const stats = await page.locator('#stats-bar').boundingBox();
    const bottom = await page.locator('#bottom-panel').boundingBox();
    expect(pt.x).toBeGreaterThan(0);
    expect(pt.x).toBeLessThan(page.viewportSize().width);
    expect(pt.y).toBeGreaterThan(stats.y + stats.height);
    expect(pt.y).toBeLessThan(bottom.y);
  });

  test('settings drawer opens and closes by tap and never covers the chart panel', async ({ page }) => {
    await openApp(page);
    const settings = page.locator('#btn-settings');
    await settings.tap();
    await expect(page.locator('#legend-card')).toBeVisible();
    await expect(page.locator('#controls')).toBeVisible();
    await expect(page.locator('#filter-panel')).toBeVisible();
    await expect(page.locator('#growth-card')).not.toBeVisible();

    const panel = await page.evaluate(() => document.getElementById('settings-sheet').getBoundingClientRect().bottom);
    const bottom = await page.locator('#bottom-panel').boundingBox();
    expect(panel).toBeLessThanOrEqual(bottom.y + 1);
    // The turnout scale is a collapsed one-line section inside the sheet.
    expect(await page.locator('#legend-card').evaluate((el) => el.open)).toBe(false);

    // The last country can be scrolled to and toggled by touch.
    const boxes = page.locator('#filter-content input[type="checkbox"]');
    const n = await boxes.count();
    const last = boxes.nth(n - 1);
    await last.scrollIntoViewIfNeeded();
    await last.tap();
    await expect(last).not.toBeChecked();
    expect(await page.evaluate(() => window.app.selectedStateIds.size)).toBe(n - 1);
    await last.tap();
    await expect(last).toBeChecked();

    await settings.tap();
    await expect(page.locator('#legend-card')).not.toBeVisible();
    await expect(page.locator('#filter-panel')).not.toBeVisible();
  });

  test('country filter by touch recalculates the start date and totals', async ({ page }) => {
    await openApp(page);
    await page.locator('#btn-settings').tap();
    await page.locator('#btn-deselect-all').tap();
    await expect(page.locator('#weekly-card-val')).toHaveText('0');

    const target = await page.evaluate(() => {
      const d = window.app.data;
      const R = d.numRegions;
      const last = d.metadata.totalWeeks - 1;
      let best = 0;
      for (let r = 0; r < R; r++) {
        if (d.weeklyCumulativeByState[last * R + r] > d.weeklyCumulativeByState[last * R + best]) best = r;
      }
      let first = 0;
      while (first < last && d.weeklyActiveByState[first * R + best] === 0) first++;
      return { idx: best, first, total: d.weeklyCumulativeByState[last * R + best] };
    });
    const box = page.locator(`#filter-content input[type="checkbox"][value="${target.idx}"]`);
    await box.scrollIntoViewIfNeeded();
    await box.tap();
    await expect(page.locator('#scrubber')).toHaveValue(String(target.first));

    const max = await page.locator('#scrubber').getAttribute('max');
    await page.locator('#scrubber').fill(max);
    await page.locator('#scrubber').dispatchEvent('input');
    await expect(page.locator('#growth-bottom-val')).toContainText(target.total.toLocaleString('en-US'));
    await page.locator('#btn-select-all').tap();
  });

  test('bottom chart tabs switch between growth and weekly graphs by tap', async ({ page }) => {
    await openApp(page);
    await page.locator('#chart-toggle').tap();
    const tabGrowth = page.locator('#tab-btn-growth');
    const tabWeekly = page.locator('#tab-btn-weekly-plot');
    await expect(tabGrowth).toHaveClass(/active/);
    await expect(page.locator('#bottom-view-growth')).toBeVisible();
    await expect(page.locator('#growth-canvas-bottom')).toBeVisible();

    const scrubber = page.locator('#scrubber');
    const max = parseInt(await scrubber.getAttribute('max'), 10);
    await scrubber.fill(String(Math.floor(max * 0.8)));
    await scrubber.dispatchEvent('input');
    await expect(page.locator('#growth-bottom-val')).not.toHaveText('0');

    await tabWeekly.tap();
    await expect(tabWeekly).toHaveClass(/active/);
    await expect(page.locator('#bottom-view-weekly-plot')).toBeVisible();
    await expect(page.locator('#bottom-view-growth')).not.toBeVisible();
    await expect(page.locator('#weekly-canvas-bottom')).toBeVisible();

    await tabGrowth.tap();
    await expect(tabGrowth).toHaveClass(/active/);
    await expect(page.locator('#bottom-view-growth')).toBeVisible();
  });

  test('tapping a venue pins a popup that filters the charts until closed', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await page.locator('#scrubber').fill(String(v.week));
    await page.locator('#scrubber').dispatchEvent('input');
    const before = await page.locator('#stat-established').textContent();

    // On touch devices a hover is a tap: it must pin the popup.
    await page.evaluate((v) => {
      window.app.map._handleHover({
        object: {
          eventId: v.id, placename: v.shortName, name: v.longName, eventname: v.eventname,
          lon: v.lon, lat: v.lat, finishers: v.fin, date: v.date,
        },
        index: 0, x: 150, y: 300,
      });
    }, v);

    const tooltip = page.locator('#map-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(page.locator('#tooltip-close')).toBeVisible();
    await expect(page.locator('#stat-established')).toHaveText('1');
    await expect(page.locator('#growth-bottom-title')).toContainText(`(${v.shortName})`);
    await expect(page.locator('#weekly-bottom-title')).toContainText(`(${v.shortName})`);

    // The popup fits on the phone screen.
    const box = await tooltip.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width + 1);

    await page.locator('#tooltip-close').tap();
    await expect(tooltip).not.toBeVisible();
    await expect(page.locator('#stat-established')).toHaveText(before);
    await expect(page.locator('#growth-bottom-title')).toHaveText('All-Time Growth');
  });

  test('year watermark is centred between the top and bottom panels', async ({ page }) => {
    await openApp(page);
    const week = await page.evaluate(() => {
      const ws = window.app.data.metadata.weekStats;
      for (let w = 1; w < ws.length; w++) if (ws[w].date.slice(0, 4) !== ws[w - 1].date.slice(0, 4)) return w;
      return 0;
    });
    await page.locator('#scrubber').fill(String(week));
    await page.locator('#scrubber').dispatchEvent('input');
    const wm = page.locator('#year-watermark');
    await expect(wm).not.toHaveText('');
    const box = await wm.boundingBox();
    const stats = await page.locator('#stats-bar').boundingBox();
    const bottom = await page.locator('#bottom-panel').boundingBox();
    const above = box.y - (stats.y + stats.height);
    const below = bottom.y - (box.y + box.height);
    expect(Math.abs(above - below)).toBeLessThan(40);
    expect(Math.abs(box.x + box.width / 2 - page.viewportSize().width / 2)).toBeLessThan(10);
  });

  test('first-visit help tour shows the mobile steps in order', async ({ page }) => {
    await openApp(page, { tour: true });
    const popover = page.locator('.driver-popover');
    await expect(popover).toBeVisible({ timeout: 6000 });
    const titles = ['Welcome', 'Play the Timeline', 'Interactive Graphs', 'Filter by Single Venue',
      'Settings', 'Filter by Country', 'Adjust Speed', 'Back to Home'];
    for (let i = 0; i < titles.length; i++) {
      await expect(popover.locator('.driver-popover-title')).toHaveText(titles[i]);
      if (titles[i] === 'Filter by Country') {
        expect(await page.locator('#mobile-toggle').evaluate((el) => el.checked)).toBe(true);
      }
      if (titles[i] === 'Back to Home') {
        expect(await page.locator('#mobile-toggle').evaluate((el) => el.checked)).toBe(false);
      }
      await popover.locator('.driver-popover-next-btn').tap();
    }
    await expect(popover).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('hasSeenParkrunGlobalTour'))).toBe('true');
  });

  test('playback runs on a phone without errors', async ({ page }) => {
    const errors = await openApp(page);
    const before = await page.evaluate(() => window.app.currentWeek);
    await page.locator('#btn-play').tap();
    await page.waitForTimeout(1200);
    await page.locator('#btn-play').tap();
    expect(await page.evaluate(() => window.app.currentWeek)).toBeGreaterThan(before);
    expect(errors).toEqual([]);
  });
});

test.describe('parkrun-global on an Android phone (Pixel 7)', () => {
  test.use(device('Pixel 7'));

  test('loads, frames the map between panels and has no horizontal overflow', async ({ page }) => {
    const errors = await openApp(page);
    expect(await visibleFinisherShare(page)).toBeGreaterThan(0.6);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
});

test.describe('parkrun-global when a phone is rotated', () => {
  test.use(device('iPhone 13'));

  test('rotating to landscape and back re-frames the map and keeps the compact layout', async ({ page }) => {
    const errors = await openApp(page);
    const portrait = page.viewportSize();
    await expect(page.locator('#bottom-panel')).toBeVisible();

    await page.setViewportSize({ width: portrait.height, height: portrait.width });
    await expect(page.locator('body')).toHaveClass(/landscape/);
    await expect(page.locator('#bottom-panel')).toBeVisible();
    await expect(page.locator('#growth-card')).not.toBeVisible();
    await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
    expect(await visibleFinisherShare(page)).toBeGreaterThan(0.6);

    await page.setViewportSize(portrait);
    await expect(page.locator('#bottom-panel')).toBeVisible();
    await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
    expect(await visibleFinisherShare(page)).toBeGreaterThan(0.6);
    expect(errors).toEqual([]);
  });

  test('a map the user has moved is not re-framed on rotation', async ({ page }) => {
    await openApp(page);
    await page.evaluate(() => {
      const m = window.app.map.map;
      // Simulate a user gesture (events with originalEvent mark the map as moved).
      m.fire('dragstart', { originalEvent: new Event('touchstart') });
      m.jumpTo({ center: [2.35, 48.85], zoom: 6 });
    });
    const portrait = page.viewportSize();
    await page.setViewportSize({ width: portrait.height, height: portrait.width });
    await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
    const c = await page.evaluate(() => ({ ...window.app.map.map.getCenter(), z: window.app.map.map.getZoom() }));
    expect(c.z).toBeCloseTo(6, 1);
    expect(c.lng).toBeCloseTo(2.35, 0);
  });
});

test.describe('parkrun-global on a tablet (iPad)', () => {
  test.use(device('iPad (gen 7)'));

  test('desktop-style side panel with the busiest regions framed beside it', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.locator('#growth-card')).toBeVisible();
    await expect(page.locator('#weekly-chart-card')).toBeVisible();
    await expect(page.locator('#bottom-panel')).not.toBeVisible();
    expect(await visibleFinisherShare(page)).toBeGreaterThan(0.5);
    expect(errors).toEqual([]);
  });
});

// Layout behaviour shared with ../parkrun (top bar, chart strip, settings sheet,
// landscape alignment, small phones) is tested for both apps in
// common/tests/compact_layout.spec.js.
