// Phone layout shared by both parkrun apps (common/compact_layout.css,
// common/js/compact_panels.js, common/js/map_framing.js), tested against each app.
// Uses Playwright device emulation (touch, mobile UA, pixel ratio).
const { test, expect, devices } = require('@playwright/test');

// The pages pull MapLibre/deck.gl from a CDN; under a fully parallel run that can be slow.
test.describe.configure({ timeout: 60000 });

const APPS = [
  { name: 'Parkrun Australia', path: '/parkrun/index.html', tourKey: 'hasSeenParkrunTour' },
  { name: 'Parkrun Worldwide', path: '/parkrun-global/index.html', tourKey: 'hasSeenParkrunGlobalTour' },
];

// Device descriptors carry defaultBrowserType, which cannot be set inside a describe.
const device = (name) => {
  const { defaultBrowserType, ...rest } = devices[name];
  return rest;
};

async function openApp(page, app) {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((key) => window.localStorage.setItem(key, 'true'), app.tourKey);
  await page.goto(app.path);
  await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
  await page.waitForFunction(() => window.app && window.app.data && window.app.map && window.app.map.fitMode);
  return errors;
}

// Venues drawn outside the part of the map the panels leave visible (any world copy counts).
async function venuesOutsideVisibleArea(page) {
  return page.evaluate(() => {
    const map = window.app.map.map;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const compact = document.body.classList.contains('compact');
    const top = compact ? r('stats-bar').bottom : 0;
    const bottom = compact ? r('bottom-panel').top : H;
    const left = compact ? 0 : r('top-left-panel').right;
    const out = [];
    for (const ev of window.app.data.metadata.events) {
      const inside = [-360, 0, 360].some((dx) => {
        const p = map.project([ev.lon + dx, ev.lat]);
        return p.x >= left && p.x <= W && p.y >= top && p.y <= bottom;
      });
      if (!inside) out.push(ev.eventname);
    }
    return out;
  });
}

