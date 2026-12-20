// Counts the requests a scraper's browser pages actually send, by host and
// resource type, to show how many requests each parkrun results page costs.
// parkrun's WAF limits requests per visitor, so every script or data request a
// page makes to parkrun's own servers uses up the same budget as the page.
//
// Used by parkrun/scripts/update_weekly.js and
// parkrun-global/scripts/update_country.js with --count-requests.
// It only observes: it never adds, blocks or repeats a request.

function createRequestCounter() {
  const counts = new Map(); // host -> Map(resourceType -> n)
  const documents = new Map(); // "status url" of every document -> n
  let failed = 0;

  function add(host, type) {
    if (!counts.has(host)) counts.set(host, new Map());
    const byType = counts.get(host);
    byType.set(type, (byType.get(type) || 0) + 1);
  }

  return {
    // Watch a Playwright page. A request counts once it reached a server
    // (it got a response); requests aborted by the scraper's own route
    // filter never do. Failed requests are counted separately.
    attach(page) {
      page.on('response', (resp) => {
        let host;
        try { host = new URL(resp.url()).hostname; } catch { return; }
        if (!host) return; // data: URLs and the like
        const type = resp.request().resourceType();
        add(host, type);
        if (type === 'document') {
          const key = `${resp.status()} ${resp.url().split('?')[0]}`;
          documents.set(key, (documents.get(key) || 0) + 1);
        }
      });
      page.on('requestfailed', (req) => {
        const err = (req.failure() && req.failure().errorText) || '';
        if (!/ERR_FAILED|ERR_ABORTED/.test(err)) failed++; // aborts are ours
      });
    },

    // Plain numbers, for tests and the report.
    summary(mainHost) {
      const hosts = [...counts.entries()].map(([host, byType]) => ({
        host,
        total: [...byType.values()].reduce((a, b) => a + b, 0),
        byType: Object.fromEntries([...byType.entries()].sort((a, b) => b[1] - a[1])),
      })).sort((a, b) => b.total - a.total);
      const main = hosts.find((h) => h.host === mainHost);
      const pages = main ? main.byType.document || 0 : 0;
      // Documents (pages and frames) from other hosts, e.g. an iframe from a
      // sibling site behind the same firewall.
      const otherDocuments = [...documents.entries()]
        .filter(([key]) => { try { return new URL(key.split(' ')[1]).hostname !== mainHost; } catch { return true; } })
        .map(([key, n]) => `${key} x${n}`);
      return { pages, perPage: pages ? main.total / pages : 0, hosts, failed, otherDocuments };
    },

    report(mainHost) {
      const s = this.summary(mainHost);
      const lines = [`\nRequests sent by the browser (--count-requests), ${s.pages} results page(s) loaded:`];
      for (const h of s.hosts) {
        const types = Object.entries(h.byType).map(([t, n]) => `${t} ${n}`).join(', ');
        const note = h.host === mainHost ? `  <- ${(h.total / Math.max(1, s.pages)).toFixed(1)} per page` : '';
        lines.push(`  ${h.host.padEnd(28)} ${String(h.total).padStart(6)}  (${types})${note}`);
      }
      if (s.otherDocuments.length) {
        lines.push('  Pages/frames from other hosts:');
        for (const d of s.otherDocuments) lines.push(`    ${d}`);
      }
      if (s.failed) lines.push(`  ${s.failed} request(s) failed in the network`);
      return lines.join('\n');
    },
  };
}

module.exports = { createRequestCounter };
