import type { Page } from '@playwright/test';

export const MOCK_DEVICE = 'https://abcd1234-usb.local';

/** The device REST API version the plugin's SDK supports (API_VERSION in @csselectronics/rest-client). */
const API_VERSION = '05.00';

/** PHY of a channel set to 500 kbit/s, 2 Mbit/s data phase, 85 % sample point. */
const PHY_500K = {
  listen_only: false,
  auto_reset: true,
  error_frames: false,
  tx_ack_frames: true,
  timing: { brp: 2, seg1: 67, seg2: 12, sjw: 4 },
  timing_data: { brp: 2, seg1: 16, seg2: 3, sjw: 3 },
};

/**
 * Answer the CANsub REST requests the browser sends to MOCK_DEVICE, as a 2-channel CANsub
 * would. `busy` channels report that another client streams them.
 */
export async function mockDevice(page: Page, options: { busy?: number[] } = {}): Promise<void> {
  await page.route(`${MOCK_DEVICE}/api/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const headers = { 'Access-Control-Allow-Origin': '*' };
    const json = (body: unknown) =>
      route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) });

    if (path === '/api/version') {
      return route.fulfill({ status: 200, headers, contentType: 'text/plain', body: API_VERSION });
    }
    if (path === '/api/info') {
      return json({ id: 'abcd1234', hw_ver: '00.01', fw_ver: '02.05.01', mac: '00:00:00:00:00:00', usb: true });
    }
    if (path === '/api/can') {
      return json([1, 2]);
    }
    const channel = path.match(/^\/api\/can\/(\d)(\/phy)?$/);
    if (channel) {
      if (channel[2]) {
        return json(PHY_500K);
      }
      const busy = options.busy?.includes(Number(channel[1]));
      return json({
        state: busy ? 'error_active' : 'stopped',
        frame_count: 0,
        frame_rate: 0,
        bus_load: 0,
        rx_error_count: 0,
        tx_error_count: 0,
        bus_error_count: 0,
      });
    }
    return route.fulfill({ status: 404, headers });
  });
}
