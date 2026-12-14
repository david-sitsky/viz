// Panel behaviour for the compact (phone) layout shared by the floating-panel map
// apps (parkrun, parkrun-global); styled by common/compact_layout.css.
//
// - Sets body.compact (phones: narrow or short screens) and body.landscape.
// - The top bar (#stats-bar) and the chart panel (#bottom-panel) each have a
//   ▴/▾ button that shrinks them. Each app and orientation remembers its own
//   choice, so shrinking everything in landscape leaves portrait alone.
// - Publishes --top-h / --bottom-h (screen space under the panels) for the
//   settings sheet and the year watermark, and calls onResize when panels change.
// - Touching the map closes the settings sheet on a phone.
import { COMPACT_QUERY, isCompactLayout } from './map_framing.js';

export class CompactPanels {
  // storageKey: per-app prefix for localStorage, e.g. 'parkrunGlobal'.
  // onChartsShown(): redraw the chart canvases (they have no size while hidden).
  // onResize(): panels changed size (e.g. re-frame the map); debounced.
  // isBusy(): true while something (e.g. a help tour) drives the settings sheet.
  constructor({ storageKey, onChartsShown = () => {}, onResize = () => {}, isBusy = () => false }) {
    const $ = (id) => document.getElementById(id);
    this.storageKey = storageKey;
    this.onChartsShown = onChartsShown;
    this.dom = {
      statsBar: $('stats-bar'),
      bottomPanel: $('bottom-panel'),
      chartToggle: $('chart-toggle'),
      chartSummary: $('chart-summary'),
      topbarToggle: $('topbar-toggle'),
      settingsToggle: $('mobile-toggle'),
      map: $('map-container'),
    };
    this.orientation = null;
    this.chartsOpen = false;
    this.topbarOpen = true;

    const applyMode = () => this._applyMode();
    if (window.matchMedia) {
      const mq = window.matchMedia(COMPACT_QUERY);
      if (mq.addEventListener) mq.addEventListener('change', applyMode);
    }
    window.addEventListener('resize', () => { applyMode(); this.measure(); });
    applyMode();

    const { chartToggle, chartSummary, topbarToggle, map } = this.dom;
    if (topbarToggle) topbarToggle.addEventListener('click', () => this.setTopbarOpen(!this.topbarOpen));
    if (chartToggle) chartToggle.addEventListener('click', () => this.setChartsOpen(!this.chartsOpen));
    if (chartSummary) chartSummary.addEventListener('click', () => this.setChartsOpen(true));
    if (map) {
      map.addEventListener('pointerdown', () => {
        const toggle = this.dom.settingsToggle;
        if (toggle && toggle.checked && isCompactLayout() && !isBusy()) toggle.checked = false;
      }, true);
    }

    let timer = null;
    const onPanelResize = () => {
      this.measure();
      clearTimeout(timer);
      timer = setTimeout(onResize, 120);
    };
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(onPanelResize);
      [this.dom.statsBar, this.dom.bottomPanel].forEach((el) => el && ro.observe(el));
    }
  }

  _applyMode() {
    const compact = isCompactLayout();
    const landscape = compact && window.innerWidth > window.innerHeight;
    document.body.classList.toggle('compact', compact);
    document.body.classList.toggle('landscape', landscape);
    const orientation = landscape ? 'landscape' : 'portrait';
    if (orientation !== this.orientation) {
      this.orientation = orientation;
      this.setChartsOpen(this._load('Charts', false), { remember: false });
      this.setTopbarOpen(this._load('Topbar', true), { remember: false });
    }
  }

  _key(name) {
    return `${this.storageKey}${name}Open-${this.orientation || 'portrait'}`;
  }

  _load(name, fallback) {
    try {
      const v = localStorage.getItem(this._key(name));
      return v === null ? fallback : v === '1';
    } catch { return fallback; }
  }

  _save(name, open) {
    try { localStorage.setItem(this._key(name), open ? '1' : '0'); } catch {}
  }

  // Screen space covered by the top bar and the chart panel.
  measure() {
    const root = document.documentElement;
    const H = window.innerHeight;
    const stats = this.dom.statsBar?.getBoundingClientRect();
    const bottom = this.dom.bottomPanel?.getBoundingClientRect();
    const top = stats && stats.height > 0 ? Math.round(stats.bottom) : 0;
    const below = bottom && bottom.height > 0 ? Math.round(H - bottom.top + 8) : 0;
    root.style.setProperty('--top-h', `${top}px`);
    root.style.setProperty('--bottom-h', `${below}px`);
  }

  // Phones: shrink the top bar to play + date (and close the settings it holds).
  setTopbarOpen(open, { remember = true } = {}) {
    this.topbarOpen = !!open;
    const { statsBar, topbarToggle, settingsToggle } = this.dom;
    if (statsBar) statsBar.classList.toggle('collapsed', !this.topbarOpen);
    if (topbarToggle) {
      topbarToggle.setAttribute('aria-expanded', String(this.topbarOpen));
      topbarToggle.textContent = this.topbarOpen ? '▴' : '▾';
      topbarToggle.title = this.topbarOpen ? 'Shrink the top bar' : 'Show all controls';
    }
    if (!this.topbarOpen && settingsToggle) settingsToggle.checked = false;
    if (remember) this._save('Topbar', this.topbarOpen);
    this.measure();
  }

  // Phones: collapse the chart panel to a one-line summary.
  setChartsOpen(open, { remember = true } = {}) {
    this.chartsOpen = !!open;
    const { bottomPanel, chartToggle } = this.dom;
    if (bottomPanel) bottomPanel.classList.toggle('collapsed', !this.chartsOpen);
    if (chartToggle) {
      chartToggle.setAttribute('aria-expanded', String(this.chartsOpen));
      chartToggle.textContent = this.chartsOpen ? '▾' : '▴';
      chartToggle.title = this.chartsOpen ? 'Hide the graphs' : 'Show the graphs';
    }
    if (remember) this._save('Charts', this.chartsOpen);
    if (this.chartsOpen) requestAnimationFrame(() => this.onChartsShown());
    this.measure();
  }
}
