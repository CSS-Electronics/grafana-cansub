import { buildCatalog } from '../dbc';
import { CanFrame } from '@csselectronics/websocket-client';
import {
  ANALOG_DBC,
  FakeBridge,
  ISOTP_DBC,
  J1939_DBC,
  analogFrame,
  fakeDevice,
  type FakeDevice,
} from '../testing/fixtures';
import type { BusName, PhySettings } from '../types';
import { CLOSE_GRACE_MS, DeviceSession, RETRY_DELAYS_MS } from './session';

const URL = 'https://abcd1234-usb.local';
const PHY_500K: PhySettings = { nominalBitrate: 500_000, dataBitrate: 2_000_000, samplePoint: 87.5, listenOnly: true };

/** Let pending promises and due timers run. */
const settle = (ms = 0) => jest.advanceTimersByTimeAsync(ms);

function setup(channels = [1, 2]) {
  const device = fakeDevice(channels);
  const bridge = new FakeBridge();
  const session = new DeviceSession(URL, { api: device.api, bridge });
  return { device, bridge, session };
}

function configurePhy(session: DeviceSession, phy: Partial<Record<BusName, PhySettings>>) {
  session.configure(
    { definitions: new Map(), tpRules: new Map() },
    new Map(Object.entries(phy) as Array<[BusName, PhySettings]>)
  );
}

const restCalls = (device: FakeDevice) => device.calls.filter((c) => !c.startsWith('status'));

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-07T12:00:00Z') });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('opening a channel', () => {
  it('checks the device, syncs its clock, applies the PHY and then connects', async () => {
    const { device, bridge, session } = setup();
    device.clockOffsetMs = -2000;
    configurePhy(session, { CAN1: PHY_500K });

    session.acquire('CAN1');
    await settle();

    expect(restCalls(device)).toEqual(['version', 'info', 'can', 'ptp', 'time', 'time put', 'phy 1']);
    expect(device.timePuts).toBe(1);
    expect(bridge.initUrl).toBe(URL);
    expect(bridge.connectCalls).toEqual(['CAN1']);
    expect(session.getError(['CAN1'])).toBeNull();

    const put = device.phyPuts[0];
    expect(put.channel).toBe(1);
    expect(put.phy).toMatchObject({ listenOnly: true, txAckFrames: true, autoReset: true, errorFrames: false });
    expect(put.phy.timing).toBeDefined();
    expect(put.phy.timingData).toBeDefined();
  });

  it('leaves the PHY alone when the channel has no PHY settings', async () => {
    const { device, bridge, session } = setup();
    session.acquire('CAN1');
    await settle();
    expect(device.phyPuts).toEqual([]);
    expect(bridge.connectCalls).toEqual(['CAN1']);
  });

  it('does not set the clock when it is close, when PTP sets it, or when another client streams', async () => {
    for (const change of [
      (d: FakeDevice) => (d.clockOffsetMs = 300),
      (d: FakeDevice) => ((d.clockOffsetMs = 60_000), (d.ptpMaster = 'aa:bb:cc')),
      (d: FakeDevice) => ((d.clockOffsetMs = 60_000), (d.states[2] = 'error_active')),
    ]) {
      const { device, bridge, session } = setup();
      change(device);
      session.acquire('CAN1');
      await settle();
      expect(device.timePuts).toBe(0);
      expect(bridge.connectCalls).toEqual(['CAN1']);
    }
  });

  it('opens the device once for several channels', async () => {
    const { device, bridge, session } = setup();
    session.acquire('CAN1');
    session.acquire('CAN2');
    await settle();
    expect(device.calls.filter((c) => c === 'version')).toHaveLength(1);
    expect([...bridge.connected].sort()).toEqual(['CAN1', 'CAN2']);
  });
});