for (const app of APPS) {
  test.describe(`${app.name} compact layout on a portrait phone (iPhone 13)`, () => {
    test.use(device('iPhone 13'));

    test('panels are slim by default so the map gets most of the screen', async ({ page }) => {
      await openApp(page, app);
      await expect(page.locator('body')).toHaveClass(/compact/);
      // Charts start collapsed to a one-line summary showing the current totals.
      await expect(page.locator('#bottom-panel')).toHaveClass(/collapsed/);
      await expect(page.locator('#chart-summary')).toBeVisible();
      await expect(page.locator('#chart-body')).not.toBeVisible();
      await expect(page.locator('#summary-growth-val')).toHaveText(await page.locator('#growth-bottom-val').textContent());
      await expect(page.locator('#summary-weekly-val')).toHaveText(await page.locator('#weekly-bottom-val').textContent());
      // Title and labels are dropped from the top bar; date and controls remain.
      await expect(page.locator('.viz-title')).not.toBeVisible();
      for (const id of ['#btn-play', '#stat-date', '#locations-chip', '#scrubber', '#btn-settings', '#topbar-toggle', '.home-nav-inline']) {
        await expect(page.locator(id)).toBeVisible();
      }
      // Rewind is left out on phones (dragging the timeline does the same).
      await expect(page.locator('#btn-rewind')).not.toBeVisible();
      // Nothing in the top bar overlaps: the date ends before the location count starts.
      const date = await page.locator('#stat-date').boundingBox();
      const chip = await page.locator('#locations-chip').boundingBox();
      expect(date.x + date.width).toBeLessThanOrEqual(chip.x);
      const H = page.viewportSize().height;
      const stats = await page.locator('#stats-bar').boundingBox();
      const bottom = await page.locator('#bottom-panel').boundingBox();
      expect(stats.height).toBeLessThan(90);
      expect(bottom.height).toBeLessThan(60);
      expect((bottom.y - (stats.y + stats.height)) / H).toBeGreaterThan(0.75);
    });

    test('charts expand and collapse by tap, the choice is remembered and the map re-frames', async ({ page }) => {
      await openApp(page, app);
      const fits = () => page.evaluate(() => window.__fits || 0);
      await page.evaluate(() => {
        const m = window.app.map;
        const orig = m.fitToEvents.bind(m);
        m.fitToEvents = () => { window.__fits = (window.__fits || 0) + 1; orig(); };
      });

      await page.locator('#chart-summary').tap();
      await expect(page.locator('#bottom-panel')).not.toHaveClass(/collapsed/);
      await expect(page.locator('#chart-toggle')).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('#growth-canvas-bottom')).toBeVisible();
      // The canvas was drawn at its real size after being revealed.
      const drawn = await page.locator('#growth-canvas-bottom').evaluate((c) => c.width > 100 && c.height > 50);
      expect(drawn).toBe(true);
      await expect.poll(fits).toBeGreaterThan(0);
      // Panel sizes are published for the settings sheet and watermark.
      const bottomH = await page.evaluate(() => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--bottom-h'), 10));
      const box = await page.locator('#bottom-panel').boundingBox();
      expect(Math.abs(bottomH - (page.viewportSize().height - box.y + 8))).toBeLessThanOrEqual(2);

      // Remembered across visits.
      await page.reload();
      await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
      await expect(page.locator('#bottom-panel')).not.toHaveClass(/collapsed/);

      await page.locator('#chart-toggle').tap();
      await expect(page.locator('#bottom-panel')).toHaveClass(/collapsed/);
      await expect(page.locator('#chart-body')).not.toBeVisible();
    });

    test('the gear turns into a close button and touching the map closes settings', async ({ page }) => {
      await openApp(page, app);
      await page.locator('#btn-settings').tap();
      await expect(page.locator('#settings-sheet')).toBeVisible();
      const glyph = await page.locator('#btn-settings').evaluate((el) => getComputedStyle(el, '::after').content);
      expect(glyph).toContain('✕');
      // Touch an empty part of the map between the sheet and the chart strip.
      const sheet = await page.locator('#settings-sheet').boundingBox();
      const bottom = await page.locator('#bottom-panel').boundingBox();
      if (bottom.y - (sheet.y + sheet.height) > 20) {
        await page.touchscreen.tap(20, (sheet.y + sheet.height + bottom.y) / 2);
      } else {
        await page.locator('#btn-settings').tap();
      }
      await expect(page.locator('#settings-sheet')).not.toBeVisible();
      expect(await page.locator('#mobile-toggle').evaluate((el) => el.checked)).toBe(false);
    });
  });

  test.describe(`${app.name} compact layout on a landscape phone (iPhone 13)`, () => {
    test.use(device('iPhone 13 landscape'));

    test('every panel fits on the short screen and the settings sheet scrolls', async ({ page }) => {
      const errors = await openApp(page, app);
      const { width: W, height: H } = page.viewportSize();
      await expect(page.locator('body')).toHaveClass(/compact/);
      await expect(page.locator('body')).toHaveClass(/landscape/);
      await expect(page.locator('#growth-card')).not.toBeVisible();

      const inside = async (sel) => {
        const b = await page.locator(sel).boundingBox();
        expect(b, sel).not.toBeNull();
        expect(b.x, sel).toBeGreaterThanOrEqual(0);
        expect(b.y, sel).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width, sel).toBeLessThanOrEqual(W + 1);
        expect(b.y + b.height, sel).toBeLessThanOrEqual(H + 1);
        return b;
      };
      await inside('#stats-bar');
      await inside('#bottom-panel');

      // Open charts: the whole graph, including its axis, is on screen.
      await page.locator('#chart-toggle').tap();
      await inside('#growth-canvas-bottom');
      const stats = await inside('#stats-bar');
      const charts = await inside('#bottom-panel');
      // Open charts never overlap the top bar.
      expect(charts.y).toBeGreaterThanOrEqual(stats.y + stats.height);
      await page.locator('#tab-btn-weekly-plot').tap();
      await inside('#weekly-canvas-bottom');

      // Settings: the sheet stops above the charts and its last item can be reached by touch.
      await page.locator('#btn-settings').tap();
      const sheet = await inside('#settings-sheet');
      expect(sheet.y + sheet.height).toBeLessThanOrEqual(charts.y + 1);
      // Overflowing content scrolls inside the sheet rather than off the screen.
      const overflowY = await page.locator('#settings-sheet').evaluate((el) => getComputedStyle(el).overflowY);
      expect(overflowY).toBe('auto');
      const boxes = page.locator('#filter-content input[type="checkbox"]');
      const last = boxes.nth((await boxes.count()) - 1);
      await last.scrollIntoViewIfNeeded();
      await last.tap();
      await expect(last).not.toBeChecked();
      await last.tap();
      await expect(last).toBeChecked();
      const legend = page.locator('#legend-card summary');
      await legend.scrollIntoViewIfNeeded();
      await legend.tap();
      await expect(page.locator('#legend-card .legend-bar')).toBeVisible();

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    });

    test('both panels share a left edge and shrink to leave almost the whole screen to the map', async ({ page }) => {
      const errors = await openApp(page, app);
      const { width: W, height: H } = page.viewportSize();
      const stats = page.locator('#stats-bar');
      const charts = page.locator('#bottom-panel');

      // Left-aligned with each other, open or shrunk, with charts open or closed.
      const aligned = async () => {
        const a = await stats.boundingBox();
        const b = await charts.boundingBox();
        expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(1);
        return [a, b];
      };
      let [a, b] = await aligned();
      expect(Math.abs(a.width - b.width) <= 1 || b.width < a.width).toBe(true);
      await page.locator('#chart-toggle').tap();
      [a, b] = await aligned();
      expect(Math.abs(a.width - b.width)).toBeLessThanOrEqual(1);
      await page.locator('#chart-toggle').tap();

      // Shrink the top bar: play, date and the expand button stay; the rest goes.
      await page.locator('#topbar-toggle').tap();
      await expect(stats).toHaveClass(/collapsed/);
      await expect(page.locator('#topbar-toggle')).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('#btn-play')).toBeVisible();
      await expect(page.locator('#stat-date')).toBeVisible();
      for (const id of ['#scrubber', '#btn-settings', '#locations-chip', '.home-nav-inline']) {
        await expect(page.locator(id)).not.toBeVisible();
      }
      [a, b] = await aligned();
      // Both shrunk panels together cover under 15% of the screen.
      expect((a.width * a.height + b.width * b.height) / (W * H)).toBeLessThan(0.15);
      // Play still works from the shrunk bar.
      const before = await page.evaluate(() => window.app.currentWeek);
      await page.locator('#scrubber').evaluate((el) => { el.value = 0; el.dispatchEvent(new Event('input')); });
      await page.locator('#btn-play').tap();
      await expect.poll(() => page.evaluate(() => window.app.currentWeek)).toBeGreaterThan(0);
      await page.locator('#btn-play').tap();

      // Remembered for landscape only: portrait keeps its own (open) top bar.
      await page.setViewportSize({ width: H, height: W });
      await expect(page.locator('body')).not.toHaveClass(/landscape/);
      await expect(stats).not.toHaveClass(/collapsed/);
      await page.setViewportSize({ width: W, height: H });
      await expect(page.locator('body')).toHaveClass(/landscape/);
      await expect(stats).toHaveClass(/collapsed/);
      await page.reload();
      await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
      await expect(stats).toHaveClass(/collapsed/);

      await page.locator('#topbar-toggle').tap();
      await expect(stats).not.toHaveClass(/collapsed/);
      await expect(page.locator('#scrubber')).toBeVisible();
      expect(before).toBeGreaterThanOrEqual(0);
      expect(errors).toEqual([]);
    });
  });

  test.describe(`${app.name} on a small phone (iPhone SE)`, () => {
    test.use(device('iPhone SE'));

    test('the top bar and chart strip fit a 320px-wide screen', async ({ page }) => {
      const errors = await openApp(page, app);
      const W = page.viewportSize().width;
      for (const id of ['#btn-play', '#stat-date', '#btn-settings', '#topbar-toggle', '#scrubber', '#chart-toggle']) {
        const b = await page.locator(id).boundingBox();
        expect(b, id).not.toBeNull();
        expect(b.x + b.width, id).toBeLessThanOrEqual(W);
      }
      // The date is not truncated.
      const date = page.locator('#stat-date');
      expect(await date.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      expect(errors).toEqual([]);
    });
  });

  test.describe(`${app.name} on a desktop`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test('every venue is framed beside the side panel and the turnout scale starts collapsed', async ({ page }) => {
      const errors = await openApp(page, app);
      await expect(page.locator('body')).not.toHaveClass(/compact/);
      await expect(page.locator('#bottom-panel')).not.toBeVisible();
      await expect(page.locator('#growth-card')).toBeVisible();
      expect(await page.evaluate(() => window.app.map.fitMode)).toBe('all');
      expect(await venuesOutsideVisibleArea(page)).toEqual([]);

      const legend = page.locator('#legend-card');
      await expect(legend.locator('.legend-bar')).not.toBeVisible();
      expect((await legend.boundingBox()).height).toBeLessThan(50);
      await legend.locator('summary').click();
      await expect(legend.locator('.legend-bar')).toBeVisible();
      await legend.locator('summary').click();
      await expect(legend.locator('.legend-bar')).not.toBeVisible();

      // Chart footers show the data's real first and last month.
      const months = await page.evaluate(() => {
        const f = (iso) => { const [y, m] = iso.split('-'); return new Date(+y, +m - 1, 1).toLocaleDateString('en-AU', { month: 'short', year: 'numeric' }); };
        const md = window.app.data.metadata;
        return { start: f(md.startDate), end: f(md.endDate) };
      });
      await expect(page.locator('#growth-card .timeline-start')).toHaveText(months.start);
      await expect(page.locator('#growth-card .timeline-end')).toHaveText(months.end);
      expect(errors).toEqual([]);
    });
  });

  test.describe(`${app.name} when a phone is rotated`, () => {
    test.use(device('iPhone 13'));

    test('the map re-frames on rotation until the user moves it', async ({ page }) => {
      const errors = await openApp(page, app);
      const portrait = page.viewportSize();
      await page.setViewportSize({ width: portrait.height, height: portrait.width });
      await expect(page.locator('body')).toHaveClass(/landscape/);
      await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
      const zoomLandscape = await page.evaluate(() => window.app.map.map.getZoom());

      await page.setViewportSize(portrait);
      await expect(page.locator('body')).not.toHaveClass(/landscape/);
      await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
      await expect.poll(() => page.evaluate(() => window.app.map.map.getZoom())).not.toBeCloseTo(zoomLandscape, 2);

      // Once the user has moved the map, rotating keeps their view.
      await page.evaluate(() => {
        const m = window.app.map.map;
        m.fire('dragstart', { originalEvent: new Event('touchstart') });
        m.jumpTo({ center: [151.2, -33.87], zoom: 7 });
      });
      await page.setViewportSize({ width: portrait.height, height: portrait.width });
      await page.waitForFunction(() => window.app.map.map.getContainer().clientWidth === window.innerWidth);
      await page.waitForTimeout(300);
      const c = await page.evaluate(() => ({ ...window.app.map.map.getCenter(), z: window.app.map.map.getZoom() }));
      expect(c.z).toBeCloseTo(7, 1);
      expect(c.lng).toBeCloseTo(151.2, 0);
      expect(errors).toEqual([]);
    });
  });
}
