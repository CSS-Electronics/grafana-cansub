import { formatCanId } from '@csselectronics/websocket-client/utils/DataFormatter';
import { DbcDefinition, DbcUnion, type IDbcDefinition } from '@csselectronics/can-decode';
import { detectConflicts } from '@csselectronics/can-decode/models/dbc/DbcUnion';
import { parseSignalId } from '@csselectronics/can-decode/utils/SignalIdParser';
import type { StoredTpRule } from '@csselectronics/can-tp';
import { pgnMaskFor } from '@csselectronics/can-types/utils/j1939';
import { busNames, type BusName, type CansubOptions, type DbcFile } from './types';

export interface DbcCatalog {
  /** Decoding definition per bus (a union when a bus has several DBC files). */
  definitions: Map<BusName, IDbcDefinition>;
  /** Transport-protocol rules per bus, derived from its DBC files (see `deriveTpRules`). */
  tpRules: Map<BusName, StoredTpRule[]>;
  /** Message and signal counts per bus. */
  counts: Map<BusName, { messages: number; signals: number }>;
  /** Files that failed to parse. */
  errors: Array<{ bus: BusName; file: string; message: string }>;
}

const PARSE_CACHE_SIZE = 32;
const parseCache = new Map<string, DbcDefinition>();

/** Parse a DBC file, reusing the result for content parsed before. Throws on invalid content. */
export function parseDbc(file: DbcFile): DbcDefinition {
  const cacheKey = `${file.name}\n${file.content}`;
  const cached = parseCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const definition = DbcDefinition.fromDBC(file.content, file.name);
  if (parseCache.size >= PARSE_CACHE_SIZE) {
    parseCache.delete(parseCache.keys().next().value!);
  }
  parseCache.set(cacheKey, definition);
  return definition;
}

/** A signal key split into what the picker and legends show. */
export interface SignalInfo {
  bus: BusName;
  /** CAN ID as on the bus, e.g. `0x0CF00403` */
  id: string;
  /** Message name from the DBC files, or null when they do not define the message. */
  message: string | null;
  signal: string;
  unit: string;
  tx: boolean;
  /** Reassembled by a transport protocol */
  tp: boolean;
}

/**
 * Describe a signal key with the DBC files: channel, CAN ID, message, signal and unit.
 * J1939 messages match on the PGN, as in decoding. Null for a key that is not a signal key.
 */
export function describeSignal(catalog: Pick<DbcCatalog, 'definitions'>, key: string): SignalInfo | null {
  const parsed = parseSignalId(key);
  if (!parsed || !parsed.signalName) {
    return null;
  }
  const bus = parsed.busName as BusName;
  const definition = catalog.definitions.get(bus);
  const message = definition?.getMessageInfo(parsed.arbId, parsed.ide) ?? null;
  const signal = message ? definition!.getSignalInfo(message, parsed.signalName) : null;
  return {
    bus,
    id: formatCanId(parsed.arbId, parsed.ide),
    message: message?.name ?? null,
    signal: parsed.signalName,
    unit: signal?.unit ?? '',
    tx: parsed.isTx,
    tp: parsed.isSynthetic,
  };
}

/** `CAN1 | 0x0CF00403 | EEC1 | EngineSpeed`, with ` | TP` / ` | TX` for reassembled / sent frames. */
export function signalLabel(info: SignalInfo): string {
  const parts = [info.bus, info.id, ...(info.message ? [info.message] : []), info.signal];
  if (info.tp) {
    parts.push('TP');
  }
  if (info.tx) {
    parts.push('TX');
  }
  return parts.join(' | ');
}

/** `CAN1 | 0x0CF00403 | EEC1`: the message part of `signalLabel`. */
export function messageLabel(info: SignalInfo): string {
  const parts = [info.bus, info.id, ...(info.message ? [info.message] : [])];
  if (info.tp) {
    parts.push('TP');
  }
  if (info.tx) {
    parts.push('TX');
  }
  return parts.join(' | ');
}

/** The bus a signal key belongs to. */
export function busOfKey(key: string): BusName {
  return key.slice(0, key.indexOf('_')) as BusName;
}

let lastCatalog: { channels: CansubOptions['channels']; catalog: DbcCatalog } | null = null;

