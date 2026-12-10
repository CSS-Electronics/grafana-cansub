import { CanFrame, type CanBusName } from '@csselectronics/websocket-client';
import { API_VERSION, type DefaultApi } from '@csselectronics/rest-client';
import type { Bridge } from '../device/session';

/** Standard ID 2 (two 16-bit analog inputs) and extended ID 0x0CF00401 (engine speed). */
export const ANALOG_DBC = `VERSION ""

NS_ :

BS_:

BU_: ECU

BO_ 2 Analog: 8 ECU
 SG_ Analog1 : 0|16@1+ (1,0) [0|65535] "mV" Vector__XXX
 SG_ Analog2 : 16|16@1+ (1,0) [0|65535] "mV" Vector__XXX

BO_ 2364539905 EEC1: 8 ECU
 SG_ EngineSpeed : 24|16@1+ (0.125,0) [0|8031.875] "rpm" Vector__XXX
`;

/** A 20-byte ISO-TP response on 0x7E8 (tagged with TransportProtocolType), Value in bytes 10-11. */
export const ISOTP_DBC = `VERSION ""

NS_ :

BS_:

BU_: ECU

BO_ 2024 Response: 20 ECU
 SG_ Value : 80|16@1+ (1,0) [0|65535] "" Vector__XXX

BA_DEF_ BO_ "TransportProtocolType" STRING ;
BA_DEF_DEF_ "TransportProtocolType" "";
BA_ "TransportProtocolType" BO_ 2024 "ISOTP";
`;

/**
 * A J1939 DBC: PGN 0xFECA (14 bytes, sent with TP; Value in byte 10) and EEC1 (PGN 0xF004),
 * both defined with source address 0xFE.
 */
export const J1939_DBC = `VERSION ""

NS_ :

BS_:

BU_: ECU

BO_ 2566834942 Dm: 14 ECU
 SG_ Value : 80|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 2364540158 EEC1: 8 ECU
 SG_ EngineSpeed : 24|16@1+ (0.125,0) [0|8031.875] "rpm" Vector__XXX

BA_DEF_ "ProtocolType" STRING ;
BA_DEF_DEF_ "ProtocolType" "";
BA_ "ProtocolType" "J1939";
`;

/** Redefines ID 2, so it conflicts with ANALOG_DBC on the same channel. */
export const CONFLICTING_DBC = `VERSION ""

NS_ :

BS_:

BU_: ECU

BO_ 2 Other: 8 ECU
 SG_ Value : 0|8@1+ (1,0) [0|255] "" Vector__XXX
`;

/** Analog frame (ID 2) with Analog1 = `analog1` mV. */
export function analogFrame(bus: CanBusName, epoch: number, analog1: number): CanFrame {
  const data = new Uint8Array(8);
  data[0] = analog1 & 0xff;
  data[1] = analog1 >> 8;
  return new CanFrame(0, bus, 2, epoch, data, false, 8);
}

/** A WorkerBridge stand-in: connects at once unless told to fail; tests trigger batches and closes. */
export class FakeBridge implements Bridge {
  connectError: Error | null = null;
  connected = new Set<CanBusName>();
  connectCalls: CanBusName[] = [];
  initUrl: string | null = null;
  terminated = false;
  private batchListeners: Array<(frames: CanFrame[]) => void> = [];
  private closedListeners: Array<(bus: CanBusName) => void> = [];

  init(url: string): void {
    this.initUrl = url;
  }
  async connect(bus: CanBusName): Promise<void> {
    this.connectCalls.push(bus);
    if (this.connectError) {
      throw this.connectError;
    }
    this.connected.add(bus);
  }
  async disconnect(bus: CanBusName): Promise<void> {
    this.connected.delete(bus);
  }
  onBatch(fn: (frames: CanFrame[]) => void): () => void {
    this.batchListeners.push(fn);
    return () => undefined;
  }
  onBusClosed(fn: (bus: CanBusName) => void): () => void {
    this.closedListeners.push(fn);
    return () => undefined;
  }
  terminate(): void {
    this.terminated = true;
  }

  emitBatch(frames: CanFrame[]): void {
    this.batchListeners.forEach((fn) => fn(frames));
  }
  /** The device dropped the stream. */
  dropBus(bus: CanBusName): void {
    this.connected.delete(bus);
    this.closedListeners.forEach((fn) => fn(bus));
  }
}

export interface FakeDevice {
  api: DefaultApi;
  /** Channel states the device reports; anything but 'stopped' means in use. */
  states: Record<number, string>;
  /** Device clock offset from this PC, in ms. */
  clockOffsetMs: number;
  ptpMaster: string | null;
  apiVersion: string;
  calls: string[];
  phyPuts: Array<{ channel: number; phy: any }>;
  timePuts: number;
}

/** A REST client stand-in that records the calls it gets, in order. */
export function fakeDevice(channels = [1, 2]): FakeDevice {
  const device: FakeDevice = {
    states: Object.fromEntries(channels.map((n) => [n, 'stopped'])),
    clockOffsetMs: 0,
    ptpMaster: null,
    apiVersion: API_VERSION,
    calls: [],
    phyPuts: [],
    timePuts: 0,
    api: null as unknown as DefaultApi,
  };
  const call = <T>(name: string, value: () => T) => {
    device.calls.push(name);
    return Promise.resolve().then(value);
  };
  device.api = {
    apiVersionGet: () => call('version', () => device.apiVersion),
    apiInfoGet: () => call('info', () => ({ id: 'abcd1234', hwVer: '00.01', fwVer: '02.05.01' })),
    apiCanGet: () => call('can', () => channels),
    apiCanChannelGet: ({ channel }: { channel: number }) =>
      call(`status ${channel}`, () => ({ state: device.states[channel] })),
    apiCanChannelPhyPut: ({ channel, phy }: { channel: number; phy: any }) =>
      call(`phy ${channel}`, () => {
        device.phyPuts.push({ channel, phy });
      }),
    apiTimePtpGet: () =>
      call('ptp', () => ({ master: device.ptpMaster, state: device.ptpMaster ? 'tracking' : 'disabled', offsetNs: 0 })),
    apiTimeGet: () => call('time', () => ({ utc: new Date(Date.now() + device.clockOffsetMs), ratePpb: 0 })),
    apiTimePut: () =>
      call('time put', () => {
        device.timePuts++;
        device.clockOffsetMs = 0;
      }),
    apiCanChannelWsDelete: ({ channel }: { channel: number }) => call(`ws delete ${channel}`, () => undefined),
  } as unknown as DefaultApi;
  return device;
}
