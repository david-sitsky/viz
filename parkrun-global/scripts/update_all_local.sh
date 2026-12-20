#!/usr/bin/env bash
# Weekly parkrun data update for both apps, run from a home connection.
#
# parkrun's firewall (WAF) refuses GitHub's runners outright, so the scrapers
# cannot run in GitHub Actions. Run this on your own machine instead, by hand
# or from cron, e.g. every Sunday at 5 pm:
#
#   0 17 * * 0  /path/to/viz/parkrun-global/scripts/update_all_local.sh --push
#
# What it does, in order:
#   1. Parkrun Australia (parkrun/scripts/update_weekly.js).
#   2. Copies those Australian results into Parkrun Worldwide instead of
#      fetching the same pages twice (the two apps' CSVs are identical); only
#      events Worldwide has no data for yet are fetched (--backfill-only).
#   3. Every other active country in parkrun-global/scripts/countries.json, one
#      at a time (parkrun-global/scripts/update_country.js), with a short pause
#      between countries.
#   4. Rebuilds both blobs and runs the full test suite (which also checks that
#      every CSV holds only event_number,date,finishers,volunteers).
#   5. Prints a summary (each step's exit code, events that failed, and how
#      many regular events have last Saturday's results), then commits only the
#      parkrun data directories. With --push it also pushes, which triggers the
#      GitHub Pages deploy.
#
# Exit codes: 0 all good; 1 a step failed, or the data check found a dataset
# without last Saturday's results for most of its events (what was fetched is
# still committed); 3 parkrun refused this machine. Events listed in parkrun's
# directory before their first run fail every week until they start, so failed
# events are listed in the summary but don't by themselves count as a problem.
#
# If a scraper reports that parkrun is refusing this machine (exit code 3), no
# further countries are attempted; what was fetched is still tested and
# committed, and the script exits with 3. Re-running later resumes: each event
# is only fetched if it is behind.
#
# Options:
#   --push                push the data commit to origin/main
#   --no-commit           fetch, build and test only
#   --countries a,b,...   only these slugs (australia = both apps' Australia)
#   --pause <seconds>     pause between countries (default 120)
#   --count-requests      report how many requests each results page sends to
#                         parkrun's servers (by host and type); observes only
#
# Logs go to ${XDG_STATE_HOME:-~/.local/state}/parkrun-viz/.

set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO" || exit 1

PUSH=0
COMMIT=1
ONLY=""
PAUSE=120
SCRAPER_OPTS=(--concurrency 4 --delay 1000)
while [ $# -gt 0 ]; do
  case "$1" in
    --push) PUSH=1 ;;
    --no-commit) COMMIT=0 ;;
    --countries) ONLY="$2"; shift ;;
    --pause) PAUSE="$2"; shift ;;
    --count-requests) SCRAPER_OPTS+=(--count-requests) ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/parkrun-viz"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/update-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1

# One run at a time (two scrapes at once would share the same WAF budget).
exec 9>"$LOG_DIR/update.lock"
if ! flock -n 9; then
  echo "Another parkrun update is already running; exiting."
  exit 1
fi

log() { echo "=== $(date '+%Y-%m-%d %H:%M:%S') $*"; }

want() {  # want <slug>: is this country selected?
  [ -z "$ONLY" ] && return 0
  case ",$ONLY," in *",$1,"*) return 0 ;; esac
  return 1
}

# Start from the latest main so the data commit is a simple fast-forward.
if [ "$COMMIT" -eq 1 ]; then
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "$branch" != "main" ]; then
    echo "Check out main first (currently on $branch)."
    exit 1
  fi
  if git diff --cached --quiet; then :; else
    echo "Something is already staged; commit or unstage it first."
    exit 1
  fi
  git fetch -q origin main && git merge -q --ff-only origin/main || {
    echo "Could not fast-forward main to origin/main; sort that out first."
    exit 1
  }
fi

log "Log: $LOG"
blocked=0
failures=0
SUMMARY=""
started=$(date +%s)
first=1

pause_between() {
  if [ "$first" -eq 0 ] && [ "$PAUSE" -gt 0 ]; then sleep "$PAUSE"; fi
  first=0
}

run_step() {  # run_step <label> <command...>; sets blocked=1 on exit code 3
  local label="$1"; shift
  local s=$(date +%s)
  log "START $label"
  "$@"
  local rc=$?
  local mins=$(( ($(date +%s) - s) / 60 ))
  log "END $label rc=$rc elapsed=$(( $(date +%s) - s ))s"
  SUMMARY+="$(printf '  %-26s rc=%s  %3s min' "$label" "$rc" "$mins")"$'\n'
  [ "$rc" -ne 0 ] && failures=$((failures + 1))
  if [ "$rc" -eq 3 ]; then
    blocked=1
    log "parkrun is refusing this machine; not attempting any more countries."
  fi
  return 0
}

