// End-to-end coverage for the job picker's status filter.
//
// The picker lists every check on the PR; this spec pins the behavior that
// lets a user queue exactly the failed jobs with two clicks:
//   1. a status dropdown in the picker header, labeled with per-status counts;
//   2. filtering composes with the search box (failed + text query);
//   3. overridden checks bucket as failed (Prow reports them green, but the
//      job itself failed);
//   4. Select All acts on the visible (filtered) rows only.
const { test, expect, chromium } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const os = require('os');

const EXTENSION_PATH = path.resolve(__dirname, '..');
const PR_URL = 'https://github.com/openshift/oadp-operator/pull/2493';

const FIXTURE_HTML = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'pr-with-mixed-checks.html'),
  'utf8'
);

const PASSED = 'ci/prow/5.0-e2e-test-aws';
const FAILED = 'ci/prow/5.1-e2e-test-aws';
const OVERRIDDEN = 'ci/prow/5.0-virt-kdm-e2e-test-aws';
const PENDING = 'ci/prow/5.2-images';

async function launchWithExtension() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghbcp-status-filter-'));
  const headed = !!process.env.DISPLAY;
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: !headed,
    ...(headed ? {} : { channel: 'chromium' }),
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
    ],
  });
  // The extension's MV3 service worker fetches remote state during inject()
  // (plugin config, presubmit YAML, PR refs, live-logic manifest). Fail
  // closed: every remote request 404s, so the presubmit lookup returns null
  // and the picker falls back to scraping the fixture's check rows — the
  // suite is offline and deterministic instead of depending on live GitHub.
  // Page-level fixture routes are registered per-test and take precedence.
  await context.route('https://**/*', route =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'stubbed by test' }));
  return { context, userDataDir };
}

test('status filter selects exactly the failed jobs', async () => {
  test.setTimeout(180000);
  const { context, userDataDir } = await launchWithExtension();
  try {
    const page = await context.newPage();
    await page.route(PR_URL, route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: FIXTURE_HTML,
    }));
    await page.goto(PR_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // The 404 catch-all forces the picker onto its scrape fallback, so the
    // job list is the fixture's four rows.
    await expect(page.locator('.ghbcp-command-bar')).toBeVisible({ timeout: 60000 });

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await expect(page.locator('.ghbcp-command-bar')).toBeVisible({ timeout: 60000 });

    await page.locator('.ghbcp-command-bar button', { hasText: 'Test...' }).click();
    const picker = page.locator('.ghbcp-job-picker');
    await expect(picker).toBeVisible({ timeout: 10000 });

    const itemByName = name => picker.locator('.ghbcp-job-picker-item', { hasText: name });
    const statusSelect = picker.locator('.ghbcp-job-picker-status');
    await expect(statusSelect).toBeVisible();

    // Counts in the option labels reflect the four fixture rows.
    const optionText = await statusSelect.locator('option').allTextContents();
    expect(optionText).toEqual(['All (4)', 'Failed (2)', 'Pending (1)', 'Passed (1)']);

    // Failed filter keeps the genuinely failed job and the overridden one;
    // the passed and pending rows are gone from the DOM entirely.
    await statusSelect.selectOption('failed');
    await expect(itemByName(FAILED)).toHaveCount(1);
    await expect(itemByName(OVERRIDDEN)).toHaveCount(1);
    await expect(itemByName(PASSED)).toHaveCount(0);
    await expect(itemByName(PENDING)).toHaveCount(0);

    // Select All under the filter checks exactly the two visible rows.
    await picker.locator('.ghbcp-job-picker-select-all input[type="checkbox"]').check();
    await expect(itemByName(FAILED).locator('input[type="checkbox"]')).toBeChecked();
    await expect(itemByName(OVERRIDDEN).locator('input[type="checkbox"]')).toBeChecked();
    await expect(picker.locator('.ghbcp-job-picker-count')).toHaveText('2 selected');

    // Pending filter shows the pending job only; the failed selection is
    // preserved across filter changes.
    await statusSelect.selectOption('pending');
    await expect(itemByName(PENDING)).toHaveCount(1);
    await expect(itemByName(FAILED)).toHaveCount(0);
    await expect(itemByName(OVERRIDDEN)).toHaveCount(0);
    await expect(picker.locator('.ghbcp-job-picker-count')).toHaveText('2 selected');

    // Search composes with the status filter.
    await statusSelect.selectOption('failed');
    await picker.locator('.ghbcp-job-picker-search').fill('virt-kdm');
    await expect(itemByName(OVERRIDDEN)).toHaveCount(1);
    await expect(itemByName(FAILED)).toHaveCount(0);

    // Passed filter shows the genuinely passed job but not the overridden one.
    await picker.locator('.ghbcp-job-picker-search').fill('');
    await statusSelect.selectOption('passed');
    await expect(itemByName(PASSED)).toHaveCount(1);
    await expect(itemByName(OVERRIDDEN)).toHaveCount(0);

    // Back to All: every fixture row is listed again.
    await statusSelect.selectOption('all');
    await expect(picker.locator('.ghbcp-job-picker-item')).toHaveCount(4);

    // ── Live refresh while the picker is open ─────────────────────────────
    // GitHub re-renders check rows in place (Prow polling). Flip the genuinely
    // passed row to failed via the same DOM signals getCheckStatus reads
    // (octicon class + description text) and assert the counts in the option
    // labels and the filtered rows update without closing the picker.
    const flipRowToFailed = () => page.evaluate(() => {
      const row = [...document.querySelectorAll('section[aria-label="Checks"] li')]
        .find(li => {
          const name = li.querySelector('h4 a span');
          return name && name.textContent.trim() === 'ci/prow/5.0-e2e-test-aws';
        });
      row.setAttribute('aria-label', 'ci/prow/5.0-e2e-test-aws');
      const svg = row.querySelector('svg');
      svg.classList.remove('octicon-check', 'color-fg-success');
      svg.classList.add('octicon-x-circle-fill', 'color-fg-danger');
      row.querySelector('span[class*="titleDescription"]').textContent = ' — Job failed.';
    });
    await statusSelect.selectOption('failed');
    await expect(picker.locator('.ghbcp-job-picker-item')).toHaveCount(2);
    await flipRowToFailed();
    await expect(statusSelect.locator('option', { hasText: 'Failed' })).toHaveText('Failed (3)');
    await expect(statusSelect.locator('option', { hasText: 'Passed' })).toHaveText('Passed (0)');
    await expect(picker.locator('.ghbcp-job-picker-item')).toHaveCount(3);
    await expect(itemByName(PASSED)).toHaveCount(1);

    // ...and the Passed bucket loses it the same way.
    await statusSelect.selectOption('passed');
    await expect(picker.locator('.ghbcp-job-picker-empty')).toHaveText('No passed jobs');
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
