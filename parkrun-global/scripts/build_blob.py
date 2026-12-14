"""Compile parkrun-global data into the browser payload.

Inputs  (per country, see scripts/countries.json):
    data/<slug>/events_catalog.json
    data/<slug>/events/<eventname>.csv
Outputs:
    data/<slug>/raw_events.csv   consolidated Saturday runs for that country (committed)
    data/parkrun.bin             combined binary blob for all countries (build artifact)
    data/metadata.json           blob index: weeks, offsets, countries, events (build artifact)

The binary record layout is identical to parkrun/ (16 bytes, '<HBxffHH'):
    uint16 event_id     parkrun's global event id (stable across countries & years)
    uint8  region_id    index into metadata.countries
    pad    1 byte
    f32    lon, f32 lat
    uint16 finishers
    uint16 event_number

Usage:
    python3 parkrun-global/scripts/build_blob.py
"""
import csv
import json
import os
import struct
from datetime import datetime, timedelta

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
DATA_DIR = os.path.join(ROOT, 'data')
COUNTRIES_FILE = os.path.join(ROOT, 'scripts', 'countries.json')
BIN_FILE = os.path.join(DATA_DIR, 'parkrun.bin')
METADATA_FILE = os.path.join(DATA_DIR, 'metadata.json')

RECORD_FORMAT = '<HBxffHH'
RECORD_SIZE = struct.calcsize(RECORD_FORMAT)
assert RECORD_SIZE == 16

EVENT_FIELDS = ('id', 'eventname', 'longName', 'shortName', 'location', 'lon', 'lat',
                'status', 'closedDate', 'relocatedTo', 'note')


def is_saturday_event(ev):
    return ev.get('seriesid', 1) == 1 and 'juniors' not in ev['eventname'].lower()


def load_country(country, region_id):
    """Return (events_meta, runs) for one country, or (None, None) if it has no data."""
    cdir = os.path.join(DATA_DIR, country['slug'])
    catalog_file = os.path.join(cdir, 'events_catalog.json')
    events_dir = os.path.join(cdir, 'events')
    if not os.path.exists(catalog_file):
        return None, None

    with open(catalog_file, encoding='utf-8') as f:
        catalog = [ev for ev in json.load(f) if is_saturday_event(ev)]

    events_meta = []
    runs = []
    for ev in catalog:
        if ev.get('lat') is None or ev.get('lon') is None:
            print(f"  [warn] {country['slug']}/{ev['eventname']} has no coordinates; skipped")
            continue
        path = os.path.join(events_dir, ev['eventname'] + '.csv')
        ev_runs = []
        if os.path.exists(path):
            with open(path, encoding='utf-8', newline='') as f:
                for row in csv.DictReader(f):
                    try:
                        d = datetime.strptime(row['date'], '%Y-%m-%d')
                    except (KeyError, ValueError):
                        continue
                    if d.weekday() != 5:
                        # Saturday events only (drops Christmas / New Year's Day specials)
                        continue
                    ev_runs.append({
                        'event_id': ev['id'],
                        'eventname': ev['eventname'],
                        'event_number': int(row.get('event_number') or 0),
                        'date': row['date'],
                        'date_obj': d,
                        'lon': ev['lon'],
                        'lat': ev['lat'],
                        'region_id': region_id,
                        'finishers': int(row.get('finishers') or 0),
                    })
        meta = {k: ev[k] for k in EVENT_FIELDS if ev.get(k) not in (None, '')}
        meta['state_id'] = region_id  # field name shared with the Australian app
        meta['status'] = ev.get('status', 'active')
        events_meta.append(meta)
        runs.extend(ev_runs)
    return events_meta, runs


def write_raw_events(country, runs):
    path = os.path.join(DATA_DIR, country['slug'], 'raw_events.csv')
    runs_sorted = sorted(runs, key=lambda r: (r['date'], r['event_id']))
    with open(path, 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, lineterminator='\n')
        w.writerow(['date', 'eventname', 'event_id', 'finishers', 'country_id'])
        for r in runs_sorted:
            w.writerow([r['date'], r['eventname'], r['event_id'], r['finishers'], r['region_id']])
    return len(runs_sorted)