# 1. Parkrun Australia.
if want australia; then
  pause_between
  run_step "Parkrun Australia" node parkrun/scripts/update_weekly.js "${SCRAPER_OPTS[@]}"

  # 2. Reuse those results for Parkrun Worldwide's Australia. Only copy when the
  #    Australian CSV extends the Worldwide one (same history, more rows).
  copied=0
  for src in parkrun/data/events/*.csv; do
    dst="parkrun-global/data/australia/events/$(basename "$src")"
    [ -f "$dst" ] || continue
    cmp -s "$src" "$dst" && continue
    if head -c "$(stat -c %s "$dst")" "$src" | cmp -s - "$dst"; then
      cp "$src" "$dst"
      copied=$((copied + 1))
    fi
  done
  log "Copied $copied updated Australian event CSV(s) into Parkrun Worldwide"

  # Only events with no data yet (e.g. new this week) are fetched directly.
  # Events that are merely behind didn't run last Saturday: Parkrun Australia
  # has just checked them, so fetching them again would only repeat requests.
  if [ "$blocked" -eq 0 ]; then
    run_step "Worldwide australia" node parkrun-global/scripts/update_country.js --country australia --backfill-only "${SCRAPER_OPTS[@]}"
  fi
fi

# 3. Every other active country.
for slug in $(node -e "
  const c = require('./parkrun-global/scripts/countries.json');
  console.log(c.filter((x) => x.status === 'active' && x.slug !== 'australia').map((x) => x.slug).join(' '));
"); do
  [ "$blocked" -eq 1 ] && break
  want "$slug" || continue
  pause_between
  run_step "Worldwide $slug" node parkrun-global/scripts/update_country.js --country "$slug" "${SCRAPER_OPTS[@]}"
done

log "Scraping finished in $(( ($(date +%s) - started) / 60 )) min"

# Events that could not be fetched, as reported by the scrapers in this log.
# Scraper lines start with a [HH:MM:SS] timestamp.
failed_events="$(grep -hE '^(\[[0-9:]{8}\] )?(Failed events|Refused by the WAF):' "$LOG" | sed -E 's/^(\[[0-9:]{8}\] )?[^:]*: //' | tr '\n' ',' | sed 's/,$//')"

# 4. Rebuild and test.
python3 parkrun/scripts/build_blob.py >/dev/null || { log "parkrun build_blob.py failed"; exit 1; }
python3 parkrun-global/scripts/build_blob.py | tail -2 || { log "parkrun-global build_blob.py failed"; exit 1; }
log "Running the test suite"
if ! npm run test -- --reporter=dot; then
  log "Tests failed: nothing committed. See $LOG"
  exit 1
fi

# Put back the ?v= cache-bust stamps the test run rewrites (files whose only
# change is a stamp), so they don't linger as local modifications.
for f in $(git diff --name-only); do
  if [ -z "$(git diff -U0 -- "$f" | grep -E '^[+-][^+-]' | grep -v '?v=')" ]; then
    git checkout -q -- "$f"
  fi
done

# Summary.
echo
echo "================ Summary ================"
printf '%s' "$SUMMARY"
[ -n "$failed_events" ] && echo "  Events not fetched: $failed_events"
echo
echo "Last Saturday's results per dataset (the same check GitHub runs every Wednesday):"
if ! node parkrun-global/scripts/check_freshness.js; then
  # Countries left out with --countries are expected to be behind.
  [ -z "$ONLY" ] && failures=$((failures + 1))
fi
echo "========================================="

# 5. Commit only the data directories.
if [ "$COMMIT" -eq 1 ]; then
  git add parkrun/data/events parkrun/data/events_catalog.json parkrun/data/raw_events.csv parkrun-global/data
  if git diff --cached --quiet; then
    log "No new results to commit"
  else
    git commit -q -m "chore(parkrun): weekly data update from a home connection" \
      -m "Fetched by parkrun-global/scripts/update_all_local.sh." && log "Committed $(git rev-parse --short HEAD)"
    if [ "$PUSH" -eq 1 ]; then
      git fetch -q origin main
      if git rebase -q --autostash origin/main && git push -q origin main; then
        log "Pushed to origin/main"
      else
        git rebase --abort 2>/dev/null
        log "Push failed; the commit is kept locally. Push it by hand."
        exit 1
      fi
    fi
  fi
fi

[ "$blocked" -eq 1 ] && exit 3
[ "$failures" -gt 0 ] && { log "Finished with problems (see the summary above)"; exit 1; }
log "Finished without problems"
exit 0
