import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@grafana/plugin-e2e';
import { MOCK_DEVICE, mockDevice } from './mockDevice';

const PLUGIN_TYPE = 'csselectronics-cansub-datasource';

test('shows the device and channel settings', async ({ createDataSourceConfigPage, page }) => {
  await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await expect(page.getByRole('textbox', { name: 'Device URL' })).toBeVisible();
  for (const n of [1, 2, 3, 4]) {
    await expect(page.getByText(`Channel ${n} (CAN${n})`)).toBeVisible();
  }
});

test('Save & test reports the device and channels in use', async ({ createDataSourceConfigPage, page }) => {
  await mockDevice(page, { busy: [2] });
  const configPage = await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await page.getByRole('textbox', { name: 'Device URL' }).fill('abcd1234-usb.local');
  await configPage.saveAndTest({ path: `${MOCK_DEVICE}/api/can/2` });
  await expect(configPage).toHaveAlert('success', { hasText: 'Connected to CANsub ABCD1234' });
  await expect(configPage).toHaveAlert('success', { hasText: 'In use by another app or tab: CAN2' });
});

test('Save & test explains an unreachable device', async ({ createDataSourceConfigPage, page, selectors }) => {
  await page.route(`${MOCK_DEVICE}/api/**`, (route) => route.abort('connectionrefused'));
  const configPage = await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await page.getByRole('textbox', { name: 'Device URL' }).fill(MOCK_DEVICE);
  await configPage.getByGrafanaSelector(selectors.pages.DataSource.saveAndTest).click();
  await expect(configPage).toHaveAlert('error', { hasText: 'accept its certificate' });
});

test('Read from device fills in the channels and PHY settings', async ({ createDataSourceConfigPage, page }) => {
  await mockDevice(page);
  await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await page.getByRole('textbox', { name: 'Device URL' }).fill('abcd1234-usb.local');
  await page.getByRole('button', { name: 'Read from device' }).click();

  await expect(page.getByText('Read 2 channels from CANsub ABCD1234')).toBeVisible();
  await expect(page.getByText('Channel 3 (CAN3)')).toHaveCount(0);
  await expect(page.getByText('500 kbit/s')).toHaveCount(2);
  await expect(page.getByRole('combobox', { name: 'Data' }).first()).toBeVisible();
});

test('entering the Device URL reads the channels and PHY settings', async ({ createDataSourceConfigPage, page }) => {
  await mockDevice(page);
  await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await page.getByRole('textbox', { name: 'Device URL' }).fill('abcd1234-usb.local');

  await expect(page.getByText('Read 2 channels from CANsub ABCD1234')).toBeVisible();
  await expect(page.getByText('Channel 3 (CAN3)')).toHaveCount(0);
  await expect(page.getByText('500 kbit/s')).toHaveCount(2);
});

test('bit rates set before the device read are kept', async ({ createDataSourceConfigPage, page }) => {
  await mockDevice(page);
  await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  await page.locator('#config-bitrate-CAN1').click();
  await page.getByRole('option', { name: /^1 Mbit\/s/ }).click();
  await page.getByRole('textbox', { name: 'Device URL' }).fill('abcd1234-usb.local');

  await expect(page.getByText('Read 2 channels from CANsub ABCD1234')).toBeVisible();
  await expect(page.getByText('1 Mbit/s', { exact: true })).toHaveCount(2); // CAN1 nominal and data bit rates
  await expect(page.getByText('500 kbit/s')).toHaveCount(1);
});

test('adds a DBC file to a channel', async ({ createDataSourceConfigPage, page }) => {
  await createDataSourceConfigPage({ type: PLUGIN_TYPE });
  const dbc = readFileSync(join(__dirname, 'fixtures', 'analog.dbc'));
  await page
    .getByLabel('Add DBC file to CAN1')
    .setInputFiles({ name: 'analog.dbc', mimeType: 'text/plain', buffer: dbc });
  await expect(page.getByText('analog.dbc')).toBeVisible();
  await expect(page.getByText('(2 messages, 3 signals)')).toBeVisible();

  // The same message IDs again on the same channel are refused.
  await page
    .getByLabel('Add DBC file to CAN1')
    .setInputFiles({ name: 'copy.dbc', mimeType: 'text/plain', buffer: dbc });
  await expect(page.getByText('copy.dbc defines 2 message ID(s)')).toBeVisible();
});
