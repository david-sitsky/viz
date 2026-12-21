// Desktop UI behaviour for parkrun-global, ported from parkrun/tests/parkrun.spec.js.
// Australia-specific constants are replaced by values derived from the loaded data.
const { test, expect } = require('../../common/tests/test');

// The page pulls MapLibre/deck.gl from a CDN; under a fully parallel run that can be slow.
test.describe.configure({ timeout: 60000 });

async function openApp(page, { tour = false } = {}) {
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((tour) => {
    if (tour) window.localStorage.removeItem('hasSeenParkrunGlobalTour');
    else window.localStorage.setItem('hasSeenParkrunGlobalTour', 'true');
  }, tour);
  await page.goto('/parkrun-global/index.html');
  await expect(page.locator('#loading-overlay')).toHaveCSS('opacity', '0', { timeout: 30000 });
  await page.waitForFunction(() => window.app && window.app.data && window.app.map && window.app.map.fitMode);
  return errors;
}

async function scrubTo(page, week) {
  const scrubber = page.locator('#scrubber');
  await scrubber.fill(String(week));
  await scrubber.dispatchEvent('input');
}

async function openSettings(page) {
  if (!(await page.locator('#mobile-toggle').evaluate((el) => el.checked))) {
    await page.locator('#btn-settings').click({ force: true });
  }
}

const num = (s) => parseInt(String(s).replace(/,/g, ''), 10);

// The venue in an active country with the most finishers in the latest active week.
async function busiestVenue(page) {
  return page.evaluate(() => {
    const d = window.app.data;
    const m = d.metadata;
    let week = m.totalWeeks - 1;
    while (week > 0 && m.weekStats[week].finishers === 0) week--;
    let best = null;
    for (const [id, series] of d.eventWeeklyFinishers) {
      const ev = d.eventMap.get(id);
      if (m.countries[ev.state_id].status !== 'active') continue;
      if (!best || series[week] > best.fin) best = { id, fin: series[week] };
    }
    const ev = d.eventMap.get(best.id);
    return {
      week, id: best.id, fin: best.fin, cum: d.eventWeeklyCumulative.get(best.id)[week],
      firstWeek: d.eventFirstWeek.get(best.id),
      shortName: ev.shortName, longName: ev.longName, eventname: ev.eventname, lon: ev.lon, lat: ev.lat,
      date: m.weekStats[week].date, domain: m.countries[ev.state_id].domain,
    };
  });
}

async function clickVenue(page, v, finishers = v.fin, date = v.date) {
  await page.evaluate(({ v, finishers, date }) => {
    window.app.map._handleClick({
      object: {
        eventId: v.id, placename: v.shortName, name: v.longName, eventname: v.eventname,
        lon: v.lon, lat: v.lat, finishers, date,
      },
      index: 0, x: 600, y: 300,
    });
  }, { v, finishers, date });
}

