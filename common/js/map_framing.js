// Map framing shared by the floating-panel map apps (parkrun, parkrun-global):
// which layout the screen gets, how much of it the panels hide, and how to frame
// every venue in the part of the map that is actually visible.

// Bounding box of every venue in the catalog ([[west, south], [east, north]]),
// padded a little so edge circles are not clipped. Falls back to the inhabited world.
export function computeEventBounds(events, marginDeg = 3) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const ev of events || []) {
    if (!Number.isFinite(ev.lon) || !Number.isFinite(ev.lat)) continue;
    w = Math.min(w, ev.lon); e = Math.max(e, ev.lon);
    s = Math.min(s, ev.lat); n = Math.max(n, ev.lat);
  }
  if (!Number.isFinite(w)) return [[-130, -48], [179, 70]];
  return [
    [Math.max(-180, w - marginDeg), Math.max(-80, s - marginDeg)],
    [Math.min(180, e + marginDeg), Math.min(80, n + marginDeg)],
  ];
}

// Phones in either orientation (narrow or short screens) use the compact layout:
// a slim top bar, a collapsible chart strip at the bottom and a settings sheet.
// common/compact_layout.css styles it through the body.compact class that
// common/js/compact_panels.js sets from this.
export const COMPACT_QUERY = '(max-width: 640px), (max-height: 500px)';
export function isCompactLayout() {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(COMPACT_QUERY).matches;
}

// Screen space hidden behind the floating panels, so the map can be framed in
// the part of the screen that is actually visible:
//   desktop / tablet: the left column of cards;
//   compact (phones): the top bar above and the chart panel below.
export function getObstructedPadding() {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const pad = { top: 12, bottom: 12, left: 12, right: 12 };
  const rect = (id) => {
    const el = document.getElementById(id);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  };
  if (isCompactLayout()) {
    const stats = rect('stats-bar');
    const bottom = rect('bottom-panel');
    const landscape = W > H;
    // Landscape: both panels share a left column. A tall one (open charts) hides the
    // left of the map rather than a band across it.
    const tall = (r) => landscape && r.height > H * 0.3;
    for (const r of [stats, bottom]) {
      if (!r) continue;
      if (tall(r)) pad.left = Math.max(pad.left, Math.round(r.right + 8));
      else if (r === stats) pad.top = Math.round(r.bottom + 8);
      else pad.bottom = Math.round(H - r.top + 8);
    }
  } else {
    const panel = rect('top-left-panel');
    if (panel && panel.right < W * 0.6) pad.left = Math.round(panel.right + 12);
  }
  // Never let the padding leave less than a usable strip of map.
  if (W - pad.left - pad.right < 160) pad.left = Math.max(12, W - pad.right - 160);
  if (H - pad.top - pad.bottom < 120) pad.bottom = Math.max(12, H - pad.top - 120);
  return pad;
}

// For screens too narrow to show every venue at once (MapLibre will not zoom out
// past the point where the world fills the screen's height, which bites on portrait
// phones): pick the window of `spanDeg` longitude containing the most venues.
// Windows may cross the antimeridian. Returns { west, east, center } in degrees,
// where east may exceed 180 for a window that wraps.
// `weights` (optional, same order as lons) lets busier venues count for more.
export function bestLongitudeWindow(lons, spanDeg, weights = null) {
  const pts = [];
  lons.forEach((x, i) => {
    if (!Number.isFinite(x)) return;
    const w = weights ? weights[i] : 1;
    pts.push({ x: ((x + 540) % 360) - 180, w: Number.isFinite(w) ? w : 0 });
  });
  pts.sort((a, b) => a.x - b.x);
  if (!pts.length || spanDeg >= 360) return { west: -180, east: 180, center: 0 };
  const ext = pts.concat(pts.map((p) => ({ x: p.x + 360, w: p.w })));
  let best = { score: -1, west: pts[0].x, east: pts[0].x };
  let j = 0;
  let sum = ext[0].w;
  for (let i = 0; i < pts.length; i++) {
    if (j < i) { j = i; sum = ext[i].w; }
    while (j + 1 < ext.length && j + 1 < i + pts.length && ext[j + 1].x - pts[i].x <= spanDeg) {
      j++;
      sum += ext[j].w;
    }
    if (sum > best.score) best = { score: sum, west: pts[i].x, east: ext[j].x };
    sum -= ext[i].w;
  }
  // Centre the occupied part of the window.
  const center = (best.west + best.east) / 2;
  return { west: best.west, east: best.east, center: ((center + 540) % 360) - 180 };
}

