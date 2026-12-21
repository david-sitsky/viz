// UI / data-integrity tests for the parkrun-global visualisation.
// Written to work with whichever countries currently have data in the blob.
const { test, expect } = require('../../common/tests/test');

// The page pulls MapLibre/deck.gl from a CDN; under a fully parallel run that can be slow.
test.describe.configure({ timeout: 60000 });

async function openApp(page) {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript(() => {
    window.localStorage.setItem('hasSeenParkrunGlobalTour', 'true');
  });
  await page.goto('/parkrun-global/index.html');
  await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
  await page.waitForFunction(() => window.app && window.app.data && window.app.map);
  return errors;
}

test.describe('parkrun Global Visualisation', () => {
  test('loads the global blob with one filter per country and no console errors', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page).toHaveTitle(/Global Parkrun/);
    await expect(page.locator('.viz-title')).toContainText('Parkrun Worldwide');

    const homeBtn = page.locator('.home-nav-inline');
    await expect(homeBtn).toBeVisible();
    await expect(homeBtn).toHaveAttribute('href', '../');

    const nCountries = await page.evaluate(() => window.app.data.metadata.countries.length);
    expect(nCountries).toBeGreaterThan(1);
    await expect(page.locator('#filter-content input[type="checkbox"]')).toHaveCount(nCountries);
    expect(await page.evaluate(() => window.app.selectedStateIds.size)).toBe(nCountries);

    // Initial map frames the world, not Australia.
    const zoom = await page.evaluate(() => window.app.map.map.getZoom());
    expect(zoom).toBeLessThan(2.5);

    expect(errors).toEqual([]);
  });

  test('region aggregates are sized for N countries and sum to the weekly totals', async ({ page }) => {
    await openApp(page);
    const result = await page.evaluate(() => {
      const d = window.app.data;
      const { totalWeeks, weekStats } = d.metadata;
      const R = d.numRegions;
      let mismatches = 0;
      for (let w = 0; w < totalWeeks; w++) {
        let fin = 0, act = 0;
        for (let r = 0; r < R; r++) {
          fin += d.weeklyFinishersByState[w * R + r];
          act += d.weeklyActiveByState[w * R + r];
        }
        if (fin !== weekStats[w].finishers || act !== weekStats[w].activeEvents) mismatches++;
      }
      let established = 0;
      for (let r = 0; r < R; r++) established += d.weeklyEstablishedByState[(totalWeeks - 1) * R + r];
      return {
        R,
        len: d.weeklyFinishersByState.length,
        expectedLen: totalWeeks * R,
        mismatches,
        established,
        expectedEstablished: weekStats[totalWeeks - 1].totalEventsEstablished,
      };
    });
    expect(result.len).toBe(result.expectedLen);
    expect(result.mismatches).toBe(0);
    expect(result.established).toBe(result.expectedEstablished);
  });

  test('chart footers show the real data range instead of hard-coded dates', async ({ page }) => {
    await openApp(page);
    const { start, end } = await page.evaluate(() => {
      const fmt = (iso) => {
        const [y, m] = iso.split('-');
        return new Date(+y, +m - 1, 1).toLocaleDateString('en-AU', { month: 'short', year: 'numeric' });
      };
      return { start: fmt(window.app.data.metadata.startDate), end: fmt(window.app.data.metadata.endDate) };
    });
    for (const el of await page.locator('.timeline-start').all()) await expect(el).toHaveText(start);
    for (const el of await page.locator('.timeline-end').all()) await expect(el).toHaveText(end);
  });

  test('COVID band week index is derived from dates, not fixed offsets', async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(() => {
      const chart = window.app.growthChart;
      const idx = chart._weekIndexOf('2020-03-14');
      return { idx, date: window.app.data.metadata.weekStats[idx]?.date, start: window.app.data.metadata.startDate };
    });
    test.skip(r.start > '2020-03-14', 'blob starts after March 2020');
    expect(r.date).toBe('2020-03-14');
  });

  test('filtering to a single country restricts stats, start week and map markers', async ({ page }) => {
    await openApp(page);
    // Pick the country with the fewest (but non-zero) events so the check is meaningful.
    const target = await page.evaluate(() => {
      const d = window.app.data;
      const R = d.numRegions;
      const last = d.metadata.totalWeeks - 1;
      let best = null;
      for (let r = 0; r < R; r++) {
        const n = d.weeklyEstablishedByState[last * R + r];
        if (n > 0 && (best === null || n < best.n)) best = { r, n };
      }
      let firstWeek = -1;
      for (let w = 0; w <= last && firstWeek < 0; w++) {
        if (d.weeklyActiveByState[w * R + best.r] > 0) firstWeek = w;
      }
      return { ...best, firstWeek, name: d.metadata.countries[best.r].name };
    });

    await page.locator('#btn-deselect-all').evaluate((b) => b.click());
    await page.locator(`#filter-content input[value="${target.r}"]`).evaluate((cb) => cb.click());

    const state = await page.evaluate(() => ({
      week: window.app.currentWeek,
      selected: [...window.app.selectedStateIds],
    }));
    expect(state.selected).toEqual([target.r]);
    // Before playback starts, the timeline jumps to the country's first run.
    expect(state.week).toBe(target.firstWeek);

    await page.evaluate(() => window.app._setWeek(window.app.data.metadata.totalWeeks - 1, true));
    await expect(page.locator('#stat-established')).toHaveText(target.n.toLocaleString('en-AU'));

    // Every drawn marker (active or established) belongs to the selected country.
    const regions = await page.evaluate(() => {
      const layers = window.app.map.layers;
      const ids = new Set();
      for (const l of layers) {
        if (!['active-events', 'established-locations'].includes(l.id)) continue;
        for (const d of l.props.data) ids.add(d.stateId);
      }
      return [...ids];
    });
    expect(regions.length).toBeGreaterThan(0);
    expect(regions.every((r) => r === target.r)).toBe(true);
  });

  test('established-venue layer matches a brute-force scan of past records', async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(() => {
      const d = window.app.data;
      const w = Math.floor(d.metadata.totalWeeks * 0.8);
      window.app._setWeek(w, true);
      const start = d.metadata.weekOffsets[w];
      const end = d.metadata.weekOffsets[w + 1];
      const active = new Set();
      for (let i = start; i < end; i++) active.add(d.eventIds[i]);
      const expected = new Set();
      for (let i = 0; i < start; i++) if (!active.has(d.eventIds[i])) expected.add(d.eventIds[i]);
      const layer = window.app.map.layers.find((l) => l.id === 'established-locations');
      const got = new Set(layer ? layer.props.data.map((x) => x.eventId) : []);
      return { expected: [...expected].sort((a, b) => a - b), got: [...got].sort((a, b) => a - b) };
    });
    expect(r.got).toEqual(r.expected);
  });

  test('venue popup links to the event on its own country\'s parkrun website', async ({ page }) => {
    await openApp(page);
    const cases = await page.evaluate(() => {
      const d = window.app.data;
      const out = [];
      const seen = new Set();
      for (const ev of d.metadata.events) {
        if (seen.has(ev.state_id) || (d.eventFirstWeek.get(ev.id) ?? -1) < 0) continue;
        seen.add(ev.state_id);
        out.push({ id: ev.id, eventname: ev.eventname, domain: d.metadata.countries[ev.state_id].domain });
      }
      return out;
    });
    expect(cases.length).toBeGreaterThan(1);
    for (const c of cases) {
      const href = await page.evaluate((c) => {
        const ev = window.app.data.eventMap.get(c.id);
        window.app._updateTooltip({
          eventId: c.id, eventNumber: 5, finishers: 100, date: '2024-01-06',
          placename: ev.shortName, name: ev.longName, eventname: ev.eventname, status: 'active',
        }, 200, 200, false);
        return document.getElementById('tooltip-link').href;
      }, c);
      expect(href).toBe(`https://${c.domain}/${c.eventname}/results/5/`);
    }
  });

  test('circle sizes shrink when zoomed out to the whole world', async ({ page }) => {
    await openApp(page);
    const radius = async (zoom) => page.evaluate(async (z) => {
      const m = window.app.map;
      m.map.jumpTo({ zoom: z });
      m._updateLayers();
      const layer = m.layers.find((l) => l.id === 'active-events');
      return layer.props.radiusMaxPixels;
    }, zoom);
    const world = await radius(1);
    const country = await radius(4);
    expect(world).toBeLessThan(country);
    expect(country).toBe(38);
  });

  test('playback advances weeks without errors', async ({ page }) => {
    const errors = await openApp(page);
    const before = await page.evaluate(() => window.app.currentWeek);
    await page.locator('#btn-play').click();
    await page.waitForTimeout(1500);
    await page.locator('#btn-play').click();
    const after = await page.evaluate(() => window.app.currentWeek);
    expect(after).toBeGreaterThan(before);
    expect(errors).toEqual([]);
  });
});