def main():
    with open(COUNTRIES_FILE, encoding='utf-8') as f:
        countries = json.load(f)

    regions = []         # countries that actually have a catalog, in countries.json order
    all_events = []
    all_runs = []
    seen_ids = {}

    for country in countries:
        region_id = len(regions)
        events_meta, runs = load_country(country, region_id)
        if events_meta is None:
            continue
        n = write_raw_events(country, runs)
        print(f"{country['name']:<16} {len(events_meta):>5} events  {n:>8} Saturday runs")
        for ev in events_meta:
            if ev['id'] in seen_ids:
                raise SystemExit(f"Duplicate event id {ev['id']} in {country['slug']} and {seen_ids[ev['id']]}")
            if ev['id'] > 0xFFFF:
                raise SystemExit(f"Event id {ev['id']} exceeds uint16; widen the record format")
            seen_ids[ev['id']] = country['slug']
        regions.append(country)
        all_events.extend(events_meta)
        all_runs.extend(runs)

    if len(regions) > 255:
        raise SystemExit('Too many regions for uint8 region_id')
    if not all_runs:
        raise SystemExit('No runs found in any country; nothing to build.')

    earliest = min(r['date_obj'] for r in all_runs)
    latest = max(r['date_obj'] for r in all_runs)
    start_saturday = earliest - timedelta(days=(earliest.weekday() - 5) % 7)
    total_weeks = (latest - start_saturday).days // 7 + 1

    weeks = [[] for _ in range(total_weeks)]
    for r in all_runs:
        weeks[(r['date_obj'] - start_saturday).days // 7].append(r)
    for w in weeks:
        w.sort(key=lambda r: r['event_id'])

    week_offsets, week_stats = [], []
    cumulative, established = 0, set()
    count = 0
    with open(BIN_FILE, 'wb') as f:
        for w_idx, w_runs in enumerate(weeks):
            week_offsets.append(count)
            w_fin = 0
            for r in w_runs:
                f.write(struct.pack(RECORD_FORMAT, r['event_id'], r['region_id'], r['lon'], r['lat'],
                                    min(r['finishers'], 0xFFFF), min(r['event_number'], 0xFFFF)))
                w_fin += r['finishers']
                established.add(r['event_id'])
            count += len(w_runs)
            cumulative += w_fin
            week_stats.append({
                'date': (start_saturday + timedelta(days=7 * w_idx)).strftime('%Y-%m-%d'),
                'finishers': w_fin,
                'activeEvents': len(w_runs),
                'cumulativeFinishers': cumulative,
                'totalEventsEstablished': len(established),
            })
    week_offsets.append(count)

    metadata = {
        'startDate': start_saturday.strftime('%Y-%m-%d'),
        'endDate': latest.strftime('%Y-%m-%d'),
        'totalWeeks': total_weeks,
        'recordCount': count,
        'recordSize': RECORD_SIZE,
        'weekOffsets': week_offsets,
        'weekStats': week_stats,
        'states': [c['name'] for c in regions],
        'countries': [{k: c[k] for k in ('slug', 'name', 'short', 'domain', 'status')} for c in regions],
        'events': sorted(all_events, key=lambda e: e['id']),
    }
    with open(METADATA_FILE, 'w', encoding='utf-8') as f:
        json.dump(metadata, f, separators=(',', ':'))

    print(f"\n{count} runs over {total_weeks} weeks ({metadata['startDate']} .. {metadata['endDate']}), "
          f"{len(all_events)} events in {len(regions)} countries")
    print(f"Wrote {BIN_FILE} ({os.path.getsize(BIN_FILE) / 1048576:.2f} MB) and {METADATA_FILE} "
          f"({os.path.getsize(METADATA_FILE) / 1048576:.2f} MB)")


if __name__ == '__main__':
    main()
