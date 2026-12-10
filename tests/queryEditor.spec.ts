import { test, expect } from '@grafana/plugin-e2e';

const KEY = 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1';
const LABEL = 'CAN1 | 0x002 | Analog1To4 | Analog1';

test('accepts a pasted signal key and labels it from the DBC files', async ({
  panelEditPage,
  readProvisionedDataSource,
  page,
}) => {
  const ds = await readProvisionedDataSource({ fileName: 'datasources.yml' });
  await panelEditPage.datasource.set(ds.name);
  const row = panelEditPage.getQueryEditorRow('A');
  await row.getByRole('combobox', { name: 'Signal' }).click();
  await page.keyboard.type(KEY);
  await page.getByText(`Use key ${KEY}`).click();
  await expect(row).toContainText(LABEL);
});

test('lists the signals decoded on the bus', async ({ panelEditPage, readProvisionedDataSource, page, selectors }) => {
  test.skip(!process.env.CANSUB_URL, 'Set CANSUB_URL to list live signals from a device or the simulator');
  const ds = await readProvisionedDataSource({ fileName: 'datasources.yml' });
  await panelEditPage.datasource.set(ds.name);
  const row = panelEditPage.getQueryEditorRow('A');
  await row.getByRole('combobox', { name: 'Signal' }).click();
  await page.keyboard.type('analog1to4 analog1');
  await expect(panelEditPage.getByGrafanaSelector(selectors.components.Select.option).first()).toContainText(LABEL, {
    timeout: 15_000,
  });
});
