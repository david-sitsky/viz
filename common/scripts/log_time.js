// Prefixes every console.log/warn/error line with the local time (HH:MM:SS),
// so a scraper's log shows when WAF blocks happen and how long pages take.
// Shared by parkrun/scripts/update_weekly.js and
// parkrun-global/scripts/update_country.js.

function stamp(now = new Date()) {
  return `[${now.toTimeString().slice(0, 8)}]`;
}

// Leading newlines stay in front of the stamp, so blank separator lines remain.
function withStamp(args, now) {
  if (typeof args[0] === 'string') {
    const m = /^\n*/.exec(args[0]);
    return [`${m[0]}${stamp(now)} ${args[0].slice(m[0].length)}`, ...args.slice(1)];
  }
  return [stamp(now), ...args];
}

function timestampConsole(target = console) {
  for (const method of ['log', 'warn', 'error']) {
    const original = target[method].bind(target);
    target[method] = (...args) => original(...withStamp(args));
  }
}

module.exports = { timestampConsole, withStamp, stamp };