describe('errors and retries', () => {
  it('refuses a device with another API version and retries later', async () => {
    const { device, bridge, session } = setup();
    device.apiVersion = '04.00';

    session.acquire('CAN1');
    await settle();
    expect(session.getError(['CAN1'])).toMatch(/API version is 04\.00/);
    expect(bridge.connectCalls).toEqual([]);

    device.apiVersion = fakeDevice().apiVersion;
    await settle(RETRY_DELAYS_MS[0]);
    expect(bridge.connectCalls).toEqual(['CAN1']);
    expect(session.getError(['CAN1'])).toBeNull();
  });

  it('waits for a channel another client uses', async () => {
    const { device, bridge, session } = setup();
    device.states[1] = 'error_active';

    session.acquire('CAN1');
    await settle();
    expect(session.getError(['CAN1'])).toMatch(/CAN1 is in use by another app/);
    expect(bridge.connectCalls).toEqual([]);

    await settle(RETRY_DELAYS_MS[0]);
    expect(bridge.connectCalls).toEqual([]);

    device.states[1] = 'stopped';
    await settle(RETRY_DELAYS_MS[1]);
    expect(bridge.connectCalls).toEqual(['CAN1']);
    expect(session.getError(['CAN1'])).toBeNull();
  });

  it('reports a channel the device does not have, without retrying the stream', async () => {
    const { bridge, session } = setup([1, 2]);
    session.acquire('CAN4');
    await settle();
    expect(session.getError(['CAN4'])).toMatch(/CAN4 does not exist on this device/);
    expect(bridge.connectCalls).toEqual([]);
  });

  it('explains an unreachable device (certificate not accepted, unplugged)', async () => {
    const { device, session } = setup();
    device.api.apiVersionGet = () => Promise.reject(new TypeError('Failed to fetch'));
    session.acquire('CAN1');
    await settle();
    expect(session.getError(['CAN1'])).toMatch(
      /Cannot reach the CANsub at https:\/\/abcd1234-usb\.local.*accept its certificate/
    );
  });

  it('reconnects a lost stream with a backoff and checks the device again', async () => {
    const { device, bridge, session } = setup();
    session.acquire('CAN1');
    await settle();
    const versionChecks = () => device.calls.filter((c) => c === 'version').length;
    expect(versionChecks()).toBe(1);

    // The device restarted: its clock is reset and the stream is gone.
    device.clockOffsetMs = -1e9;
    bridge.dropBus('CAN1');
    expect(session.getError(['CAN1'])).toMatch(/connection lost/);

    await settle(RETRY_DELAYS_MS[0]);
    expect(bridge.connectCalls).toEqual(['CAN1', 'CAN1']);
    expect(versionChecks()).toBe(2);
    expect(device.timePuts).toBe(1);
    expect(session.getError(['CAN1'])).toBeNull();
  });
});

describe('sharing and closing', () => {
  it('keeps a channel open while a panel uses it and closes it after a grace period', async () => {
    const { bridge, session } = setup();
    session.acquire('CAN1');
    session.acquire('CAN1');
    await settle();

    session.release('CAN1');
    await settle(CLOSE_GRACE_MS * 2);
    expect(bridge.connected.has('CAN1')).toBe(true);

    session.release('CAN1');
    await settle(CLOSE_GRACE_MS - 1);
    expect(bridge.connected.has('CAN1')).toBe(true);
    await settle(1);
    expect(bridge.connected.has('CAN1')).toBe(false);
    expect(session.inUse).toBe(false);
  });

  it('does not reconnect when a panel re-queries within the grace period', async () => {
    const { bridge, session } = setup();
    session.acquire('CAN1');
    await settle();
    session.release('CAN1');
    await settle(CLOSE_GRACE_MS / 2);
    session.acquire('CAN1');
    await settle(CLOSE_GRACE_MS * 2);
    expect(bridge.connectCalls).toEqual(['CAN1']);
    expect(bridge.connected.has('CAN1')).toBe(true);
  });

  it('stops retrying once no panel needs the channel', async () => {
    const { device, bridge, session } = setup();
    device.states[1] = 'error_active';
    session.acquire('CAN1');
    await settle();
    session.release('CAN1');
    device.states[1] = 'stopped';
    await settle(RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1] * 3);
    expect(bridge.connectCalls).toEqual([]);
  });

  it('reopens an open channel when its PHY settings change', async () => {
    const { device, bridge, session } = setup();
    configurePhy(session, { CAN1: PHY_500K });
    session.acquire('CAN1');
    await settle();

    configurePhy(session, { CAN1: PHY_500K });
    await settle();
    expect(bridge.connectCalls).toHaveLength(1);

    configurePhy(session, { CAN1: { ...PHY_500K, nominalBitrate: 250_000 } });
    await settle();
    expect(bridge.connectCalls).toHaveLength(2);
    expect(device.phyPuts).toHaveLength(2);
    expect(bridge.connected.has('CAN1')).toBe(true);
  });
});

