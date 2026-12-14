# Parkrun Worldwide

The global sibling of [`../parkrun`](../parkrun): the same scrape → per-event CSV →
binary blob → animated map pipeline, run separately for every parkrun country.

## Data layout

```
data/<country>/events_catalog.json   Saturday 5k events (live + closed), keyed by parkrun's global event id
data/<country>/events/<event>.csv    full event history: event_number,date,finishers,volunteers
data/<country>/raw_events.csv        consolidated Saturday runs for the country (generated)
data/parkrun.bin, data/metadata.json combined blob for the browser (generated, git-ignored)
```

Countries and their websites / time zones are listed in `scripts/countries.json`, each
with a status:

| Status | Meaning |
|---|---|
| `active` | Live site; updated weekly by its own workflow. |
| `closed` | Country closed but the site still serves every history page (France, 2022). Backfilled once. |

Only run counts are stored. Names and finish times are never read from the page, so the CSVs
hold no personal data.

Every country site uses the same results-table layout and shows dates as DD/MM/YYYY,
including parkrun.us. Rows also carry an ISO `data-date` attribute, which the scraper
prefers; both are parsed by `normalizeRunDate`, which rejects impossible dates (so a
US-style MM/DD date would fail loudly rather than be swapped silently).

## Scripts

| Script | Purpose |
|---|---|
| `scripts/discover_events.js [--country X] [--wayback]` | Build/refresh catalogs from `images.parkrun.com/events.json`. `--wayback` also recovers **closed** events (incl. France) from archived snapshots of `events.json` (2019+) and the older `geo.xml` (2013–2019). |
| `scripts/update_country.js --country X` | Fetch results for one country. Empty CSV → full history; otherwise only new Saturdays. Closed events are fetched once. Resumable; `--max-minutes` stops cleanly. |
| `scripts/build_blob.py` | Write each `raw_events.csv` and the combined `parkrun.bin` + `metadata.json`. |

Each history page holds an event's whole history, so a full backfill costs one request
per event, the same as a weekly update.

Requests go through one shared scheduler: at least `--delay` ms apart regardless of
`--concurrency`, and adaptive. A WAF response (403/405/429) pauses every worker (60 s,
doubling on consecutive blocks up to 5 min) and makes requests 1.5× slower; every 20
successful pages make them 10% faster again. parkrun's WAF starts answering 405 after a
few dozen quick pages, and the limit appears to be shared across all country domains,
so never run two scrapes at once.

```bash
node parkrun-global/scripts/update_country.js --country uk --dry-run   # what would be fetched
node parkrun-global/scripts/update_country.js --country uk --concurrency 2 --delay 1500
python3 parkrun-global/scripts/build_blob.py
npx playwright test parkrun-global/tests/
```

## Automation

* `.github/workflows/parkrun-global-<country>.yml`: one weekly workflow per active
  country, staggered through Sunday (UTC), each calling
  `parkrun-global-update-country.yml` and committing only `data/<country>/`.
* The reusable workflow can also be run by hand (e.g. `france`, which closed in 2022
  and only needs a one-off backfill).
* The site is deployed by the existing deploy workflows, which now also run
  `parkrun-global/scripts/build_blob.py`.

## Known gaps

* **Russia** (2014–2022) is left out: www.parkrun.ru is gone, and the Wayback Machine has
  a history page for only 21 of its 110 events.
* Events that closed before mid-2013 aren't in any archived event list, so they can't be discovered.
* If a closed event's URL slug was later reused by a new event, only the new event's history is available.
