const { test, expect } = require('../../common/tests/test');
const { execSync } = require('child_process');
const fs = require('fs');

test('test daily update pipeline scripts execute without errors', async () => {
  // We run build_blob.py and update_html_version.py to ensure paths are correct.
  // We skip update_data.py to avoid spamming the OpenElectricity API during tests.

  expect(() => {
    execSync('cd energy && python3 scripts/build_blob.py');
  }).not.toThrow();

  // --dry-run: the daily GitHub job commits new stamps, so a test that rewrote
  // them left local changes that conflicted with every pull afterwards.
  const stamped = ['energy/index.html', 'frogid/index.html', 'bogong/index.html', 'christmas-beetle/index.html',
    'parkrun/index.html', 'parkrun-global/index.html', 'energy/js/energy_app.js', 'frogid/js/app.js',
    'bogong/js/app.js', 'christmas-beetle/js/app.js'];
  const before = stamped.map((f) => fs.readFileSync(f, 'utf-8'));
  const out = execSync('python3 common/scripts/update_html_version.py --dry-run').toString();
  for (const f of stamped) expect(out, f).toMatch(new RegExp(`^${f.replace(/\./g, '\\.')}: [1-9]\\d* stamp`, 'm'));
  expect(out).toMatch(/^Would stamp \d+ reference\(s\)/m);
  expect(stamped.map((f) => fs.readFileSync(f, 'utf-8'))).toEqual(before);
});
