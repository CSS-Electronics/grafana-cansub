import {
  DataSourceApi,
  FieldType,
  StreamingDataFrame,
  StreamingFrameAction,
  type DataQueryRequest,
  type DataQueryResponse,
  type DataSourceInstanceSettings,
  type LegacyMetricFindQueryOptions,
  type MetricFindValue,
  type ScopedVars,
  type TestDataSourceResponse,
} from '@grafana/data';
import { getTemplateSrv, locationService } from '@grafana/runtime';
import { Observable, of } from 'rxjs';
import { API_VERSION, createApiClient } from '@csselectronics/rest-client';
import { parseSignalId } from '@csselectronics/can-decode/utils/SignalIdParser';
import { compareItemKeys } from '@csselectronics/can-pipeline/utils/compareItemKeys';
import { buildCatalog, busOfKey, describeSignal, messageLabel, signalLabel, type DbcCatalog } from './dbc';
import { normalizeDeviceUrl } from './deviceUrl';
import { describeError, type DeviceSession } from './device/session';
import { sessions as defaultRegistry, type SessionRegistry } from './device/registry';
import { PanelStream, StreamScheduler, type StreamTarget } from './stream';
import { busNames, type BusName, type CansubOptions, type CansubQuery, type PhySettings } from './types';

/** Most points per signal sent to a panel. */
const MAX_POINTS = 4000;
/** Shortest interval between two emits in the panel editor (10 Hz). */
const EDITOR_EMIT_INTERVAL_MS = 100;
/** A variable lookup answers once no new signal turned up on the bus for this long... */
const LOOKUP_QUIET_MS = 1000;
/** ...or after this long at most (e.g. on a quiet bus). */
const LOOKUP_MAX_WAIT_MS = 5000;
const LOOKUP_POLL_MS = 100;
const VARIABLE_QUERY = /^\s*(channels|messages|signals)\s*\((.*)\)\s*$/i;

const defaultScheduler = new StreamScheduler();

export class DataSource extends DataSourceApi<CansubQuery, CansubOptions> {
  private readonly options: CansubOptions;

  constructor(
    instanceSettings: DataSourceInstanceSettings<CansubOptions>,
    private readonly registry: SessionRegistry = defaultRegistry,
    private readonly scheduler: StreamScheduler = defaultScheduler
  ) {
    super(instanceSettings);
    this.options = instanceSettings.jsonData;
  }

  /** The parsed DBC files of this data source. */
  getCatalog(): DbcCatalog {
    return buildCatalog(this.options);
  }

  filterQuery(query: CansubQuery): boolean {
    return !!query.signalKey;
  }

  /** The device URL a query reads, or null when none is set. */
  resolveDeviceUrl(query: CansubQuery, scopedVars?: ScopedVars): string | null {
    const override = query.deviceUrl?.trim();
    return normalizeDeviceUrl(override ? getTemplateSrv().replace(override, scopedVars) : this.options.deviceUrl);
  }

  query(request: DataQueryRequest<CansubQuery>): Observable<DataQueryResponse> {
    const queries = request.targets.filter((q) => !q.hide && q.signalKey);
    if (queries.length === 0) {
      return of({ data: [] });
    }

    return new Observable<DataQueryResponse>((subscriber) => {
      const catalog = this.getCatalog();
      const phy = this.phySettings();
      const acquired: Array<{ session: DeviceSession; bus: BusName }> = [];
      const sessions = new Set<DeviceSession>();
      const targets: StreamTarget[] = [];
      let missingUrl = false;

      for (const query of queries) {
        const keys = expandSignalKeys(query.signalKey!, request.scopedVars);
        if (keys.length === 0) {
          continue;
        }
        const url = this.resolveDeviceUrl(query, request.scopedVars);
        if (!url) {
          missingUrl = true;
          continue;
        }
        const session = this.registry.acquire(url);
        if (!sessions.has(session)) {
          sessions.add(session);
          session.configure(catalog, phy);
        } else {
          this.registry.release(session);
        }
        for (const key of keys) {
          const bus = busOfKey(key);
          session.acquire(bus);
          acquired.push({ session, bus });
          // An alias names one signal; a variable with several signals keeps their labels.
          const single = { ...query, signalKey: key, alias: keys.length === 1 ? query.alias : undefined };
          targets.push({ key, bus, session, frame: createFrame(single, catalog) });
        }
      }

      // Live queries read the filtered store, which keeps only the messages panels show.
      const unwatch = [...sessions].map((session) =>
        session.watch(targets.filter((t) => t.session === session).map((t) => t.key))
      );
      const release = () => {
        unwatch.forEach((stop) => stop());
        this.releaseAll(acquired, sessions);
      };

      if (targets.length === 0) {
        subscriber.next({
          data: [],
          errors: missingUrl
            ? [{ message: 'No device URL: set it in the data source settings or in the query.' }]
            : undefined,
        });
        subscriber.complete();
        return release;
      }

      const stream = new PanelStream({
        targets,
        live: request.range.raw.to === 'now',
        fromEpoch: request.range.from.valueOf() / 1000,
        toEpoch: request.range.to.valueOf() / 1000,
        maxPoints: Math.min(MAX_POINTS, Math.max(500, (request.maxDataPoints ?? MAX_POINTS) * 2)),
        responseKey: `cansub-${request.requestId}`,
        // Grafana's transformation editors can loop (React error #185) on fast updates. Dashboards
        // and the panel editor both send app "scenes"; the editor is open while the URL has editPanel.
        minIntervalMs: locationService.getSearchObject().editPanel !== undefined ? EDITOR_EMIT_INTERVAL_MS : undefined,
        next: (response) => subscriber.next(response),
      });
      this.scheduler.add(stream);

      return () => {
        this.scheduler.remove(stream);
        release();
      };
    });
  }

