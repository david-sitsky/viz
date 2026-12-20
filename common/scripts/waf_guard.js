// Decides when a parkrun scrape should give up because parkrun's WAF is
// refusing this machine outright, rather than just slowing it down.
//
// Shared by parkrun/scripts/update_weekly.js and
// parkrun-global/scripts/update_country.js.
//
// From a home connection blocks are temporary: a run can start blocked (e.g.
// straight after another country's run) and still get through after a few
// minutes of cooldown, and no event has ever used up all of its retries. From
// GitHub's runners every request is refused, so without this a run would keep
// retrying, one request every few minutes, until its time limit.
//
// The guard trips when
//   * an event uses up all its retries on WAF responses before any page in this
//     run has loaded (the machine looks blocked), or
//   * maxConsecutive events in a row use up their retries (blocked mid-run).
// Callers then stop taking new events, keep what they have already written and
// exit with WAF_BLOCKED_EXIT_CODE so a wrapper script can stop the whole run.

const WAF_BLOCKED_EXIT_CODE = 3;

function createWafGuard({ maxConsecutive = 3 } = {}) {
  let pagesLoaded = 0;
  let consecutiveBlockedEvents = 0;
  let reason = '';
  return {
    // A page loaded (any non-WAF response that let the event be processed).
    onPageLoaded() {
      pagesLoaded++;
      consecutiveBlockedEvents = 0;
    },
    // An event used up all of its retries on WAF responses.
    onEventBlocked() {
      consecutiveBlockedEvents++;
      if (reason) return;
      if (pagesLoaded === 0) {
        reason = 'every request so far has been refused by parkrun\'s firewall (WAF); ' +
          'this machine or network appears to be blocked';
      } else if (consecutiveBlockedEvents >= maxConsecutive) {
        reason = `${consecutiveBlockedEvents} events in a row were refused by parkrun's firewall (WAF) ` +
          'after every retry';
      }
    },
    get tripped() { return reason !== ''; },
    get reason() { return reason; },
  };
}

module.exports = { createWafGuard, WAF_BLOCKED_EXIT_CODE };