const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const invMercY = (y) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;

// Frames a MapLibre map on a set of venues and keeps it framed when the screen or
// the panels change size, until the user moves the map themselves.
//   getEvents()  -> [{ id, lon, lat }, ...]
//   getWeights() -> Map(id -> weight), used to favour busy regions (optional)
export class MapFramer {
  constructor(map, { getEvents, getWeights = null, maxZoom = 4 } = {}) {
    this.map = map;
    this.getEvents = getEvents;
    this.getWeights = getWeights;
    this.maxZoom = maxZoom;
    this.mode = null;      // 'all' when every venue fits, 'window' for the busiest longitudes
    this.window = null;
    this.userMoved = false;
    const markMoved = (e) => { if (e && e.originalEvent) this.userMoved = true; };
    map.on('dragstart', markMoved);
    map.on('zoomstart', markMoved);
  }

  refit() {
    if (!this.userMoved) this.fit();
  }

  fit() {
    const events = (this.getEvents() || []).filter((e) => Number.isFinite(e.lon) && Number.isFinite(e.lat));
    if (!events.length) return;
    const bounds = computeEventBounds(events);
    const padding = getObstructedPadding();
    let camera = null;
    try {
      camera = this.map.cameraForBounds(bounds, { padding });
    } catch (e) {
      camera = null;
    }
    if (!camera || !Number.isFinite(camera.zoom)) return;
    const container = this.map.getContainer();
    const W = container.clientWidth;
    const H = container.clientHeight;
    // Lowest zoom MapLibre allows: the whole world (512px at zoom 0) must fill the height.
    const fillZoom = Math.log2(Math.max(1, H) / 512);
    if (camera.zoom >= fillZoom - 0.01) {
      const zoom = Math.max(this.map.getMinZoom(), Math.min(this.maxZoom, camera.zoom));
      this.map.jumpTo({ center: camera.center, zoom });
      this.mode = 'all';
      this.window = null;
      return;
    }

    // Not everything fits: show the busiest window of longitudes at the lowest zoom.
    const zoom = Math.max(this.map.getMinZoom(), fillZoom + 0.01);
    // Keep ~30px either side so the circles at the window's edges are not clipped.
    const visibleW = Math.max(1, W - padding.left - padding.right - 60);
    const span = (visibleW * 360) / (512 * Math.pow(2, zoom));
    const weights = this.getWeights ? this.getWeights() : null;
    const win = bestLongitudeWindow(events.map((e) => e.lon), span,
      weights ? events.map((e) => weights.get(e.id) || 0) : null);
    const inWindow = events.filter((e) => {
      let x = e.lon;
      if (x < win.west) x += 360;
      return x >= win.west - 1e-9 && x <= win.east + 1e-9;
    });
    const lats = inWindow.map((e) => e.lat);
    const latMid = lats.length ? invMercY((mercY(Math.min(...lats)) + mercY(Math.max(...lats))) / 2) : 20;
    this.map.jumpTo({ center: [win.center, latMid], zoom });
    // Move that centre into the middle of the unobstructed area.
    const tx = (padding.left + (W - padding.right)) / 2;
    const ty = (padding.top + (H - padding.bottom)) / 2;
    this.map.panBy([W / 2 - tx, H / 2 - ty], { animate: false });
    this.mode = 'window';
    this.window = win;
  }
}
