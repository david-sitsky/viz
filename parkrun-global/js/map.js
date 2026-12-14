import { MapFramer } from '../../common/js/map_framing.js';
const maplibregl = globalThis.maplibregl;
const MapboxOverlay = globalThis.deck.MapboxOverlay || globalThis.deck.MapLibreOverlay;
const ScatterplotLayer = globalThis.deck.ScatterplotLayer;

export const MAP_STYLES = {
  dark:      'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  streets:   'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json',
  satellite: '../common/data/satellite-style.json',
};

// Color ramp: Cyan -> Lime -> Amber -> Orange -> Crimson
const COLOR_STOPS = [
  { val: 0,   rgb: [34, 211, 238] },  // Cyan (#22d3ee)
  { val: 60,  rgb: [45, 212, 191] },  // Teal
  { val: 120, rgb: [132, 204, 22] },  // Lime (#84cc16)
  { val: 220, rgb: [245, 158, 11] },  // Amber (#f59e0b)
  { val: 380, rgb: [249, 115, 22] },  // Bright Orange (#f97316)
  { val: 600, rgb: [225, 29, 72] }    // Crimson/Rose (#e11d48)
];

export function getRunnerColor(finishers, alpha = 210) {
  if (finishers <= COLOR_STOPS[0].val) {
    const c = COLOR_STOPS[0].rgb;
    return [c[0], c[1], c[2], alpha];
  }
  for (let i = 0; i < COLOR_STOPS.length - 1; i++) {
    const s1 = COLOR_STOPS[i];
    const s2 = COLOR_STOPS[i + 1];
    if (finishers <= s2.val) {
      const t = (finishers - s1.val) / (s2.val - s1.val);
      const r = Math.round(s1.rgb[0] + t * (s2.rgb[0] - s1.rgb[0]));
      const g = Math.round(s1.rgb[1] + t * (s2.rgb[1] - s1.rgb[1]));
      const b = Math.round(s1.rgb[2] + t * (s2.rgb[2] - s1.rgb[2]));
      return [r, g, b, alpha];
    }
  }
  const last = COLOR_STOPS[COLOR_STOPS.length - 1].rgb;
  return [last[0], last[1], last[2], alpha];
}

// Frame the inhabited world (parkrun spans roughly 47°S..70°N). The longitude
// centre sits slightly east of Greenwich so the Americas, Europe/Africa and
// Australasia all fit on a typical desktop screen.
export function calculateOptimalWorldViewport() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const isMobilePortrait = (w <= 640 && h > w);
  const centerLng = isMobilePortrait ? 10 : 25;
  const centerLat = isMobilePortrait ? 5 : 18;
  // Web-mercator world width is 512 * 2^zoom px; fit ~330° of longitude.
  const zoom = Math.max(0.2, Math.min(2.2, Math.log2((w * 360) / (512 * 330))));
  return { longitude: centerLng, latitude: centerLat, zoom };
}

// Framing helpers live in common/js/map_framing.js (shared with ../parkrun);
// re-exported here for the tests.
export {
  computeEventBounds, COMPACT_QUERY, isCompactLayout, getObstructedPadding, bestLongitudeWindow,
} from '../../common/js/map_framing.js';

export class ParkrunMap {
  constructor(containerId, data, onSelectRecord = null) {
    this.data = data;
    this.onSelectRecord = onSelectRecord;
    this.currentWeek = 0;
    this.showAllEstablished = true;
    this.pinnedRecord = null;
    this.hoveredRecord = null;
    this.lastHoverPos = null;
    this.lastPinnedPos = null;
    this.selectedStateIds = new Set(Array.from({ length: data.numRegions || 1 }, (_, i) => i));

    const initialView = calculateOptimalWorldViewport();

    this.map = new maplibregl.Map({
      container: containerId,
      style: MAP_STYLES.dark,
      center: [initialView.longitude, initialView.latitude],
      zoom: initialView.zoom,
      // Slightly negative so a narrow phone can still show New Zealand to the USA.
      minZoom: -1,
      maxZoom: 18,
      pitchWithRotate: false,
      dragRotate: false,
      touchPitch: false,
      renderWorldCopies: true,
    });

    if (this.map.touchZoomRotate) {
      this.map.touchZoomRotate.disableRotation();
      if (typeof this.map.touchZoomRotate.setZoomThreshold === 'function') {
        this.map.touchZoomRotate.setZoomThreshold(0.01);
      }
    }

    const isMobileDevice = typeof window !== 'undefined' && (window.innerWidth <= 640 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches));
    this.overlay = new MapboxOverlay({
      interleaved: false,
      pickingRadius: isMobileDevice ? 24 : 14,
      onClick: (info) => this._handleClick(info),
      onHover: (info) => this._handleHover(info),
    });

