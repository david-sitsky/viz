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
| `active` | Live site; updated weekly by `scripts/update_all_local.sh`. |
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
| `scripts/update_all_local.sh [--push]` | The weekly update for both Parkrun apps, run from a home connection (see Automation). |

Each history page holds an event's whole history, so a full backfill costs one request
per event, the same as a weekly update.

Requests go through one shared scheduler: at least `--delay` ms apart regardless of
`--concurrency`, and adaptive. A WAF response (403/405/429) pauses every worker (60 s,
doubling on consecutive blocks up to 5 min) and makes requests 1.5× slower; every 20
successful pages make them 10% faster again. parkrun's WAF starts answering 405 after a
few dozen quick pages, and the limit appears to be shared across all country domains,
so never run two scrapes at once.

If the WAF refuses the machine outright (an event uses up all its retries before any
page has loaded, or three events in a row do), the scraper stops taking events, keeps
what it has written and exits with code 3 (`common/scripts/waf_guard.js`).

```bash
node parkrun-global/scripts/update_country.js --country uk --dry-run   # what would be fetched
node parkrun-global/scripts/update_country.js --country uk --concurrency 2 --delay 1500
python3 parkrun-global/scripts/build_blob.py
npx playwright test parkrun-global/tests/
```

## Automation

parkrun's firewall refuses GitHub's runners outright (Dec 2026: every request answered
405, and the Australian weekly workflow had not completed a real update since it was
added), so the scrapers run from a home connection:

```bash
parkrun-global/scripts/update_all_local.sh           # fetch, rebuild, test, commit data
parkrun-global/scripts/update_all_local.sh --push    # ... and push (deploys the site)
parkrun-global/scripts/update_all_local.sh --countries newzealand,japan --no-commit
```

`--count-requests` (also accepted by both scrapers) prints how many requests each results
page actually sends, by host and type. parkrun's WAF counts every request to its servers,
not just pages, so scripts or data calls a page makes to the same host use up the limit too. Measuring
this showed every page also loaded a frame from www.parkrun.com, which is behind the same
load balancer, so pages now load only themselves and their stylesheets
(`common/scripts/page_filter.js`): one request per event against the limit.
Numbers are read from each results row's `data-finishers` / `data-volunteers` attributes
(`common/scripts/results_rows.js`), not from the visible cells, which hold each number twice
and rely on CSS to hide one copy. To re-fetch a few events (e.g. after deleting bad rows),
pass `--events a,b` to `update_country.js`.

It updates Parkrun Australia, copies those results into this app's `data/australia/`
(the CSVs are identical, so the same pages aren't fetched twice), then each other active
country in turn with a 2-minute pause, rebuilds both blobs, runs the full test suite and
commits only the parkrun data directories. A weekly run costs about one request per event
(~2,650 pages, Australia counted once) and takes several hours. Logs go to `~/.local/state/parkrun-viz/`. For cron,
e.g. Sundays at 5 pm:

```
0 17 * * 0  /path/to/viz/parkrun-global/scripts/update_all_local.sh --push
```

* `.github/workflows/parkrun-global-<country>.yml` and `parkrun-weekly-update.yml` are
  kept for manual runs only and have no schedule (a test enforces this).
* The site is deployed by the existing deploy workflows, which also run
  `parkrun-global/scripts/build_blob.py`.

## Known gaps

* **Russia** (2014–2022) is left out: www.parkrun.ru is gone, and the Wayback Machine has
  a history page for only 21 of its 110 events.
* Events that closed before mid-2013 aren't in any archived event list, so they can't be discovered.
* If a closed event's URL slug was later reused by a new event, only the new event's history is available.
