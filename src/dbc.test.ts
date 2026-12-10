import { DecodingEngine } from '@csselectronics/can-decode';
import { FullFrameStorageService } from '@csselectronics/can-pipeline';
import { querySignals } from '@csselectronics/can-decode/utils/signalQuery';
import { signal } from '@preact/signals-core';
import type { CanBusName } from '@csselectronics/websocket-client';
import { buildCatalog, busOfKey, describeSignal, findConflict, signalLabel } from './dbc';
import { ANALOG_DBC, CONFLICTING_DBC, ISOTP_DBC, J1939_DBC, analogFrame } from './testing/fixtures';
import type { CansubOptions } from './types';

const options = (channels: CansubOptions['channels']): CansubOptions => ({ channels });

describe('signal keys', () => {
  const catalog = buildCatalog(
    options({
      CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] },
      CAN2: { dbcs: [{ name: 'j1939.dbc', content: J1939_DBC }] },
    })
  );
  const label = (key: string) => signalLabel(describeSignal(catalog, key)!);

  it('labels a key with channel, CAN ID, message and signal', () => {
    expect(label('CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1')).toBe('CAN1 | 0x002 | Analog | Analog1');
    expect(busOfKey('CAN3_2_IDE0_DIR0_RTR0_TP0_My_Signal')).toBe('CAN3');
  });

  it('finds J1939 messages on the PGN, keeping the CAN ID of the frame', () => {
    expect(label('CAN2_217056259_IDE1_DIR0_RTR0_TP0_EngineSpeed')).toBe('CAN2 | 0x0CF00403 | EEC1 | EngineSpeed');
  });

  it('marks reassembled and sent frames, and labels keys the DBC files do not define', () => {
    expect(label('CAN1_2_IDE0_DIR1_RTR0_TP1_Analog1')).toBe('CAN1 | 0x002 | Analog | Analog1 | TP | TX');
    expect(label('CAN3_291_IDE0_DIR0_RTR0_TP0_Speed')).toBe('CAN3 | 0x123 | Speed');
    expect(describeSignal(catalog, 'CAN1_2_Analog1')).toBeNull();
  });
});

describe('buildCatalog', () => {
  it('parses the DBC files of each channel and counts their messages and signals', () => {
    const catalog = buildCatalog(options({ CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] } }));

    expect(catalog.counts.get('CAN1')).toEqual({ messages: 2, signals: 3 });
    expect(catalog.definitions.has('CAN1')).toBe(true);
    expect(catalog.errors).toEqual([]);
  });

  it('keeps channels apart and reports files that do not parse', () => {
    const catalog = buildCatalog(
      options({
        CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] },
        CAN2: {
          dbcs: [
            { name: 'broken.dbc', content: 'BO_ x' },
            { name: 'analog.dbc', content: ANALOG_DBC },
          ],
        },
      })
    );

    expect(catalog.definitions.has('CAN2')).toBe(true);
    expect(catalog.errors.map((e) => [e.bus, e.file])).toEqual([['CAN2', 'broken.dbc']]);
  });

  it('returns the same catalog for the same settings object', () => {
    const settings = options({ CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] } });
    expect(buildCatalog(settings)).toBe(buildCatalog(settings));
  });
});

describe('findConflict', () => {
  const analog = { name: 'analog.dbc', content: ANALOG_DBC };

  it('accepts a first file and a file with other IDs', () => {
    expect(findConflict([], analog)).toBeNull();
  });

  it('rejects a file that redefines a message ID', () => {
    expect(findConflict([analog], { name: 'other.dbc', content: CONFLICTING_DBC })).toMatch(
      /other\.dbc defines 1 message ID/
    );
  });

  it('rejects the same file name twice', () => {
    expect(findConflict([analog], analog)).toMatch(/already assigned/);
  });
});

describe('signal keys match decoded frames', () => {
  // Guards the bug that kept the previous plugin from showing data: keys must be the keys
  // the decoder writes and querySignals reads.
  it('finds decoded values with the signal keys of the decoded frames', () => {
    const catalog = buildCatalog(options({ CAN1: { dbcs: [{ name: 'analog.dbc', content: ANALOG_DBC }] } }));
    const decoder = new DecodingEngine();
    decoder.setDefinition('CAN1', catalog.definitions.get('CAN1')!);
    const storage = new FullFrameStorageService(1000, 10_000_000, signal(new Set<CanBusName>(['CAN1'])));

    const frames = [analogFrame('CAN1', 100, 1200), analogFrame('CAN1', 101, 1300), analogFrame('CAN1', 102, 1400)];
    for (const frame of frames) {
      storage.assignId(frame);
      decoder.decodeFrame(frame);
      storage.addFrame(frame);
    }

    const key = 'CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1';
    expect(frames[0].getSignalKeys()).toContain(key);
    const result = querySignals(storage, [key], 99, 103, 1000, { epochToMs: true }).get(key);
    expect(result?.values).toEqual([1200, 1300, 1400]);
    expect(result?.times).toEqual([100_000, 101_000, 102_000]);

    // The previous plugin's short key format matches nothing.
    expect(querySignals(storage, ['CAN1_2_Analog1'], 99, 103, 1000).size).toBe(0);
  });
});

describe('transport protocols from DBC files', () => {
  const catalogOf = (content: string) => buildCatalog({ channels: { CAN1: { dbcs: [{ name: 'x.dbc', content }] } } });

  it('enables J1939 TP for a J1939 DBC', () => {
    expect(catalogOf(J1939_DBC).tpRules.get('CAN1')).toEqual([{ kind: 'j1939', ide: true, source: 'dbc' }]);
  });

  it('adds an ISO-TP rule per message tagged with TransportProtocolType', () => {
    expect(catalogOf(ISOTP_DBC).tpRules.get('CAN1')).toEqual([
      { kind: 'iso-tp', ide: false, rx: { id: 0x7e8, mask: 0x7ff }, source: 'dbc' },
    ]);
  });

  it('adds no rules for a plain DBC', () => {
    expect(catalogOf(ANALOG_DBC).tpRules.size).toBe(0);
  });
});