  /**
   * For the query editor: open every channel with DBC files on the query's device, so the
   * signals on the bus can be listed while the editor is open. `onChange` runs when new
   * signals arrive or the connection state changes. Returns a function that lets go of the channels.
   */
  browse(query: CansubQuery, onChange: (session: DeviceSession, buses: BusName[]) => void): () => void {
    const url = this.resolveDeviceUrl(query);
    if (!url) {
      return () => undefined;
    }
    const catalog = this.getCatalog();
    const session = this.registry.acquire(url);
    session.configure(catalog, this.phySettings());
    const buses = [...catalog.definitions.keys()];
    for (const bus of buses) {
      session.acquire(bus);
    }
    let version = -1;
    let error: string | null = null;
    const check = () => {
      const current = session.signals.version;
      const currentError = session.getError(buses);
      if (current !== version || currentError !== error) {
        version = current;
        error = currentError;
        onChange(session, buses);
      }
    };
    const stopBatches = session.onBatch(check);
    const timer = setInterval(check, 1000);
    check();
    return () => {
      clearInterval(timer);
      stopBatches();
      for (const bus of buses) {
        session.release(bus);
      }
      this.registry.release(session);
    };
  }

  /**
   * Dashboard variable lookups, from the signals on the bus as in the signal picker:
   * - `channels()`: channels with DBC files
   * - `messages(<channels>)`: messages decoded on these channels (all with DBC files when empty)
   * - `signals(<messages>)`: signals of these messages (values of a `messages()` variable)
   * Arguments are comma-separated; multi-value variables expand to all their values.
   */
  async metricFindQuery(query: string, options?: LegacyMetricFindQueryOptions): Promise<MetricFindValue[]> {
    const match = VARIABLE_QUERY.exec(getTemplateSrv().replace(query ?? '', options?.scopedVars, joinValues));
    if (!match) {
      throw new Error('Use channels(), messages(<channels>) or signals(<messages>).');
    }
    const kind = match[1].toLowerCase();
    const args = splitValues(match[2]);
    const catalog = this.getCatalog();
    const withDbc = [...catalog.definitions.keys()].sort();
    if (kind === 'channels') {
      return withDbc.map((bus) => ({ text: bus, value: bus }));
    }

    if (kind === 'messages') {
      const buses = args.length > 0 ? withDbc.filter((bus) => args.includes(bus)) : withDbc;
      const messages = new Map<string, string>();
      for (const key of await this.signalsOnBus(buses)) {
        const frameKey = parseSignalId(key)?.frameKey;
        if (frameKey && !messages.has(frameKey)) {
          const info = describeSignal(catalog, key);
          messages.set(frameKey, info ? messageLabel(info) : frameKey);
        }
      }
      return [...messages.keys()].sort(compareItemKeys).map((key) => ({ text: messages.get(key)!, value: key }));
    }

    const frameKeys = new Set(args);
    const buses = withDbc.filter((bus) => args.some((key) => busOfKey(key) === bus));
    return (await this.signalsOnBus(buses))
      .filter((key) => frameKeys.has(parseSignalId(key)?.frameKey ?? ''))
      .sort(compareItemKeys)
      .map((key) => {
        const info = describeSignal(catalog, key);
        return { text: info ? signalLabel(info) : key, value: key };
      });
  }

