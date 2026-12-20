// Reads run number, date, finishers and volunteers from an event history page
// (/<event>/results/eventhistory/), without relying on CSS and without reading
// any names. Shared by parkrun/scripts/update_weekly.js and
// parkrun-global/scripts/update_country.js.
//
// Each row carries the values as attributes:
//   <tr class="Results-table-row" data-parkrun="867" data-date="2026-12-12"
//       data-finishers="260" data-volunteers="52">
// The visible cells hold each number twice and rely on CSS to hide one copy:
//   <td><span class="Results-hideTablet">260</span><span class="Results-tablet hideDetailed">260</span>...
// The scrapers used to read td.innerText. 21 Dec 2026: on 7 of ~2,400 pages the
// stylesheet hid neither copy, even after it had loaded, and 523523 finishers and 4141
// volunteers were stored for 523 and 41. The date cell also holds the first
// finishers' names (hidden by CSS too), so it is never read as a whole.

// Runs in the page (passed to $$eval), so it must not use anything from outside.
// Rows with fewer than three cells are not runs and are skipped.
function readRowsInPage(trs) {
  const firstCopy = (td) => {
    const span = td && td.querySelector('.Results-hideTablet');
    return span ? span.textContent.trim() : null;
  };
  return trs.filter((tr) => tr.querySelectorAll('td').length >= 3).map((tr) => {
    const td = tr.querySelectorAll('td');
    const dateSpan = td[1] && td[1].querySelector('.format-date');
    const numberLink = td[0] && td[0].querySelector('a');
    return {
      number: tr.getAttribute('data-parkrun') ?? (numberLink ? numberLink.textContent.trim() : null),
      date: tr.getAttribute('data-date') ?? (dateSpan ? dateSpan.textContent.trim() : null),
      finishers: tr.getAttribute('data-finishers') ?? firstCopy(td[2]),
      volunteers: tr.getAttribute('data-volunteers') ?? firstCopy(td[3]),
    };
  });
}

// Checks the raw strings and converts the numbers. Throws on anything it does not
// recognise, so a change to parkrun's pages stops the run instead of storing
// wrong numbers. Volunteers may be blank on the earliest runs (stored as 0).
function parseRows(raw) {
  return raw.map((r, i) => {
    const where = `results row ${i + 1} (run ${r.number ?? '?'})`;
    if (!/^\d+$/.test(r.number ?? '')) throw new Error(`Unrecognised run number in ${where}: ${JSON.stringify(r.number)}`);
    if (!r.date) throw new Error(`No date in ${where}`);
    if (!/^\d+$/.test(r.finishers ?? '')) throw new Error(`Unrecognised finishers in ${where}: ${JSON.stringify(r.finishers)}`);
    if (!/^\d*$/.test(r.volunteers ?? '')) throw new Error(`Unrecognised volunteers in ${where}: ${JSON.stringify(r.volunteers)}`);
    return {
      eventNumber: Number(r.number),
      date: r.date,
      finishers: Number(r.finishers),
      volunteers: Number(r.volunteers || 0),
    };
  });
}

// Rows newest first, as on the page.
async function readResultsRows(page) {
  return parseRows(await page.$$eval('table.Results-table tbody tr', readRowsInPage));
}

module.exports = { readResultsRows, readRowsInPage, parseRows };