test.describe('parkrun-global desktop UI', () => {
  test('page loads with date, speed, playback and scrubber controls', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.locator('#loading-overlay .loading-icon')).toHaveText('🏃‍♀️');
    await expect(page.locator('#stats-bar')).toBeVisible();
    await expect(page.locator('.attribution')).toHaveCount(0);

    const dateText = await page.locator('#stat-date').textContent();
    expect(dateText).toMatch(/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/);
    const start = await page.evaluate(() => window.app.data.metadata.startDate.slice(0, 4));
    expect(dateText).toContain(start);

    // Scrubber sits below the date and controls.
    const dateBox = await page.locator('#stat-date').boundingBox();
    const scrubBox = await page.locator('#scrubber').boundingBox();
    expect(scrubBox.y).toBeGreaterThanOrEqual(dateBox.y + dateBox.height - 2);

    await openSettings(page);
    await expect(page.locator('#speed')).toHaveValue('20');
    await page.locator('#speed').fill('5');
    await page.locator('#speed').dispatchEvent('input');
    await expect(page.locator('#speed-val')).toHaveText('5×');

    await page.locator('#btn-play').click();
    await expect(page.locator('#btn-play')).toHaveText('⏸');
    await page.waitForTimeout(500);
    await page.locator('#btn-play').click();
    await expect(page.locator('#btn-play')).toHaveText('▶');

    const max = await page.locator('#scrubber').getAttribute('max');
    expect(parseInt(max, 10)).toBe(await page.evaluate(() => window.app.data.metadata.totalWeeks - 1));
    expect(errors).toEqual([]);
  });

  test('map frames every venue in the space beside the left panel', async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(() => {
      const map = window.app.map.map;
      const left = document.getElementById('top-left-panel').getBoundingClientRect().right;
      let outside = 0, n = 0;
      for (const ev of window.app.data.metadata.events) {
        n++;
        const ok = [-360, 0, 360].some((dx) => {
          const p = map.project([ev.lon + dx, ev.lat]);
          return p.x >= left - 2 && p.x <= innerWidth + 2 && p.y >= -2 && p.y <= innerHeight + 2;
        });
        if (!ok) outside++;
      }
      return { mode: window.app.map.fitMode, outside, n };
    });
    expect(r.mode).toBe('all');
    expect(r.outside).toBe(0);
  });

  test('tooltip shows the place name, runner count and a link to that run', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await page.evaluate((v) => {
      window.app._updateTooltip({
        eventId: v.id, name: v.longName, placename: v.shortName, eventname: v.eventname,
        eventNumber: 463, finishers: 42, date: '2026-10-17',
      }, 200, 200, true);
    }, v);
    const tooltip = page.locator('#map-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(page.locator('#tooltip-title')).toHaveText(v.shortName);
    await expect(tooltip).toContainText('42 runners on 17 Oct 2026');
    await expect(tooltip).not.toContainText('Sat, ');
    await expect(page.locator('#tooltip-link')).toHaveAttribute('href', `https://${v.domain}/${v.eventname}/results/463/`);
  });

  test('past venue popup says it was not active and links to the venue homepage', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await page.evaluate((v) => {
      window.app._updateTooltip({
        eventId: v.id, name: v.longName, placename: v.shortName, eventname: v.eventname,
        isPastVenue: true, finishers: 0, date: '2026-10-17',
      }, 200, 200, true);
    }, v);
    await expect(page.locator('#map-tooltip')).toContainText('Past venue — not active on 17 Oct 2026');
    await expect(page.locator('#tooltip-link')).toHaveAttribute('href', `https://${v.domain}/${v.eventname}/`);
    await expect(page.locator('#tooltip-link')).toContainText('Visit venue homepage');
  });

  test('country filters update totals; None gives zero; All restores the world total', async ({ page }) => {
    await openApp(page);
    await openSettings(page);
    const names = await page.evaluate(() => window.app.data.metadata.countries.map((c) => c.name));
    const labels = (await page.locator('#filter-content label').allTextContents()).map((t) => t.trim());
    expect(labels.map((l) => l.replace(/ \(partial\)$/, ''))).toEqual(names);

    const max = await page.locator('#scrubber').getAttribute('max');
    await scrubTo(page, max);
    const world = await page.evaluate(() => {
      const s = window.app.data.metadata.weekStats;
      return s[s.length - 1].cumulativeFinishers.toLocaleString();
    });
    await expect(page.locator('#growth-card-val')).toHaveText(world);

    await page.locator('#btn-deselect-all').click();
    await expect(page.locator('#weekly-card-val')).toHaveText('0');
    await expect(page.locator('#growth-card-val')).toHaveText('0');
    await expect(page.locator('#stat-established')).toHaveText('0');

    // Every country on its own matches the per-region aggregate.
    const R = names.length;
    for (let r = 0; r < R; r++) {
      const box = page.locator(`#filter-content input[value="${r}"]`);
      await box.check();
      const expected = await page.evaluate((r) => {
        const d = window.app.data;
        const w = parseInt(document.getElementById('scrubber').value, 10);
        return d.weeklyCumulativeByState[w * d.numRegions + r];
      }, r);
      await expect(page.locator('#growth-card-val')).toHaveText(expected.toLocaleString('en-US'));
      await box.uncheck();
    }

    await page.locator('#btn-select-all').click();
    await scrubTo(page, max);
    await expect(page.locator('#growth-card-val')).toHaveText(world);
  });

  test('selecting a country before playing jumps to that country\'s first parkrun', async ({ page }) => {
    await openApp(page);
    await expect(page.locator('#scrubber')).toHaveValue('0');
    const countries = await page.evaluate(() => {
      const d = window.app.data;
      const R = d.numRegions;
      const out = [];
      for (let r = 0; r < R; r++) {
        let w = 0;
        while (w < d.metadata.totalWeeks && d.weeklyActiveByState[w * R + r] === 0) w++;
        if (w < d.metadata.totalWeeks) {
          out.push({ r, w, date: d.metadata.weekStats[w].date, fin: d.weeklyFinishersByState[w * R + r] });
        }
      }
      return out;
    });
    expect(countries.length).toBeGreaterThan(1);
    await openSettings(page);
    await page.locator('#btn-deselect-all').click();
    for (const c of countries.slice(0, 4)) {
      const box = page.locator(`#filter-content input[value="${c.r}"]`);
      await box.check();
      await expect(page.locator('#scrubber')).toHaveValue(String(c.w));
      await expect(page.locator('#weekly-card-val')).toHaveText(c.fin.toLocaleString('en-US'));
      const [y, m, d] = c.date.split('-').map(Number);
      const label = new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
      await expect(page.locator('#stat-date')).toHaveText(label);
      const ticks = await page.evaluate(() => ({
        g: window.app.growthChart.startWeek, gt: window.app.growthChart.yearTicks[0]?.label,
        w: window.app.weeklyChart.startWeek,
      }));
      expect(ticks.g).toBe(c.w);
      expect(ticks.w).toBe(c.w);
      expect(ticks.gt).toBe(`'${c.date.slice(2, 4)}`);
      await box.uncheck();
    }
    await page.locator('#btn-select-all').click();
    await expect(page.locator('#scrubber')).toHaveValue('0');
  });

  test('popup is draggable, fixed width, and stays put while the timeline moves', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await page.evaluate((v) => {
      const rec = { eventId: v.id, name: v.longName, placename: v.shortName, eventname: v.eventname,
        eventNumber: 1, finishers: 100, date: v.date, lon: v.lon, lat: v.lat };
      window.app.map.pinnedRecord = rec;
      window.app._updateTooltip(rec, 600, 200, true);
    }, v);
    const tooltip = page.locator('#map-tooltip');
    await expect(tooltip).toBeVisible();
    expect(await tooltip.evaluate((el) => el.getBoundingClientRect().width)).toBe(250);
    await expect(tooltip).toHaveCSS('cursor', 'grab');

    const box = await tooltip.boundingBox();
    await page.mouse.move(box.x + 40, box.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 75, { steps: 5 });
    await page.mouse.up();
    const moved = await tooltip.boundingBox();
    expect(moved.x).toBeGreaterThan(box.x + 30);
    expect(moved.y).toBeGreaterThan(box.y + 30);

    await scrubTo(page, 50);
    const after = await tooltip.boundingBox();
    expect(Math.round(after.x)).toBe(Math.round(moved.x));
    expect(Math.round(after.y)).toBe(Math.round(moved.y));
  });

  test('date display keeps the same width for one- and two-digit days', async ({ page }) => {
    await openApp(page);
    const weeks = await page.evaluate(() => {
      const ws = window.app.data.metadata.weekStats;
      const one = ws.findIndex((s) => parseInt(s.date.slice(8), 10) < 10);
      const two = ws.findIndex((s) => parseInt(s.date.slice(8), 10) >= 10);
      return { one, two };
    });
    const stat = page.locator('.stat').first();
    await scrubTo(page, weeks.one);
    const a = await stat.boundingBox();
    await scrubTo(page, weeks.two);
    const b = await stat.boundingBox();
    expect(Math.round(a.width)).toBe(Math.round(b.width));
  });

  test('close button works during fast playback', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await page.locator('#btn-play').click();
    await page.evaluate((v) => {
      const rec = { eventId: v.id, name: v.longName, placename: v.shortName, eventname: v.eventname,
        eventNumber: 1, finishers: 100, date: v.date, lon: v.lon, lat: v.lat };
      window.app.map.pinnedRecord = rec;
      window.app._updateTooltip(rec, 600, 200, true);
    }, v);
    await expect(page.locator('#tooltip-close')).toBeVisible();
    await page.waitForTimeout(150);
    await page.locator('#tooltip-close').click();
    await expect(page.locator('#map-tooltip')).toBeHidden();
    await page.locator('#btn-play').click();
    await expect(page.locator('#btn-play')).toHaveText('▶');
  });

  test('year watermark flashes the new year and stays centred through pan and zoom', async ({ page }) => {
    await openApp(page);
    const wm = page.locator('#year-watermark');
    await expect(wm).not.toHaveClass(/show/);
    const week = await page.evaluate(() => {
      const ws = window.app.data.metadata.weekStats;
      for (let w = 1; w < ws.length; w++) if (ws[w].date.slice(0, 4) !== ws[w - 1].date.slice(0, 4)) return w;
      return 0;
    });
    const year = await page.evaluate((w) => window.app.data.metadata.weekStats[w].date.slice(0, 4), week);
    await scrubTo(page, week);
    await expect(wm).toHaveText(year);
    await expect(page.locator('.maplibregl-marker #year-watermark')).toHaveCount(0);

    const vp = page.viewportSize();
    const centre = async () => {
      const b = await wm.boundingBox();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    const c1 = await centre();
    expect(Math.abs(c1.x - vp.width / 2)).toBeLessThan(10);
    expect(Math.abs(c1.y - vp.height / 2)).toBeLessThan(10);
    await page.evaluate(() => {
      window.app.map.map.panBy([150, 80], { animate: false });
      window.app.map.map.zoomTo(6, { animate: false });
    });
    const c2 = await centre();
    expect(Math.abs(c2.x - vp.width / 2)).toBeLessThan(10);
    expect(Math.abs(c2.y - vp.height / 2)).toBeLessThan(10);
  });

  test('COVID pause plays through with zero runners and no skip controls', async ({ page }) => {
    await openApp(page);
    await expect(page.locator('#toggle-skip-covid')).toHaveCount(0);
    await expect(page.locator('#covid-banner')).toHaveCount(0);
    await expect(page.locator('#toggle-established')).toHaveCount(0);
    const w = await page.evaluate(() => window.app.data.metadata.weekStats.findIndex((s) => s.date === '2020-04-04'));
    expect(w).toBeGreaterThan(0);
    await scrubTo(page, w);
    await expect(page.locator('#weekly-card-val')).toHaveText('0');
  });

  test('first-visit help tour covers the desktop steps in order, Home last', async ({ page }) => {
    await openApp(page, { tour: true });
    await expect(page.locator('#btn-info')).toHaveCount(0);
    const popover = page.locator('.driver-popover');
    await expect(popover).toBeVisible({ timeout: 6000 });
    await expect(popover.locator('.driver-popover-description')).toContainText(/world|countries/i);
    const titles = ['Welcome', 'Play the Timeline', 'All-Time Growth', 'Weekly Participants',
      'Filter by Single Venue', 'Settings', 'Filter by Country', 'Adjust Speed', 'Back to Home'];
    for (const t of titles) {
      await expect(popover.locator('.driver-popover-title')).toHaveText(t);
      if (t === 'Filter by Country') {
        expect(await page.locator('#mobile-toggle').evaluate((el) => el.checked)).toBe(true);
      }
      await popover.locator('.driver-popover-next-btn').click();
    }
    await expect(popover).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('hasSeenParkrunGlobalTour'))).toBe('true');
  });

  test('growth and weekly charts render in the left panel and support click-to-scrub', async ({ page }) => {
    await openApp(page);
    await expect(page.locator('#bottom-panel')).not.toBeVisible();
    for (const id of ['#growth-card', '#weekly-chart-card', '#growth-canvas', '#weekly-canvas']) {
      await expect(page.locator(id)).toBeVisible();
    }
    const total = await page.evaluate(() => window.app.data.metadata.totalWeeks);
    for (const canvasId of ['#growth-canvas', '#weekly-canvas']) {
      await scrubTo(page, 0);
      const box = await page.locator(canvasId).boundingBox();
      await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
      const w = parseInt(await page.locator('#scrubber').inputValue(), 10);
      expect(w).toBeGreaterThan(total * 0.3);
      expect(w).toBeLessThan(total * 0.7);
    }
    await scrubTo(page, total - 1);
    const last = await page.evaluate(() => window.app.data.metadata.weekStats.at(-1).cumulativeFinishers);
    expect(num(await page.locator('#growth-card-val').textContent())).toBe(last);
  });

  test('clicking a venue filters every statistic to it; closing restores the world', async ({ page }) => {
    await openApp(page);
    const v = await busiestVenue(page);
    await scrubTo(page, v.week);
    const world = {
      fin: num(await page.locator('#weekly-card-val').textContent()),
      cum: num(await page.locator('#growth-card-val').textContent()),
      est: num(await page.locator('#stat-established').textContent()),
    };
    expect(world.est).toBeGreaterThan(10);

    await clickVenue(page, v);
    await expect(page.locator('#tooltip-title')).toContainText(v.shortName);
    await expect(page.locator('#tooltip-close')).toBeVisible();
    await expect(page.locator('#growth-card-title')).toContainText(`(${v.shortName})`);
    await expect(page.locator('#weekly-card-title')).toContainText(`(${v.shortName})`);
    await expect(page.locator('#weekly-card-val')).toHaveText(v.fin.toLocaleString('en-US'));
    await expect(page.locator('#growth-card-val')).toHaveText(v.cum.toLocaleString('en-US'));
    await expect(page.locator('#stat-established')).toHaveText('1');
    const startWeek = await page.evaluate(() => window.app.growthChart.startWeek);
    expect(startWeek).toBe(v.firstWeek);

    await page.locator('#tooltip-close').click();
    await expect(page.locator('#map-tooltip')).not.toBeVisible();
    await expect(page.locator('#growth-card-title')).toHaveText('All-Time Growth');
    await expect(page.locator('#weekly-card-title')).toHaveText('Weekly Participants');
    expect(num(await page.locator('#weekly-card-val').textContent())).toBe(world.fin);
    expect(num(await page.locator('#growth-card-val').textContent())).toBe(world.cum);
    expect(num(await page.locator('#stat-established').textContent())).toBe(world.est);
    expect(await page.evaluate(() => window.app.growthChart.startWeek)).toBe(0);
  });

  test('a closed country\'s venues show a closure badge and link to their history', async ({ page }) => {
    await openApp(page);
    const ev = await page.evaluate(() => {
      const m = window.app.data.metadata;
      const idx = m.countries.findIndex((c) => c.status === 'closed');
      if (idx < 0) return null;
      const e = m.events.find((x) => x.state_id === idx && x.closedDate && window.app.data.eventFirstWeek.get(x.id) >= 0);
      return e ? { ...e, domain: m.countries[idx].domain } : null;
    });
    test.skip(!ev, 'no closed country with data in this blob');
    const max = await page.locator('#scrubber').getAttribute('max');
    await scrubTo(page, max);
    await page.evaluate((e) => {
      window.app.map._handleClick({
        object: {
          eventId: e.id, placename: e.shortName, name: e.longName, eventname: e.eventname,
          lon: e.lon, lat: e.lat, finishers: 0, date: window.app.data.metadata.endDate,
          status: e.status, closedDate: e.closedDate, note: e.note, isPastVenue: true,
        },
        index: 0, x: 600, y: 300,
      });
    }, ev);
    await scrubTo(page, max);
    const tooltip = page.locator('#map-tooltip');
    await expect(tooltip).toContainText(`${ev.shortName} [Closed]`);
    await expect(page.locator('#tooltip-link')).toHaveAttribute('href', `https://${ev.domain}/${ev.eventname}/results/eventhistory/`);
    await expect(page.locator('#tooltip-link')).toContainText('View full event history');
  });

  test('UI text capitalises Parkrun, matching the Australian app', async ({ page }) => {
    await openApp(page, { tour: true });
    await expect(page).toHaveTitle('Global Parkrun Growth & Participation Tracker');
    await expect(page.locator('.viz-title')).toContainText('Parkrun Worldwide');
    await expect(page.locator('.loading-title')).toHaveText('Global Parkrun Tracker');
    // Visible labels, controls and every help-tour step: no lowercase "parkrun" word.
    const popover = page.locator('.driver-popover');
    await expect(popover).toBeVisible({ timeout: 6000 });
    const texts = [await page.evaluate(() => document.body.innerText), await page.title()];
    while (await popover.count()) {
      texts.push(await popover.innerText());
      await popover.locator('.driver-popover-next-btn').click();
    }
    const offenders = texts.flatMap((t) => t.split('\n')).filter((l) => /\bparkrun\b/.test(l));
    expect(offenders).toEqual([]);

    await page.goto('/index.html');
    const card = page.locator('a[href="parkrun-global/"]');
    await expect(card.locator('h2')).toHaveText('Parkrun Worldwide');
    expect(await card.innerText()).not.toMatch(/\bparkrun\b/);
  });

  test('map framing helpers pick sensible bounds and longitude windows', async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(async () => {
      const m = await import('/parkrun-global/js/map.js');
      const b = m.computeEventBounds([{ lon: -122, lat: 47 }, { lon: 174, lat: -41 }, { lon: 0, lat: 51 }]);
      const empty = m.computeEventBounds([]);
      // Europe (4 venues) beats the Americas (2) and Australia (1) for a 60-degree window.
      const lons = [-120, -118, 0, 2, 5, 10, 151];
      const w = m.bestLongitudeWindow(lons, 60);
      // Weights can overrule counts: one huge Australian venue beats 9 small European ones.
      const wts = lons.map((x) => (x === 151 ? 100 : 1));
      const w2 = m.bestLongitudeWindow(lons, 60, wts);
      // Windows may wrap the antimeridian (NZ 175 -> USA -120 is 65 degrees).
      const w3 = m.bestLongitudeWindow([175, 178, -170, -120, 10], 70);
      return { b, empty, w, w2, w3 };
    });
    expect(r.b).toEqual([[-125, -44], [177, 54]]);
    expect(r.empty[0][0]).toBeLessThan(-100);
    expect(r.w.west).toBe(0);
    expect(r.w.east).toBe(10);
    expect(r.w2.west).toBeLessThanOrEqual(151);
    expect(r.w2.east).toBeGreaterThanOrEqual(151);
    expect(r.w3.west).toBe(175);
    expect(r.w3.east).toBe(240);
  });
});