  /**
   * The signal keys decoded on `buses` of the data source's device. A session that already
   * streams answers at once; a new one streams until the list settles.
   */
  private async signalsOnBus(buses: BusName[]): Promise<string[]> {
    if (buses.length === 0) {
      return [];
    }
    const url = this.resolveDeviceUrl({ refId: '' });
    if (!url) {
      throw new Error('No device URL: set it in the data source settings.');
    }
    const session = this.registry.acquire(url);
    session.configure(this.getCatalog(), this.phySettings());
    for (const bus of buses) {
      session.acquire(bus);
    }
    try {
      const start = Date.now();
      for (;;) {
        const { keys, changedAt } = session.signals;
        const now = Date.now();
        if ((keys.size > 0 && now - changedAt >= LOOKUP_QUIET_MS) || now - start >= LOOKUP_MAX_WAIT_MS) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, LOOKUP_POLL_MS));
      }
      const prefixes = buses.map((bus) => `${bus}_`);
      const keys = [...session.signals.keys].filter((key) => prefixes.some((p) => key.startsWith(p)));
      const error = session.getError(buses);
      if (keys.length === 0 && error) {
        throw new Error(error);
      }
      return keys;
    } finally {
      for (const bus of buses) {
        session.release(bus);
      }
      this.registry.release(session);
    }
  }

  /** Checks that the device answers, without opening a channel. */
  async testDatasource(): Promise<TestDataSourceResponse> {
    const url = normalizeDeviceUrl(this.options.deviceUrl);
    if (!url) {
      return {
        status: 'success',
        message: 'Saved. No device URL is set, so each query must set one (e.g. with a $device variable).',
      };
    }
    const api = createApiClient(url);
    try {
      const apiVersion = await api.apiVersionGet();
      const info = await api.apiInfoGet();
      const channels = await api.apiCanGet();
      if (apiVersion !== API_VERSION) {
        return {
          status: 'error',
          message: `CANsub ${info.id.toUpperCase()} uses API ${apiVersion}, but this plugin supports ${API_VERSION}. Update the CANsub firmware or the plugin.`,
        };
      }
      const busy: string[] = [];
      for (const n of channels) {
        if ((await api.apiCanChannelGet({ channel: n })).state !== 'stopped') {
          busy.push(`CAN${n}`);
        }
      }
      const inUse = busy.length > 0 ? ` In use by another app or tab: ${busy.join(', ')}.` : '';
      return {
        status: 'success',
        message: `Connected to CANsub ${info.id.toUpperCase()} (firmware ${info.fwVer}, ${channels.length} channels).${inUse}`,
      };
    } catch (e) {
      return { status: 'error', message: await describeError(e, null, url) };
    }
  }

  private phySettings(): Map<BusName, PhySettings | undefined> {
    const phy = new Map<BusName, PhySettings | undefined>();
    for (const bus of busNames(4)) {
      phy.set(bus, this.options.channels?.[bus]?.phy);
    }
    return phy;
  }

  private releaseAll(acquired: Array<{ session: DeviceSession; bus: BusName }>, sessions: Set<DeviceSession>): void {
    for (const { session, bus } of acquired) {
      session.release(bus);
    }
    for (const session of sessions) {
      this.registry.release(session);
    }
  }
}

/** Join the values of a multi-value variable with commas (keys and channel names have none). */
function joinValues(value: string | string[]): string {
  return Array.isArray(value) ? value.join(',') : value;
}

/** Values from a comma-separated list; braces from Grafana's default `{a,b}` format are dropped. */
function splitValues(text: string): string[] {
  return [
    ...new Set(
      text
        .replace(/[{}]/g, '')
        .split(',')
        .map((v) => v.trim())
    ),
  ].filter(Boolean);
}

/** The signal keys of a query: one key, or the values of a variable such as `$signal`. */
export function expandSignalKeys(signalKey: string, scopedVars?: ScopedVars): string[] {
  return splitValues(getTemplateSrv().replace(signalKey, scopedVars, joinValues)).filter(
    (key) => !!parseSignalId(key)?.signalName
  );
}

/** Legend name (the alias, else the signal label, as in webCAN) and the unit from the DBC files. */
export function describeField(query: CansubQuery, catalog: DbcCatalog): { name: string; unit?: string } {
  const info = describeSignal(catalog, query.signalKey!);
  return {
    name: query.alias || (info ? signalLabel(info) : query.signalKey!),
    // `suffix:` shows the DBC unit as is; a bare unit could be read as a Grafana unit (e.g. `m` as minutes).
    unit: info?.unit ? `suffix:${info.unit}` : undefined,
  };
}

function createFrame(query: CansubQuery, catalog: DbcCatalog): StreamingDataFrame {
  const { name, unit } = describeField(query, catalog);
  return StreamingDataFrame.fromDataFrameJSON(
    {
      schema: {
        refId: query.refId,
        fields: [
          { name: 'time', type: FieldType.time },
          { name, type: FieldType.number, config: unit ? { unit } : {} },
        ],
      },
    },
    { maxLength: MAX_POINTS, action: StreamingFrameAction.Replace }
  );
}