    this.map.addControl(this.overlay);

    const syncDeck = () => {
      this._updateLayers();
    };

    this.map.on('load', syncDeck);
    this.map.on('styledata', syncDeck);
    this.map.on('resize', syncDeck);
    this.map.on('zoomend', syncDeck);

    // Dismiss pinned tooltip when clicking bare map
    this.map.on('click', (e) => {
      // If clicked on empty map space
      if (!this._lastPickedObject) {
        if (this.pinnedRecord) {
          this.clearPin();
        }
      }
      this._lastPickedObject = null;
    });

    const mapContainer = document.getElementById(containerId);
    if (mapContainer && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        this.map.resize();
      });
      ro.observe(mapContainer);
    }
    window.addEventListener('resize', () => {
      this.map.resize();
      // Keep every country in view on rotation / resize until the user moves the map.
      this.refit();
    });
    this.framer = new MapFramer(this.map, {
      getEvents: () => this.data.metadata.events,
      getWeights: () => this._eventTotals(),
      maxZoom: 4,
    });
  }

  // Total finishers per event id (computed once), used to favour busy regions.
  _eventTotals() {
    if (!this._totalsCache) {
      const totals = new Map();
      const { eventIds, finishers } = this.data;
      for (let i = 0; i < eventIds.length; i++) {
        totals.set(eventIds[i], (totals.get(eventIds[i]) || 0) + finishers[i]);
      }
      this._totalsCache = totals;
    }
    return this._totalsCache;
  }

  // Re-frame after the screen or the panels change size, unless the user has
  // moved the map themselves (then their view is kept).
  refit() {
    if (this.data && !this.framer.userMoved) this.fitToEvents();
  }

  // Frame all venues in the unobstructed part of the screen.
  fitToEvents() {
    this.framer.fit();
    this.fitMode = this.framer.mode;
    this.fitWindow = this.framer.window;
  }

  setStyle(styleKey) {
    const styleUrl = MAP_STYLES[styleKey] || MAP_STYLES.dark;
    this.map.setStyle(styleUrl);
  }

  setWeek(weekIdx) {
    this.currentWeek = Math.max(0, Math.min(weekIdx, this.data.metadata.totalWeeks - 1));
    this._updateLayers();
  }

  toggleEstablishedMarkers(show) {
    this.showAllEstablished = show;
    this._updateLayers();
  }

  setSelectedStates(stateIdsSet) {
    this.selectedStateIds = stateIdsSet;
    const target = this.pinnedRecord || this.hoveredRecord;
    if (target && this.selectedStateIds) {
      const stateId = (target.stateId !== undefined) ? target.stateId : this.data.eventMap.get(target.eventId)?.state_id;
      if (stateId !== undefined && !this.selectedStateIds.has(stateId)) {
        this.clearPin();
      }
    }
    this._updateLayers();
  }

  clearPin() {
    this.pinnedRecord = null;
    this.lastPinnedPos = null;
    this._lastPickedObject = null;
    if (this.onSelectRecord) this.onSelectRecord(null);
    this._updateLayers();
  }

  _handleHover(info) {
    if (this.map && (this.map.isMoving() || this.map.isZooming())) return;
    if (this.pinnedRecord) return; // Keep pinned popup open

    const isMobile = typeof window !== 'undefined' && (window.innerWidth <= 640 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches));

    const container = document.getElementById(this.map.getContainer().id);
    if (!info || info.index < 0 || !info.object) {
      if (container) container.style.cursor = '';
      this.hoveredRecord = null;
      this.lastHoverPos = null;
      if (!isMobile && this.onSelectRecord) this.onSelectRecord(null);
      return;
    }

    if (isMobile) {
      // On mobile / touch devices, any tap on a venue is treated as a pinned popup with filtering
      this._handleClick(info);
      return;
    }

    if (container) container.style.cursor = 'pointer';
    this.hoveredRecord = info.object;
    this.lastHoverPos = { x: info.x, y: info.y };
    if (this.onSelectRecord) {
      this.onSelectRecord(info.object, info.x, info.y, false);
    }
  }

  _handleClick(info) {
    if (!info || info.index < 0 || !info.object) return;
    this._lastPickedObject = info.object;
    this.pinnedRecord = info.object;
    this.lastPinnedPos = { x: info.x, y: info.y };
    if (this.onSelectRecord) {
      this.onSelectRecord(info.object, info.x, info.y, true);
    }
    this._updateLayers();
  }

  _updateLayers() {
    const { weekOffsets, totalWeeks, weekStats } = this.data.metadata;
    const w = this.currentWeek;
    const startIdx = weekOffsets[w] || 0;
    const endIdx = (w + 1 < weekOffsets.length) ? weekOffsets[w + 1] : startIdx;
    const weekDate = weekStats[w] ? weekStats[w].date : '';

    const isMobile = window.innerWidth <= 600;
    // Shrink circles when zoomed out to the whole world (dense regions such as the
    // UK would otherwise merge into one blob); full size from country zoom (~3) in.
    const zoom = this.map ? this.map.getZoom() : 3;
    const zoomFactor = Math.max(0.4, Math.min(1, 0.25 + zoom * 0.25));
    const radiusScale = (isMobile ? 0.85 : 1.15) * zoomFactor;

    const activeRecords = [];
    for (let i = startIdx; i < endIdx; i++) {
      const sid = this.data.stateIds[i];
      if (this.selectedStateIds && !this.selectedStateIds.has(sid)) {
        continue;
      }
      const evId = this.data.eventIds[i];
      const evMeta = this.data.eventMap.get(evId);
      const placename = evMeta ? (evMeta.shortName || evMeta.longName.replace(/\s+parkrun.*/i, '')) : `Event #${evId}`;
      activeRecords.push({
        recordIndex: i,
        eventId: evId,
        eventNumber: this.data.eventNumbers ? this.data.eventNumbers[i] : null,
        stateId: sid,
        lon: this.data.positions[i * 2],
        lat: this.data.positions[i * 2 + 1],
        finishers: this.data.finishers[i],
        date: weekDate,
        placename: placename,
        name: evMeta ? evMeta.longName : `Event #${evId}`,
        location: evMeta ? evMeta.location : '',
        eventname: evMeta ? evMeta.eventname : '',
        status: evMeta ? evMeta.status : 'active',
        closedDate: evMeta ? evMeta.closedDate : '',
        relocatedTo: evMeta ? evMeta.relocatedTo : undefined,
        note: evMeta ? evMeta.note : undefined
      });
    }

    const layers = [];

    // Layer 1: Established past locations (dim gray background dots).
    // Walk events in first-run order (O(events)) rather than every past record.
    if (this.showAllEstablished && startIdx > 0) {
      const currentActiveIds = new Set(activeRecords.map(r => r.eventId));
      const establishedEvents = [];
      const ordered = this.data.eventsByFirstWeek || [];

      for (let k = 0; k < ordered.length && ordered[k].fw < w; k++) {
        const id = ordered[k].eid;
        if (currentActiveIds.has(id)) continue;
        const evMeta = this.data.eventMap.get(id);
        if (!evMeta) continue;
        const sid = evMeta.state_id;
        if (this.selectedStateIds && !this.selectedStateIds.has(sid)) continue;
        const placename = evMeta.shortName || evMeta.longName.replace(/\s+parkrun.*/i, '');
        establishedEvents.push({
          eventId: id,
          stateId: sid,
          lon: evMeta.lon,
          lat: evMeta.lat,
          placename: placename,
          name: evMeta.longName,
          location: evMeta.location,
          eventname: evMeta.eventname,
          isPastVenue: true,
          isInactiveThisWeek: true,
          date: weekDate,
          finishers: 0,
          eventNumber: null,
          status: evMeta.status,
          closedDate: evMeta.closedDate,
          relocatedTo: evMeta.relocatedTo,
          note: evMeta.note
        });
      }

      if (establishedEvents.length > 0) {
        layers.push(
          new ScatterplotLayer({
            id: 'established-locations',
            data: establishedEvents,
            getPosition: d => [d.lon, d.lat],
            getRadius: 3.5,
            radiusUnits: 'pixels',
            radiusMinPixels: 2.5,
            radiusMaxPixels: 6,
            getFillColor: [140, 150, 165, 80],
            stroked: true,
            getLineColor: [200, 215, 230, 140],
            getLineWidth: 0.8,
            lineWidthUnits: 'pixels',
            pickable: true,
            updateTriggers: {
              data: [w]
            }
          })
        );
      }
    }

    // Layer 2: Pulse glow halo with color graduation matching turnout
    layers.push(
      new ScatterplotLayer({
        id: 'active-events-glow',
        data: activeRecords,
        getPosition: d => [d.lon, d.lat],
        getRadius: d => Math.sqrt(Math.max(1, d.finishers)) * (radiusScale * 1.7),
        radiusUnits: 'pixels',
        radiusMinPixels: 4 * zoomFactor,
        radiusMaxPixels: 55 * zoomFactor,
        getFillColor: d => getRunnerColor(d.finishers, 45),
        stroked: false,
        pickable: false,
        transitions: {
          getRadius: 250
        },
        updateTriggers: {
          data: [w]
        }
      })
    );

    // Layer 3: Main active event circles sized by sqrt(finishers) in PIXELS
    // so that Circle Area on screen is strictly proportional to runner count!
    layers.push(
      new ScatterplotLayer({
        id: 'active-events',
        data: activeRecords,
        getPosition: d => [d.lon, d.lat],
        getRadius: d => Math.sqrt(Math.max(1, d.finishers)) * radiusScale,
        radiusUnits: 'pixels',
        radiusMinPixels: Math.max(2, 3 * zoomFactor),
        radiusMaxPixels: 38 * zoomFactor,
        getFillColor: d => getRunnerColor(d.finishers, 225),
        getLineColor: [255, 255, 255, 240],
        getLineWidth: 1.2,
        lineWidthUnits: 'pixels',
        stroked: true,
        pickable: true,
        transitions: {
          getRadius: 250
        },
        updateTriggers: {
          data: [w]
        }
      })
    );

    // Layer 4: Pinned event highlight ring (shows which venue is currently filtered)
    if (this.pinnedRecord && this.pinnedRecord.lon && this.pinnedRecord.lat) {
      const p = this.pinnedRecord;
      layers.push(
        new ScatterplotLayer({
          id: 'pinned-event-highlight',
          data: [p],
          getPosition: d => [d.lon, d.lat],
          getRadius: d => Math.max(14, (Math.sqrt(Math.max(1, d.finishers || 0)) * radiusScale) + 5),
          radiusUnits: 'pixels',
          stroked: true,
          filled: false,
          getLineColor: [255, 255, 255, 250],
          getLineWidth: 2.5,
          lineWidthUnits: 'pixels',
          pickable: false,
          updateTriggers: {
            data: [p.eventId, p.finishers]
          }
        })
      );
    }

    // Update live hovered or pinned popup with current week's turnout
    const target = this.pinnedRecord || this.hoveredRecord;
    if (target && this.onSelectRecord) {
      const isPinned = !!this.pinnedRecord;
      const targetStateId = (target.stateId !== undefined) ? target.stateId : this.data.eventMap.get(target.eventId)?.state_id;
      if (this.selectedStateIds && targetStateId !== undefined && !this.selectedStateIds.has(targetStateId)) {
        this.clearPin();
        this.layers = layers; // last rendered layers (inspected by tests)
        this.overlay.setProps({ layers });
        return;
      }
      const matched = activeRecords.find(r => r.eventId === target.eventId);
      if (matched) {
        if (isPinned) this.pinnedRecord = matched;
        else this.hoveredRecord = matched;
        const pt = (this.map && matched.lon && matched.lat)
          ? this.map.project([matched.lon, matched.lat])
          : (isPinned ? this.lastPinnedPos : this.lastHoverPos);
        this.onSelectRecord(matched, pt ? pt.x : 0, pt ? pt.y : 0, isPinned);
      } else {
        const evMeta = this.data.eventMap.get(target.eventId);
        const inactiveRecord = {
          eventId: target.eventId,
          eventNumber: null,
          finishers: 0,
          isInactive: true,
          isPastVenue: true,
          date: weekDate,
          placename: target.placename,
          name: target.name,
          location: target.location,
          eventname: target.eventname,
          lon: target.lon || (evMeta ? evMeta.lon : 0),
          lat: target.lat || (evMeta ? evMeta.lat : 0),
          status: evMeta ? evMeta.status : (target.status || 'active'),
          closedDate: evMeta ? evMeta.closedDate : target.closedDate,
          relocatedTo: evMeta ? evMeta.relocatedTo : target.relocatedTo,
          note: evMeta ? evMeta.note : target.note
        };
        if (isPinned) this.pinnedRecord = inactiveRecord;
        else this.hoveredRecord = inactiveRecord;
        const pt = (this.map && inactiveRecord.lon && inactiveRecord.lat)
          ? this.map.project([inactiveRecord.lon, inactiveRecord.lat])
          : (isPinned ? this.lastPinnedPos : this.lastHoverPos);
        this.onSelectRecord(inactiveRecord, pt ? pt.x : 0, pt ? pt.y : 0, isPinned);
      }
    }

    this.layers = layers; // last rendered layers (inspected by tests)
    this.overlay.setProps({ layers });
  }
}
