// Lets a scraper's browser page load only the results page and its stylesheets.
//
// Shared by parkrun/scripts/update_weekly.js and
// parkrun-global/scripts/update_country.js.
//
// The results table is in the page's HTML. Stylesheets are still needed: each
// number cell holds the value twice and CSS hides one copy, so without CSS
// innerText reads "7575" instead of 75 (the old extension-based filter meant to
// block CSS, but parkrun's stylesheet URLs carry a ?v= suffix, so they always
// loaded). Stylesheets come from static.parkrun.com and fonts.googleapis.com, not
// the rate-limited load balancer. Measured with --count-requests (Dec 2026),
// each results page otherwise also loaded:
//   * https://www.parkrun.com/parkrun-smart-cookie/ in a frame. www.parkrun.com is
//     behind the same load balancer and WAF as every country site, so this frame
//     doubled the requests each event cost against parkrun's rate limit;
//   * ~20 scripts from static.parkrun.com, Zendesk, jsDelivr and cdnjs: no
//     effect on the limit, but wasted load.
// Requests to *.awswaf.com are still allowed: when the WAF answers with a
// challenge page, the browser runs it exactly as a visitor's browser would.

function isAllowedRequest(url, resourceType, isNavigation, mainHost) {
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  if (host === mainHost && resourceType === 'document' && isNavigation) return true;
  // Every www.parkrun.<tld> host is behind the rate-limited load balancer.
  if (resourceType === 'stylesheet' && !host.startsWith('www.parkrun.')) return true;
  if (host === 'awswaf.com' || host.endsWith('.awswaf.com')) return true;
  return false;
}

async function allowOnlyResultsPage(page, mainHost) {
  await page.route('**/*', (route) => {
    const req = route.request();
    const ok = isAllowedRequest(req.url(), req.resourceType(), req.isNavigationRequest() && req.frame() === page.mainFrame(), mainHost);
    return ok ? route.continue() : route.abort();
  });
}

module.exports = { allowOnlyResultsPage, isAllowedRequest };
