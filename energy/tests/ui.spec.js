const { test, expect } = require('../../common/tests/test');

test.describe('FrogID UI Controls', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem('hasSeenFrogTour', 'true'));
    await page.goto('/frogid/');
    // Wait for the loading overlay to disappear
    await expect(page.locator('#loading-overlay')).toHaveClass(/hidden/, { timeout: 15000 });
    const settingsBtn = page.locator('#btn-settings');
    if (await settingsBtn.count() > 0) {
      const isChecked = await page.locator('#mobile-toggle').evaluate(el => el.checked);
      if (!isChecked) await settingsBtn.click({ force: true });
    }
    
  });

  test('playback controls update scrubber and date', async ({ page }) => {
    // Initial state
    await expect(page.locator('#scrubber')).toHaveValue('0');
    
    // Click play
    await page.locator('#btn-play').click();
    
    // Wait for scrubber to advance
    await expect(page.locator('#scrubber')).not.toHaveValue('0', { timeout: 5000 });
    
    // Click rewind
    await page.locator('#btn-rewind').click();
    
    // Should be back to 0
    await expect(page.locator('#scrubber')).toHaveValue('0');
  });

  test('species filter dropdown shows correctly', async ({ page }) => {
    // Type in filter
    const input = page.locator('#filter-input');
    await input.click();
    await input.fill('Tree Frog');
    
    // Dropdown should appear and contain matches
    const dropdown = page.locator('#filter-dropdown');
    await expect(dropdown).not.toHaveClass(/hidden/);
    
    // Since we fixed the bug, "Green Tree Frog" should be visible in the results.
    const greenTreeFrog = page.getByText('Green Tree Frog', { exact: true });
    await expect(greenTreeFrog).toBeVisible();
    
    // Click a result to add a filter pill
    await greenTreeFrog.click();
    
    // Pill should be added
    const pills = page.locator('#filter-pills .filter-pill');
    await expect(pills).toHaveCount(1);
    await expect(pills.first()).toContainText('Green Tree Frog');

    // Applying a filter should significantly decrease the total record count shown in the stats bar
    // Wait for the stats to update
    await expect(page.locator('#stat-records')).not.toHaveText('0');
    const recordsText = await page.locator('#stat-records').innerText();
    const count = parseInt(recordsText.replace(/,/g, ''), 10);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(1000000); // Because total without filter is ~1.18M
  });

});