describe('decoded data', () => {
  it('decodes, stores and queries frames, and notifies batch listeners', async () => {
    const { bridge, session } = setup();
    const catalog = buildCatalog({ channels: { CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] } } });
    session.configure(catalog, new Map());
    const batches = jest.fn();
    session.onBatch(batches);
    session.acquire('CAN1');
    await settle();

    bridge.emitBatch([analogFrame('CAN1', 10, 500), analogFrame('CAN1', 11, 600)]);
    expect(batches).toHaveBeenCalledTimes(1);

    const key = 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1';
    expect(session.query([key], 9, 12, 100).get(key)).toEqual({ times: [10_000, 11_000], values: [500, 600] });
    expect([...session.signals.keys]).toEqual([key, 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog2']);
  });

  it('leaves frames without a DBC message out of the signal list, as webCAN does', async () => {
    const { bridge, session } = await streaming(ANALOG_DBC);
    bridge.emitBatch([analogFrame('CAN1', 10, 500), new CanFrame(0, 'CAN1', 0x100, 10.5, new Uint8Array(8), false, 8)]);
    expect([...session.signals.keys].sort()).toEqual([
      'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1',
      'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog2',
    ]);
  });

  it('keeps watched messages in the filtered store, including frames from before the watch', async () => {
    const { bridge, session } = await streaming(ANALOG_DBC);
    const other = (epoch: number) => new CanFrame(0, 'CAN1', 0x100, epoch, new Uint8Array(8), false, 8);
    bridge.emitBatch([analogFrame('CAN1', 10, 500), other(10.5)]);

    const key = 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1';
    const stop = session.watch([key, 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog2']);
    bridge.emitBatch([analogFrame('CAN1', 11, 600), other(11.5)]);

    expect(session.filtered.getFramesInTimeWindowForBus(9, 12, 'CAN1')?.length).toBe(2);
    expect(session.query([key], 9, 12, 100).get(key)).toEqual({ times: [10_000, 11_000], values: [500, 600] });

    stop();
    expect(session.filtered.getFramesInTimeWindowForBus(9, 12, 'CAN1')?.length ?? 0).toBe(0);
    // Unwatched keys read every frame.
    expect(session.query([key], 9, 12, 100).get(key)?.values).toEqual([500, 600]);
  });

  it('forgets the listed signals of a channel when its DBC files change', async () => {
    const { bridge, session } = await streaming(ANALOG_DBC);
    bridge.emitBatch([analogFrame('CAN1', 10, 500)]);
    const { version } = session.signals;
    session.configure(
      buildCatalog({ channels: { CAN1: { dbcs: [{ name: 'x.dbc', content: ISOTP_DBC }] } } }),
      new Map()
    );
    expect(session.signals.keys.size).toBe(0);
    expect(session.signals.version).toBeGreaterThan(version);
  });

  async function streaming(dbc: string) {
    const { bridge, session } = setup();
    session.configure(buildCatalog({ channels: { CAN1: { dbcs: [{ name: 'test.dbc', content: dbc }] } } }), new Map());
    session.acquire('CAN1');
    await settle();
    return { bridge, session };
  }
  const frame = (id: number, epoch: number, bytes: number[], ide = true) =>
    new CanFrame(0, 'CAN1', id, epoch, new Uint8Array(bytes), ide, bytes.length);

  it('reassembles ISO-TP messages tagged in the DBC and decodes the result', async () => {
    const { bridge, session } = await streaming(ISOTP_DBC);
    const payload = Array.from({ length: 20 }, (_, i) => i);
    payload[10] = 0x34;
    payload[11] = 0x12;
    bridge.emitBatch([
      frame(0x7e8, 10, [0x10, 20, ...payload.slice(0, 6)], false),
      frame(0x7e8, 10.01, [0x21, ...payload.slice(6, 13)], false),
      frame(0x7e8, 10.02, [0x22, ...payload.slice(13, 20)], false),
    ]);

    // The reassembled message has its own key (TP1); its carrier frames list no signals.
    const key = 'CAN1_2024_IDE0_DIR0_RTR0_TP1_Value';
    expect(session.query([key], 9, 11, 100).get(key)).toEqual({ times: [10_020], values: [0x1234] });
    expect([...session.signals.keys]).toEqual([key]);
  });

  it('reassembles J1939 TP (BAM) for J1939 DBC files', async () => {
    const { bridge, session } = await streaming(J1939_DBC);
    const payload = Array.from({ length: 14 }, () => 0);
    payload[10] = 42;
    bridge.emitBatch([
      frame(0x1cecff00, 10, [0x20, 14, 0, 2, 0xff, 0xca, 0xfe, 0x00]),
      frame(0x1cebff00, 10.05, [1, ...payload.slice(0, 7)]),
      frame(0x1cebff00, 10.1, [2, ...payload.slice(7, 14)]),
    ]);

    const [key] = session.signals.keys;
    expect(key).toMatch(/^CAN1_\d+_IDE1_DIR0_RTR0_TP1_Value$/);
    expect(Number(key.split('_')[1]) & 0x3ffff00).toBe(0xfeca00);
    expect(session.query([key], 9, 11, 100).get(key)).toEqual({ times: [10_100], values: [42] });
  });

  it('decodes J1939 messages on the PGN, with a key per source address', async () => {
    const { bridge, session } = await streaming(J1939_DBC);
    // EngineSpeed at 0.125 rpm/bit, bytes 3-4; sent by source addresses 0x00 and 0x01.
    bridge.emitBatch([
      frame(0x0cf00400, 10, [0, 0, 0, 0x40, 0x1f, 0, 0, 0]),
      frame(0x0cf00401, 11, [0, 0, 0, 0x80, 0x3e, 0, 0, 0]),
      frame(0x0cf00400, 12, [0, 0, 0, 0x40, 0x1f, 0, 0, 0]),
    ]);

    const sa0 = 'CAN1_217056256_IDE1_DIR0_RTR0_TP0_EngineSpeed';
    const sa1 = 'CAN1_217056257_IDE1_DIR0_RTR0_TP0_EngineSpeed';
    expect([...session.signals.keys]).toEqual([sa0, sa1]);
    const results = session.query([sa0, sa1], 9, 13, 100);
    expect(results.get(sa0)).toEqual({ times: [10_000, 12_000], values: [1000, 1000] });
    expect(results.get(sa1)).toEqual({ times: [11_000], values: [2000] });
  });

  it('terminates the worker when disposed', () => {
    const { bridge, session } = setup();
    session.dispose();
    expect(bridge.terminated).toBe(true);
  });
});
