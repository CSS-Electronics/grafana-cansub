import {
  dateTime,
  type DataQueryRequest,
  type DataQueryResponse,
  type DataSourceInstanceSettings,
} from '@grafana/data';
import { DataSource, describeField } from './datasource';
import { SessionRegistry } from './device/registry';
import { StreamScheduler } from './stream';
import { ANALOG_DBC, FakeBridge, analogFrame, fakeDevice } from './testing/fixtures';
import type { CansubOptions, CansubQuery } from './types';

/** Dashboard variables as Grafana would resolve them; a format function receives multi values as arrays. */
const mockVariables: Record<string, string | string[]> = {
  $device: 'abcd1234-eth.local',
  $channels: ['CAN1', 'CAN2'],
  $signals: ['CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1', 'CAN2_2_IDE0_DIR0_RTR0_TP0_Analog2'],
};

let mockSearch: Record<string, string> = {};

jest.mock('@grafana/runtime', () => ({
  locationService: { getSearchObject: () => mockSearch },
  getTemplateSrv: () => ({
    replace: (text: string, _vars?: unknown, format?: (value: string | string[]) => string) =>
      text.replace(/\$\w+/g, (name) => {
        const value = mockVariables[name];
        if (value === undefined) {
          return name;
        }
        if (typeof format === 'function') {
          return format(value);
        }
        return Array.isArray(value) ? `{${value.join(',')}}` : value;
      }),
  }),
}));

const KEY = 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1';
const KEY2 = 'CAN2_2_IDE0_DIR0_RTR0_TP0_Analog2';

function setup(jsonData: Partial<CansubOptions> = {}) {
  const bridges = new Map<string, FakeBridge>();
  const registry = new SessionRegistry((url) => {
    const bridge = new FakeBridge();
    bridges.set(url, bridge);
    return { api: fakeDevice().api, bridge };
  });
  const settings = {
    id: 1,
    uid: 'cansub',
    type: 'csselectronics-cansub-datasource',
    name: 'CANsub',
    jsonData: {
      deviceUrl: 'abcd1234-usb.local',
      channels: {
        CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] },
        CAN2: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] },
      },
      ...jsonData,
    },
  } as unknown as DataSourceInstanceSettings<CansubOptions>;
  const scheduler = new StreamScheduler(
    () => Date.now(),
    () => 1,
    () => undefined
  );
  return { ds: new DataSource(settings, registry, scheduler), bridges, scheduler };
}

