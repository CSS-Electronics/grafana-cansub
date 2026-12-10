import { LoadingState, type DataQueryResponse, type StreamingDataFrame } from '@grafana/data';
import type { SignalQueryResult } from '@csselectronics/can-decode/utils/signalQuery';
import type { DeviceSession } from './device/session';
import type { BusName } from './types';

/** Samples before the window start and after its end, so lines reach the panel edges. */
export const QUERY_PADDING_S = 2;
/** Shortest interval between two emits to Grafana (about 50 Hz). */
const EMIT_INTERVAL_MS = 20;

export interface StreamTarget {
  key: string;
  bus: BusName;
  session: DeviceSession;
  frame: StreamingDataFrame;
}

export interface PanelStreamOptions {
  targets: StreamTarget[];
  /** True when the time range ends at `now`: the window moves and new data is shown. */
  live: boolean;
  /** Time range in epoch seconds; for a live stream only its width is used. */
  fromEpoch: number;
  toEpoch: number;
  maxPoints: number;
  responseKey: string;
  /** Shortest interval between two emits of this stream; set in the panel editor only. */
  minIntervalMs?: number;
  next: (response: DataQueryResponse) => void;
}

/** The data of one query request (a panel), kept up to date until it is removed. */
export class PanelStream {
  readonly response: DataQueryResponse;
  /** Set when new frames arrived (or at start), so the next emit queries the store. */
  dirty = true;
  private readonly pushMsg = { data: { values: [[] as number[], [] as number[]] } };
  private lastRun = -Infinity;

  constructor(readonly options: PanelStreamOptions) {
    this.response = {
      data: options.targets.map((t) => t.frame),
      key: options.responseKey,
      state: LoadingState.Streaming,
    };
  }

  get widthSec(): number {
    return this.options.toEpoch - this.options.fromEpoch;
  }

  /** Query parameters a live stream can share with other live streams of the same session. */
  get liveGroup(): string {
    return `${this.widthSec}|${this.options.maxPoints}`;
  }

  /** False while `minIntervalMs` has not passed since the last run; then the stream skips a pass. */
  due(nowMs: number): boolean {
    const interval = this.options.minIntervalMs ?? 0;
    if (interval > 0 && nowMs - this.lastRun < interval && nowMs >= this.lastRun) {
      return false;
    }
    this.lastRun = nowMs;
    return true;
  }

  /** Replace the data of each target with the query results and emit. */
  update(results: Map<string, SignalQueryResult>): void {
    for (const target of this.options.targets) {
      const result = results.get(target.key);
      if (result) {
        this.pushMsg.data.values[0] = result.times;
        this.pushMsg.data.values[1] = result.values;
        target.frame.push(this.pushMsg);
      }
    }
    this.emit();
  }

  emit(): void {
    const error = this.findError();
    this.response.errors = error ? [error] : undefined;
    this.options.next(this.response);
  }

  private findError(): { message: string } | undefined {
    const bySession = new Map<DeviceSession, Set<BusName>>();
    for (const target of this.options.targets) {
      const buses = bySession.get(target.session) ?? new Set<BusName>();
      buses.add(target.bus);
      bySession.set(target.session, buses);
    }
    for (const [session, buses] of bySession) {
      const message = session.getError(buses);
      if (message) {
        return { message };
      }
    }
    return undefined;
  }
}

/**
 * Emits the data of every panel stream from one animation-frame loop, so all panels
 * update in the same frame (React batches their re-renders).
 *
 * Data is queried only after new frames arrived. Live streams of the same session and
 * window share one query per update. Live streams are re-emitted between data updates
 * too, which keeps their time axis moving smoothly.
 */
export class StreamScheduler {
  private readonly streams = new Set<PanelStream>();
  private readonly unsubscribers = new Map<PanelStream, Array<() => void>>();
  private handle: number | null = null;
  private lastEmit = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly requestFrame: (cb: (t: number) => void) => number = (cb) => requestAnimationFrame(cb),
    private readonly cancelFrame: (handle: number) => void = (h) => cancelAnimationFrame(h)
  ) {}

  add(stream: PanelStream): void {
    this.streams.add(stream);
    const sessions = new Set(stream.options.targets.map((t) => t.session));
    this.unsubscribers.set(
      stream,
      [...sessions].map((session) =>
        session.onBatch(() => {
          stream.dirty = true;
        })
      )
    );
    if (this.handle === null) {
      this.handle = this.requestFrame(this.tick);
    }
  }

  remove(stream: PanelStream): void {
    this.streams.delete(stream);
    for (const unsubscribe of this.unsubscribers.get(stream) ?? []) {
      unsubscribe();
    }
    this.unsubscribers.delete(stream);
    if (this.streams.size === 0 && this.handle !== null) {
      this.cancelFrame(this.handle);
      this.handle = null;
    }
  }

  /** One emit pass; public for tests. */
  run(): void {
    const liveQueries = new Map<
      string,
      { session: DeviceSession; keys: Set<string>; streams: PanelStream[]; width: number; maxPoints: number }
    >();
    const nowMs = this.now();
    const nowSec = nowMs / 1000;

    for (const stream of this.streams) {
      if (!stream.due(nowMs)) {
        continue;
      }
      if (!stream.dirty) {
        if (stream.options.live) {
          stream.emit();
        }
        continue;
      }
      stream.dirty = false;
      if (!stream.options.live) {
        stream.update(
          queryStream(stream, stream.options.fromEpoch - QUERY_PADDING_S, stream.options.toEpoch + QUERY_PADDING_S)
        );
        continue;
      }
      for (const target of stream.options.targets) {
        const id = `${target.session.url}|${stream.liveGroup}`;
        let group = liveQueries.get(id);
        if (!group) {
          group = {
            session: target.session,
            keys: new Set(),
            streams: [],
            width: stream.widthSec,
            maxPoints: stream.options.maxPoints,
          };
          liveQueries.set(id, group);
        }
        group.keys.add(target.key);
        if (!group.streams.includes(stream)) {
          group.streams.push(stream);
        }
      }
    }

    const resultsByStream = new Map<PanelStream, Map<string, SignalQueryResult>>();
    for (const group of liveQueries.values()) {
      const results = group.session.query(
        [...group.keys],
        nowSec - group.width - QUERY_PADDING_S,
        nowSec,
        group.maxPoints
      );
      for (const stream of group.streams) {
        const merged = resultsByStream.get(stream) ?? new Map<string, SignalQueryResult>();
        for (const target of stream.options.targets) {
          const result = target.session === group.session ? results.get(target.key) : undefined;
          if (result) {
            merged.set(target.key, result);
          }
        }
        resultsByStream.set(stream, merged);
      }
    }
    for (const [stream, results] of resultsByStream) {
      stream.update(results);
    }
  }

  private readonly tick = (time: number): void => {
    this.handle = this.requestFrame(this.tick);
    if (time - this.lastEmit < EMIT_INTERVAL_MS) {
      return;
    }
    this.lastEmit = time;
    this.run();
  };
}

function queryStream(stream: PanelStream, fromEpoch: number, toEpoch: number): Map<string, SignalQueryResult> {
  const results = new Map<string, SignalQueryResult>();
  const bySession = new Map<DeviceSession, string[]>();
  for (const target of stream.options.targets) {
    const keys = bySession.get(target.session) ?? [];
    keys.push(target.key);
    bySession.set(target.session, keys);
  }
  for (const [session, keys] of bySession) {
    for (const [key, result] of session.query(keys, fromEpoch, toEpoch, stream.options.maxPoints)) {
      results.set(key, result);
    }
  }
  return results;
}
