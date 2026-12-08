import { test, expect } from '@grafana/plugin-e2e';

// Needs a CANsub (or the CANsub simulator) with CANmod.input traffic on CAN1, and Grafana
// started with CANSUB_URL set to its URL (see provisioning/). Skipped otherwise.
test.skip(!process.env.CANSUB_URL, 'Set CANSUB_URL to run the streaming test against a device or the simulator');

test('streams decoded signals into the provisioned dashboard', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
}) => {
  const dashboard = await readProvisionedDashboard({ fileName: 'cansub-canmod-input.json' });
  const dashboardPage = await gotoDashboardPage(dashboard);

  const chart = dashboardPage.getPanelByTitle('Analog inputs');
  await expect(chart.locator.getByRole('button', { name: 'CAN1 | 0x002 | Analog1To4 | Analog1' })).toBeVisible();
  await expect(chart.locator.getByRole('button', { name: 'CAN1 | 0x002 | Analog1To4 | Analog2' })).toBeVisible();

  // The stat panel shows the latest decoded Analog1 value once frames arrive.
  const stat = dashboardPage.getPanelByTitle('Latest analog value');
  await expect(stat.locator).toContainText(/\d+\s*mV/, { timeout: 15_000 });
  await expect(stat.locator).not.toContainText('No data');
  await expect(chart.getErrorIcon()).toHaveCount(0);
});

test('waits for a channel another client uses, then streams', async ({
  gotoDashboardPage,
  readProvisionedDashboard,
  context,
}) => {
  // Another client (e.g. webCAN) holds CAN1.
  const other = await context.newPage();
  await other.goto(`${process.env.CANSUB_URL}/api/version`);
  await other.evaluate(
    (url) =>
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/api/can/1/ws`);
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('WebSocket failed'));
        (window as unknown as { cansubWs: WebSocket }).cansubWs = ws;
      }),
    process.env.CANSUB_URL!
  );

  const dashboard = await readProvisionedDashboard({ fileName: 'cansub-canmod-input.json' });
  const dashboardPage = await gotoDashboardPage(dashboard);
  const stat = dashboardPage.getPanelByTitle('Latest analog value');
  await expect(stat.getErrorIcon()).toBeVisible({ timeout: 15_000 });

  // Once the other client lets go, the plugin's retry picks the channel up.
  await other.close();
  await expect(stat.locator).toContainText(/\d+\s*mV/, { timeout: 30_000 });
  await expect(stat.getErrorIcon()).toHaveCount(0);
});