function request(targets: CansubQuery[]): DataQueryRequest<CansubQuery> {
  const to = dateTime();
  return {
    targets,
    range: { from: dateTime(to.valueOf() - 60_000), to, raw: { from: 'now-1m', to: 'now' } },
    requestId: 'r1',
    maxDataPoints: 1000,
  } as unknown as DataQueryRequest<CansubQuery>;
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('DataSource.query', () => {
  it('opens the channels of the queried signals and closes them when the panel goes away', async () => {
    const { ds, bridges, scheduler } = setup();
    const responses: DataQueryResponse[] = [];
    const sub = ds
      .query(
        request([
          { refId: 'A', signalKey: KEY },
          { refId: 'B', signalKey: KEY2, alias: 'Second' },
        ])
      )
      .subscribe((r) => responses.push(r));
    await jest.advanceTimersByTimeAsync(0);

    const bridge = bridges.get('https://abcd1234-usb.local')!;
    expect([...bridge.connected].sort()).toEqual(['CAN1', 'CAN2']);

    scheduler.run();
    const names = responses[0].data.map((f) => f.fields[1].name);
    expect(names).toEqual(['CAN1 | 0x002 | Analog | Analog1', 'Second']);

    sub.unsubscribe();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(bridge.connected.size).toBe(0);
  });

  it('emits at 10 Hz in the panel editor and on every scheduler pass on dashboards', async () => {
    const { ds, scheduler } = setup();
    const add = jest.spyOn(scheduler, 'add');
    const subs = [false, true].map((editor) => {
      mockSearch = editor ? { editPanel: '1' } : {};
      return ds.query(request([{ refId: 'A', signalKey: KEY }])).subscribe(() => undefined);
    });
    mockSearch = {};
    expect(add.mock.calls.map(([stream]) => stream.options.minIntervalMs)).toEqual([undefined, 100]);
    subs.forEach((sub) => sub.unsubscribe());
  });

  it('uses the query device URL and resolves template variables', async () => {
    const { ds, bridges } = setup();
    const sub = ds.query(request([{ refId: 'A', signalKey: KEY, deviceUrl: '$device' }])).subscribe(() => undefined);
    await jest.advanceTimersByTimeAsync(0);
    expect([...bridges.keys()]).toEqual(['https://abcd1234-eth.local']);
    sub.unsubscribe();
  });

  it('reports a missing device URL', async () => {
    const { ds } = setup({ deviceUrl: '' });
    const responses: DataQueryResponse[] = [];
    ds.query(request([{ refId: 'A', signalKey: KEY }])).subscribe((r) => responses.push(r));
    expect(responses[0].errors?.[0].message).toMatch(/No device URL/);
  });

  it('returns no data without a signal', () => {
    const { ds, bridges } = setup();
    const responses: DataQueryResponse[] = [];
    ds.query(request([{ refId: 'A' }])).subscribe((r) => responses.push(r));
    expect(responses).toEqual([{ data: [] }]);
    expect(bridges.size).toBe(0);
  });

  it('opens the channels with DBC files while the query editor browses, and reports new signals', async () => {
    const { ds, bridges } = setup();
    const onChange = jest.fn();
    const stop = ds.browse({ refId: 'A' }, onChange);
    await jest.advanceTimersByTimeAsync(0);
    const bridge = bridges.get('https://abcd1234-usb.local')!;
    expect(bridge.connectCalls).toEqual(['CAN1', 'CAN2']);

    onChange.mockClear();
    bridge.emitBatch([analogFrame('CAN1', Date.now() / 1000, 700)]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect([...onChange.mock.calls[0][0].signals.keys]).toContain(KEY);

    stop();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(bridge.connected.size).toBe(0);
  });

  it('shows every signal of a multi-value variable, each with its label', async () => {
    const { ds, bridges, scheduler } = setup();
    const responses: DataQueryResponse[] = [];
    const sub = ds
      .query(request([{ refId: 'A', signalKey: '$signals', alias: 'ignored for several' }]))
      .subscribe((r) => responses.push(r));
    await jest.advanceTimersByTimeAsync(0);
    expect([...bridges.get('https://abcd1234-usb.local')!.connected].sort()).toEqual(['CAN1', 'CAN2']);
    scheduler.run();
    expect(responses[0].data.map((f) => f.fields[1].name)).toEqual([
      'CAN1 | 0x002 | Analog | Analog1',
      'CAN2 | 0x002 | Analog | Analog2',
    ]);
    sub.unsubscribe();
  });

  it('names a series by its full signal label, or its alias, and passes the DBC unit to Grafana', () => {
    const { ds } = setup();
    const catalog = ds.getCatalog();
    expect(describeField({ refId: 'A', signalKey: KEY }, catalog)).toEqual({
      name: 'CAN1 | 0x002 | Analog | Analog1',
      unit: 'suffix:mV',
    });
    expect(describeField({ refId: 'A', signalKey: KEY, alias: 'Mine' }, catalog).name).toBe('Mine');
    expect(describeField({ refId: 'A', signalKey: 'CAN3_291_IDE0_DIR0_RTR0_TP0_Speed' }, catalog)).toEqual({
      name: 'CAN3 | 0x123 | Speed',
      unit: undefined,
    });
  });
});

describe('DataSource.metricFindQuery', () => {
  it('lists the channels with DBC files', async () => {
    const { ds } = setup();
    expect(await ds.metricFindQuery('channels()')).toEqual([
      { text: 'CAN1', value: 'CAN1' },
      { text: 'CAN2', value: 'CAN2' },
    ]);
  });

  it('lists the messages on the bus once the list settles, then their signals at once', async () => {
    const { ds, bridges } = setup();
    const messages = ds.metricFindQuery('messages($channels)');
    await jest.advanceTimersByTimeAsync(0);
    const bridge = bridges.get('https://abcd1234-usb.local')!;
    expect(bridge.connectCalls).toEqual(['CAN1', 'CAN2']);
    bridge.emitBatch([analogFrame('CAN1', Date.now() / 1000, 700)]);
    await jest.advanceTimersByTimeAsync(1100);
    expect(await messages).toEqual([{ text: 'CAN1 | 0x002 | Analog', value: 'CAN1_2_IDE0_DIR0_RTR0_TP0' }]);

    // The session still streams (channels close 5 s after the last user), so this answers at once.
    const signals = await ds.metricFindQuery('signals(CAN1_2_IDE0_DIR0_RTR0_TP0)');
    expect(signals.map((s) => s.text)).toContain('CAN1 | 0x002 | Analog | Analog1');
    expect(signals.every((s) => String(s.value).startsWith('CAN1_2_IDE0_DIR0_RTR0_TP0_'))).toBe(true);
  });

  it('answers with an empty list when the bus stays quiet', async () => {
    const { ds } = setup();
    const messages = ds.metricFindQuery('messages()');
    await jest.advanceTimersByTimeAsync(5100);
    expect(await messages).toEqual([]);
  });

  it('explains the query syntax', async () => {
    const { ds } = setup();
    await expect(ds.metricFindQuery('everything')).rejects.toThrow(/channels\(\)/);
  });
});