/** Parse the DBC files of every channel and list their signals. */
export function buildCatalog(options: Pick<CansubOptions, 'channels'>): DbcCatalog {
  if (lastCatalog && lastCatalog.channels === options.channels) {
    return lastCatalog.catalog;
  }
  const catalog: DbcCatalog = {
    definitions: new Map(),
    tpRules: new Map(),
    counts: new Map(),
    errors: [],
  };

  for (const bus of busNames(4)) {
    const files = options.channels?.[bus]?.dbcs ?? [];
    const definitions: DbcDefinition[] = [];
    for (const file of files) {
      try {
        definitions.push(parseDbc(file));
      } catch (e) {
        catalog.errors.push({ bus, file: file.name, message: e instanceof Error ? e.message : String(e) });
      }
    }
    if (definitions.length === 0) {
      continue;
    }
    catalog.definitions.set(bus, definitions.length === 1 ? definitions[0] : new DbcUnion(definitions));
    const tpRules = deriveTpRules(definitions);
    if (tpRules.length > 0) {
      catalog.tpRules.set(bus, tpRules);
    }

    let messages = 0;
    let signals = 0;
    for (const definition of definitions) {
      for (const message of definition.listMessages()) {
        messages++;
        signals += definition.listSignals(message).length;
      }
    }
    catalog.counts.set(bus, { messages, signals });
  }

  lastCatalog = { channels: options.channels, catalog };
  return catalog;
}

/**
 * Transport-protocol rules for a channel's DBC files, as webCAN derives them:
 * - a J1939 DBC (`BA_ "ProtocolType" "J1939"`) enables J1939 TP (BAM and RTS/CTS) for the channel;
 * - a message with `BA_ "TransportProtocolType"` set to `ISOTP` or `NMEA` (Fast Packet) is reassembled
 *   with that protocol. 29-bit IDs match on the PGN, so any source address is accepted.
 */
export function deriveTpRules(definitions: IDbcDefinition[]): StoredTpRule[] {
  const rules: StoredTpRule[] = [];
  const seen = new Set<string>();
  const add = (rule: StoredTpRule) => {
    const id = JSON.stringify(rule);
    if (!seen.has(id)) {
      seen.add(id);
      rules.push(rule);
    }
  };
  for (const definition of definitions) {
    if (definition.isJ1939()) {
      add({ kind: 'j1939', ide: true, source: 'dbc' });
    }
    for (const message of definition.listMessages()) {
      const type = String(message.attributes.get('TransportProtocolType') ?? '')
        .trim()
        .toUpperCase();
      if (['ISOTP', 'ISO-TP', 'ISO15765'].includes(type)) {
        const mask = message.isExtended ? pgnMaskFor(message.key) : 0x7ff;
        add({ kind: 'iso-tp', ide: message.isExtended, rx: { id: message.key, mask }, source: 'dbc' });
      } else if (['NMEA', 'NMEATP', 'NMEAFP', 'NMEA-FP'].includes(type) && message.isExtended) {
        add({ kind: 'nmea-fp', ide: true, carrier: { id: message.key, mask: pgnMaskFor(message.key) }, source: 'dbc' });
      }
    }
  }
  return rules;
}

/**
 * Why `file` cannot be added to a channel that already has `existing` (message IDs
 * defined twice), or null when it can. Throws when `file` does not parse.
 */
export function findConflict(existing: DbcFile[], file: DbcFile): string | null {
  if (existing.some((f) => f.name === file.name)) {
    return `${file.name} is already assigned to this channel.`;
  }
  const added = parseDbc(file);
  const current: DbcDefinition[] = [];
  for (const f of existing) {
    try {
      current.push(parseDbc(f));
    } catch {
      // A file that does not parse defines no messages, so it cannot conflict.
    }
  }
  if (current.length === 0) {
    return null;
  }
  const { count, firstExample } = detectConflicts([...current, added]);
  if (count === 0) {
    return null;
  }
  const example = firstExample ? ` (e.g. ${firstExample.id} ${firstExample.name})` : '';
  return `${file.name} defines ${count} message ID(s) that another DBC file on this channel already defines${example}.`;
}
