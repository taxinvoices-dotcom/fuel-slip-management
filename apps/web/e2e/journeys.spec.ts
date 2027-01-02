import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import ExcelJS from 'exceljs';
import exifr from 'exifr';
import { addMoney, formatMoney, parseMoney, subtractMoney } from '@fsms/shared';
import { formatRand } from '../src/lib/formatRand.ts';
import {
  ORIGIN,
  createSlipViaApi,
  createUser,
  driverApi,
  expireSessions,
  mailSubjects,
  photoRecord,
  queuePhotoCount,
  sendSlip,
  signIn,
  staffApi,
  FIXTURE_PATH,
} from './helpers.ts';

test.describe('driver journeys', () => {
  test('happy path stores one slip, one audit row, one email, and a photo without GPS', async ({
    page,
    request,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'desktop', 'The happy path runs on the two phones.');
    const driver = await createUser(request, 'driver', 'happy');
    const finance = await createUser(request, 'finance', 'happy-fin');
    await signIn(page, driver);
    await sendSlip(page, '850.50', 'Diesel');
    const session = await driverApi(request, driver);
    const mine = await request.get('/api/slips/mine', {
      headers: { Cookie: session.cookie, Origin: ORIGIN },
    });
    expect(mine.ok()).toBeTruthy();
    const list = (await mine.json()) as { slips: { id: string; amount: string }[] };
    expect(list.slips).toHaveLength(1);
    expect(list.slips[0]?.amount).toBe('850.50');
    const slipId = list.slips[0]?.id ?? '';
    const admin = await createUser(request, 'admin', 'happy-admin');
    const adminSession = await staffApi(request, admin);
    const audit = await request.get('/api/admin/audit?action=slip_created', {
      headers: { Cookie: adminSession.cookie, Origin: ORIGIN },
    });
    expect(audit.ok()).toBeTruthy();
    const events = (await audit.json()) as { events: { entityId: string | null }[] };
    expect(events.events.some((event) => event.entityId === slipId)).toBeTruthy();
    await expect
      .poll(async () => (await mailSubjects()).some((subject) => subject.includes(driver.name)))
      .toBeTruthy();
    const photo = await photoRecord(slipId);
    expect(photo.photoBytes).toBeLessThan(1_500_000);
    const staff = await staffApi(request, finance);
    const link = await request.get(`/api/finance/slips/${slipId}/photo-url`, {
      headers: { Cookie: staff.cookie, Origin: ORIGIN },
    });
    const url = ((await link.json()) as { url: string }).url;
    const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
    const gps = await exifr.gps(bytes);
    expect(gps).toBeUndefined();
  });

  test('slow network finishes the happy path under the time limits', async ({
    page,
    request,
  }, testInfo) => {
    test.skip(testInfo.project.name === 'iphone', 'Slow 4G uses Chromium network emulation.');
    const driver = await createUser(request, 'driver', 'slow');
    await signIn(page, driver);
    const client = await page.context().newCDPSession(page);
    await client.send('Network.emulateNetworkConditions', {
      offline: false,
      downloadThroughput: (400 * 1024) / 8,
      uploadThroughput: (400 * 1024) / 8,
      latency: 400,
    });
    const started = Date.now();
    await page.goto('/submit');
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await expect(page.getByRole('button', { name: 'Next' })).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByLabel('Amount').fill('850.50');
    await page.getByRole('radio', { name: 'Diesel' }).click();
    const uploadStarted = Date.now();
    const upload = page.waitForResponse(
      (response) => response.url().includes('/api/slips') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Send slip' }).click();
    await upload;
    expect(Date.now() - uploadStarted).toBeLessThan(10_000);
    await expect(page.getByText('Sent. The slip was saved.')).toBeVisible();
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  test('offline submit stays on the phone and sends once when the signal returns', async ({
    page,
    request,
    context,
  }) => {
    const driver = await createUser(request, 'driver', 'offline');
    await signIn(page, driver);
    await page.goto('/submit');
    await expect
      .poll(async () => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true);
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByLabel('Amount').fill('850.50');
    await page.getByRole('radio', { name: 'Diesel' }).click();
    await context.setOffline(true);
    await page.getByRole('button', { name: 'Send slip' }).click();
    await expect(
      page.getByText('Saved on your phone. It will send when you have signal.'),
    ).toBeVisible();
    await page.reload();
    await expect.poll(async () => queuePhotoCount(page)).toBe(1);
    await context.setOffline(false);
    await page.reload();
    await expect.poll(async () => slipCount(request, driver)).toBe(1);
    await expect.poll(async () => queuePhotoCount(page)).toBe(0);
  });

  test('duplicate warning creates nothing on cancel and one more slip on confirm', async ({
    page,
    request,
  }) => {
    const driver = await createUser(request, 'driver', 'dup');
    await signIn(page, driver);
    await sendSlip(page, '850.50', 'Diesel');
    await page.getByRole('button', { name: 'Dismiss' }).click();
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByLabel('Amount').fill('850.50');
    await page.getByRole('radio', { name: 'Diesel' }).click();
    await page.getByRole('button', { name: 'Send slip' }).click();
    await expect(page.getByText('This looks like a slip you already sent')).toBeVisible();
    await page.getByRole('button', { name: 'No, cancel' }).click();
    expect(await slipCount(request, driver)).toBe(1);
    await page.getByRole('button', { name: 'Send slip' }).click();
    await expect(page.getByText('This looks like a slip you already sent')).toBeVisible();
    await page.getByRole('button', { name: 'Yes, send it' }).click();
    await expect(page.getByText('Sent. The slip was saved.')).toBeVisible();
    expect(await slipCount(request, driver)).toBe(2);
  });

  test('three quick Send taps create exactly one slip', async ({ page, request }) => {
    const driver = await createUser(request, 'driver', 'tap');
    await signIn(page, driver);
    await page.goto('/submit');
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByLabel('Amount').fill('850.50');
    await page.getByRole('radio', { name: 'Diesel' }).click();
    const send = page.getByRole('button', { name: 'Send slip' });
    await send.click({ clickCount: 3 });
    await expect(page.getByText('Sent. The slip was saved.')).toBeVisible();
    expect(await slipCount(request, driver)).toBe(1);
  });

  test('validation shows a plain sentence beside each bad field', async ({ page, request }) => {
    const driver = await createUser(request, 'driver', 'valid');
    await signIn(page, driver);
    await page.goto('/submit');
    await expect(page.getByText('Take a photo of the slip before you continue.')).toBeVisible();
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('button', { name: 'Send slip' }).click();
    await expect(page.getByText('Enter the amount in rand, for example 850.50')).toBeVisible();
    await page.getByLabel('Amount').fill('');
    await page.getByLabel('Amount').pressSequentially('0');
    await expect(page.getByText('Enter an amount greater than zero.')).toBeVisible();
    await page.getByLabel('Amount').fill('');
    await page.getByLabel('Amount').pressSequentially('12.345');
    await expect(page.getByText('Use at most two decimal places.')).toBeVisible();
  });

  test('an ended session returns the driver to the half-filled slip', async ({ page, request }) => {
    const driver = await createUser(request, 'driver', 'session');
    await signIn(page, driver);
    await page.goto('/submit');
    await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByLabel('Amount').fill('850.50');
    await page.getByRole('radio', { name: 'Diesel' }).click();
    await expect
      .poll(async () => page.evaluate(() => sessionStorage.getItem('fsms.submitDraft') ?? ''))
      .toContain('850.50');
    await expireSessions(driver.id);
    await page.getByRole('button', { name: 'Send slip' }).click();
    await expect(page.getByText('Your session ended. Sign in again.')).toBeVisible();
    await page.getByLabel('Email').fill(driver.email);
    await page.getByLabel('Password').fill(driver.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByLabel('Amount')).toHaveValue('850.50');
    await expect(page.getByRole('radio', { name: 'Diesel' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });
});

test.describe('staff journeys', () => {
  test('finance reviews a new slip and the driver sees the query note', async ({
    page,
    request,
  }) => {
    const driver = await createUser(request, 'driver', 'review');
    const finance = await createUser(request, 'finance', 'review');
    await createSlipViaApi(request, driver, '640.00');
    await signIn(page, finance);
    await expect(page.getByRole('link', { name: /awaiting review/ })).toBeVisible({
      timeout: 20_000,
    });
    await page.goto('/finance/slips');
    await page.getByLabel('Driver').selectOption({ label: driver.name });
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByRole('link', { name: /202/ }).first().click();
    const detail = page.getByRole('article');
    const photo = detail.getByRole('img', { name: 'Slip photo' });
    const amount = detail.getByText('R 640.00', { exact: true });
    await expect(photo).toBeVisible();
    await expect(amount).toBeVisible();
    const photoBox = await photo.boundingBox();
    const amountBox = await amount.boundingBox();
    expect(photoBox && amountBox && photoBox.x + photoBox.width <= amountBox.x + 8).toBeTruthy();
    await detail.getByRole('button', { name: 'Verify' }).click();
    await expect(detail.getByText('✓Verified')).toBeVisible();
    await page.getByRole('button', { name: 'Query' }).click();
    await page.getByLabel('Note for the driver').fill('Please check the litres.');
    await page.getByRole('button', { name: 'Send query' }).click();
    await expect(page.getByRole('alert').getByText('Please check the litres.')).toBeVisible();
    await signIn(page, driver);
    await page.goto('/my-slips');
    await page.getByRole('link', { name: /R 640.00/ }).click();
    await expect(page.getByText('Please check the litres.', { exact: true })).toBeVisible();
  });

  test('the second correction sees the conflict view with the new values', async ({
    browser,
    request,
  }) => {
    const driver = await createUser(request, 'driver', 'conflict');
    const finance = await createUser(request, 'finance', 'conflict');
    const slip = await createSlipViaApi(request, driver, '500.00');
    const first = await browser.newContext();
    const second = await browser.newContext();
    const pageA = await first.newPage();
    const pageB = await second.newPage();
    await signIn(pageA, finance);
    await signIn(pageB, finance);
    await pageA.goto(`/finance/slips/${slip.id}`);
    await pageB.goto(`/finance/slips/${slip.id}`);
    await correctAmount(pageA, '510.00', 'First correction');
    await expect(pageA.getByRole('article').getByText('R 510.00', { exact: true })).toBeVisible();
    await correctAmount(pageB, '520.00', 'Second correction');
    await expect(pageB.getByText('This slip was changed by someone else')).toBeVisible();
    await expect(pageB.getByText('Amount R 510.00, Diesel, version 2.')).toBeVisible();
    await first.close();
    await second.close();
  });

  test('dashboard cards and remaining credit match the known amounts', async ({
    page,
    request,
  }) => {
    const driver = await createUser(request, 'driver', 'totals');
    const finance = await createUser(request, 'finance', 'totals');
    await createSlipViaApi(request, driver, '100.00');
    await createSlipViaApi(request, driver, '25.50');
    await signIn(page, finance);
    await page.getByLabel('Driver').selectOption({ label: driver.name });
    await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
    await expect(page.locator('.finance-page__cards').getByText('R 125.50').first()).toBeVisible();
    const staff = await staffApi(request, finance);
    const credit = await request.get('/api/finance/credit/summary', {
      headers: { Cookie: staff.cookie, Origin: ORIGIN },
    });
    const summary = (await credit.json()) as {
      baselineAmount: string;
      topUpsSinceBaseline: string;
      slipsSinceBaseline: string;
      remaining: string;
    };
    // WHY: formatMoney writes "-R 1.00". The API stores "-1.00" and the card writes "R -1.00".
    const hand = formatMoney(
      subtractMoney(
        addMoney(parseMoney(summary.baselineAmount), parseMoney(summary.topUpsSinceBaseline)),
        parseMoney(summary.slipsSinceBaseline),
      ),
    ).replace('R ', '');
    await expect(page.getByRole('heading', { name: 'Remaining credit' })).toBeVisible();
    await expect(page.getByText(formatRand(hand)).first()).toBeVisible();
    expect(summary.remaining).toBe(hand);
  });

  test('exports match the screen and keep a formula note as text', async ({ page, request }) => {
    const driver = await createUser(request, 'driver', 'export');
    const finance = await createUser(request, 'finance', 'export');
    await createSlipViaApi(request, driver, '77.00', '=1+1');
    await signIn(page, finance);
    await page.goto('/finance/slips');
    await page.getByLabel('Driver').selectOption({ label: driver.name });
    await page.getByRole('button', { name: 'Search' }).click();
    await expect(page.getByText('Total for these results: R 77.00')).toBeVisible();
    const csvDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'CSV' }).click();
    const csv = await (await csvDownload).path();
    const csvText = csv ? await readDownload(csv) : '';
    expect(csvText).toContain('77.00');
    expect(csvText).toContain("'=1+1");
    const xlsxDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Excel' }).click();
    const xlsx = await (await xlsxDownload).path();
    const workbook = new ExcelJS.Workbook();
    if (!xlsx) {
      throw new Error('The Excel download had no file.');
    }
    await workbook.xlsx.readFile(xlsx);
    const sheet = workbook.worksheets[0];
    const amounts: string[] = [];
    sheet?.eachRow((row) => {
      amounts.push(String(row.getCell(6).value ?? ''));
    });
    expect(amounts).toContain('77.00');
  });

  test('admin creates a user, forces a password change, and ends a disabled session', async ({
    page,
    request,
    browser,
  }) => {
    const admin = await createUser(request, 'admin', 'people');
    await signIn(page, admin);
    await page.getByRole('button', { name: 'Add user' }).click();
    const stamp = crypto.randomUUID().slice(0, 8);
    const email = `new.driver.${stamp}@e2e.example`;
    await page.getByLabel('Name').fill(`New driver ${stamp}`);
    await page.getByLabel('Email').fill(email);
    await page.getByRole('button', { name: 'Create user' }).click();
    await expect(page.getByText('This is shown only once')).toBeVisible();
    const oneTime = (await page.locator('.admin-users-page__password').textContent())?.trim() ?? '';
    expect(oneTime.length).toBeGreaterThan(8);
    await page.getByRole('button', { name: 'Close' }).click();
    const driverPage = await browser.newPage();
    await driverPage.goto('/login');
    await driverPage.getByLabel('Email').fill(email);
    await driverPage.getByLabel('Password').fill(oneTime);
    await driverPage.getByRole('button', { name: 'Sign in' }).click();
    await expect(driverPage.getByRole('heading', { name: 'Change password' })).toBeVisible();
    await driverPage.getByLabel('Current password').fill(oneTime);
    await driverPage.getByLabel('New password', { exact: true }).fill('E2e-pass-word-9');
    await driverPage.getByLabel('Confirm new password').fill('E2e-pass-word-9');
    await driverPage.getByRole('button', { name: 'Save password' }).click();
    await expect(driverPage.getByRole('heading', { name: 'Send a slip' })).toBeVisible();
    await page.getByLabel('Search').fill(`New driver ${stamp}`);
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByRole('button', { name: 'Disable' }).click();
    await page.getByRole('button', { name: 'Confirm disable' }).click();
    await expect(page.getByText('Disabled')).toBeVisible();
    // WHY: the next in-app request is what fails after the admin disables the driver.
    // That failure is what shows the session-ended message.
    await driverPage.getByRole('link', { name: 'My slips' }).click();
    await expect(driverPage.getByText('Your session ended. Sign in again.')).toBeVisible();
    await driverPage.close();
  });

  test('the wrong role is sent away from finance and admin pages', async ({ page, request }) => {
    const driver = await createUser(request, 'driver', 'authz');
    const finance = await createUser(request, 'finance', 'authz');
    await signIn(page, driver);
    await page.goto('/finance');
    await expect(page.getByRole('heading', { name: 'Send a slip' })).toBeVisible();
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Send a slip' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await signIn(page, finance);
    await page.goto('/admin/users');
    await expect(page.getByRole('heading', { name: 'Finance' })).toBeVisible();
  });
});

test.describe('visual checks', () => {
  test('submit, dashboard, and slip detail match the baseline and pass axe', async ({
    page,
    request,
  }, testInfo) => {
    // WHY: three screenshots and three axe runs passed five minutes on WebKit. The last
    // axe run was still finishing when that limit stopped the test. The suite limit stays
    // at three minutes for the other journeys.
    test.setTimeout(480_000);
    const driver = await createUser(request, 'driver', 'visual');
    const finance = await createUser(request, 'finance', 'visual');
    const slip = await createSlipViaApi(request, driver, '850.50');
    await signIn(page, driver);
    await page.goto('/submit');
    await expect(page.getByRole('heading', { name: 'Send a slip' })).toBeVisible();
    await expect(page).toHaveScreenshot(`submit-${testInfo.project.name}.png`);
    await assertAxe(page);
    await signIn(page, finance);
    await expect(page.getByRole('heading', { name: 'Finance' })).toBeVisible();
    // WHY: the dashboard totals include every slip already in the database. Filtering to
    // this test's driver keeps the cards and the chart the same on the next run.
    await page.getByLabel('Driver').selectOption({ label: driver.name });
    await expect(page.locator('.finance-page__cards').getByText('R 850.50').first()).toBeVisible();
    // WHY: a failed review count draws an error box where the badge belongs. Waiting for
    // the badge stops that error from becoming the baseline.
    await expect(page.getByRole('link', { name: /awaiting review/ })).toBeVisible();
    // WHY: a failed credit read draws an error box where the remaining figure belongs.
    // The screenshot waits for that figure so the error does not become the comparison.
    const creditPanel = page.locator('.finance-page__panel').filter({
      has: page.getByRole('heading', { name: 'Remaining credit' }),
    });
    await expect(creditPanel.locator('.finance-page__figure')).toBeVisible();
    await expect(page.locator('.daily-chart')).toBeVisible();
    await expect(page.locator('.finance-page__slips')).toBeVisible();
    // WHY: the review badge counts every slip, the driver name is unique to this run, and
    // the chart labels follow the calendar. Masking those keeps the baseline about layout.
    await expect(page).toHaveScreenshot(`dashboard-${testInfo.project.name}.png`, {
      mask: [
        page.getByRole('link', { name: /awaiting review/ }),
        page.getByLabel('Driver'),
        page.locator('.daily-chart'),
        page.locator('.finance-page__range'),
        page.locator('.finance-page__slips'),
        // WHY: remaining credit falls by each slip this suite creates. The figure is
        // checked in the totals journey. The screenshot keeps the page and masks that card.
        creditPanel,
      ],
    });
    await assertAxe(page);
    // WHY: the slip request can stay in flight past the 30 second assertion. The photo
    // element is not on the page until that response returns, so the wait follows the
    // response and then the decoded image.
    const detailResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/finance/slips/${slip.id}`),
    );
    const photoUrlResponse = page.waitForResponse((response) =>
      response.url().includes(`/api/finance/slips/${slip.id}/photo-url`),
    );
    await page.goto(`/finance/slips/${slip.id}`);
    expect((await detailResponse).ok()).toBeTruthy();
    await expect(page.getByRole('article').getByText('R 850.50')).toBeVisible();
    expect((await photoUrlResponse).ok()).toBeTruthy();
    const photo = page.getByRole('img', { name: 'Slip photo' });
    await expect(photo).toBeVisible();
    // WHY: the image element is on screen before the bytes arrive. A screenshot taken then
    // catches a blank frame, and the next run draws the photo.
    await expect
      .poll(async () =>
        photo.evaluate((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
      )
      .toBe(true);
    await expect(page).toHaveScreenshot(`slip-${testInfo.project.name}.png`, {
      mask: [
        page.getByText(driver.name),
        page.getByText(/^Business date /),
        page.getByText(/^Slip time /),
        page.getByText(/^Uploaded /),
      ],
    });
    await assertAxe(page);
  });
});

async function slipCount(
  request: Parameters<typeof driverApi>[0],
  driver: Awaited<ReturnType<typeof createUser>>,
): Promise<number> {
  const session = await driverApi(request, driver);
  const mine = await request.get('/api/slips/mine', {
    headers: { Cookie: session.cookie, Origin: ORIGIN },
  });
  const list = (await mine.json()) as { slips: unknown[] };
  return list.slips.length;
}

async function correctAmount(page: Page, amount: string, reason: string): Promise<void> {
  await page.getByRole('button', { name: 'Correct' }).click();
  await page.getByLabel('Amount', { exact: true }).fill(amount);
  await page.getByLabel('Reason').fill(reason);
  await page.getByRole('button', { name: 'Save correction' }).click();
}

async function readDownload(path: string): Promise<string> {
  const { readFileSync } = await import('node:fs');
  return readFileSync(path, 'utf8');
}

async function assertAxe(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(serious).toEqual([]);
}
