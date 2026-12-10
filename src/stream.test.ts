import { FieldType, StreamingDataFrame, StreamingFrameAction, type DataQueryResponse } from '@grafana/data';
import type { DeviceSession } from './device/session';
import { PanelStream, QUERY_PADDING_S, StreamScheduler, type StreamTarget } from './stream';

const NOW_MS = 1_000_000_000;

/** A session stand-in: answers queries with one sample per key and records the calls. */
function fakeSession(url = 'https://a') {
  const listeners = new Set<() => void>();
  const session = {
    url,
    queries: [] as Array<{ keys: string[]; from: number; to: number; maxPoints: number }>,
    error: null as string | null,
    query: jest.fn((keys: string[], from: number, to: number, maxPoints: number) => {
      session.queries.push({ keys, from, to, maxPoints });
      return new Map(keys.map((k) => [k, { times: [to * 1000], values: [keys.indexOf(k)] }]));
    }),
    onBatch: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getError: () => session.error,
    batch: () => listeners.forEach((fn) => fn()),
    listenerCount: () => listeners.size,
  };
  return session;
}

function frame(name: string) {
  return StreamingDataFrame.fromDataFrameJSON(
    {
      schema: {
        fields: [
          { name: 'time', type: FieldType.time },
          { name, type: FieldType.number },
        ],
      },
    },
    { maxLength: 100, action: StreamingFrameAction.Replace }
  );
}

function stream(
  session: ReturnType<typeof fakeSession>,
  keys: string[],
  opts: { live?: boolean; width?: number; minIntervalMs?: number } = {}
) {
  const responses: DataQueryResponse[] = [];
  const width = opts.width ?? 60;
  const targets: StreamTarget[] = keys.map((key) => ({
    key,
    bus: 'CAN1',
    session: session as unknown as DeviceSession,
    frame: frame(key),
  }));
  const panel = new PanelStream({
    targets,
    live: opts.live ?? true,
    fromEpoch: NOW_MS / 1000 - width,
    toEpoch: NOW_MS / 1000,
    maxPoints: 1000,
    responseKey: 'k',
    minIntervalMs: opts.minIntervalMs,
    next: (r) => responses.push(r),
  });
  return { panel, responses };
}

function scheduler(now = () => NOW_MS) {
  return new StreamScheduler(
    now,
    () => 1,
    () => undefined
  );
}

describe('StreamScheduler', () => {
  it('queries live panels of one session and window once per batch', () => {
    const session = fakeSession();
    const s = scheduler();
    const a = stream(session, ['k1', 'k2']);
    const b = stream(session, ['k2', 'k3']);
    s.add(a.panel);
    s.add(b.panel);

    s.run();
    expect(session.queries).toHaveLength(1);
    expect(new Set(session.queries[0].keys)).toEqual(new Set(['k1', 'k2', 'k3']));
    expect(session.queries[0].from).toBe(NOW_MS / 1000 - 60 - QUERY_PADDING_S);
    expect(session.queries[0].to).toBe(NOW_MS / 1000);
    expect(a.responses).toHaveLength(1);
    expect(a.panel.response.data[0].fields[1].values.length).toBe(1);

    // No new frames: live panels are re-emitted without a query.
    s.run();
    expect(session.queries).toHaveLength(1);
    expect(a.responses).toHaveLength(2);

    session.batch();
    s.run();
    expect(session.queries).toHaveLength(2);
  });

  it('emits panel editor streams at their own interval and dashboards on every pass', () => {
    const session = fakeSession();
    let now = NOW_MS;
    const s = scheduler(() => now);
    const dashboard = stream(session, ['k1']);
    const editor = stream(session, ['k1'], { minIntervalMs: 100 });
    s.add(dashboard.panel);
    s.add(editor.panel);
    // One second of passes every 20 ms, with new frames before every other pass.
    for (let i = 0; i < 50; i++, now += 20) {
      if (i % 2 === 0) {
        session.batch();
      }
      s.run();
    }
    expect(dashboard.responses).toHaveLength(50);
    expect(editor.responses).toHaveLength(10);
    // The last editor emit (at 900 ms) carries data queried in that pass.
    expect(editor.panel.response.data[0].fields[0].values[0]).toBe(NOW_MS + 900);
  });

  it('queries panels with different windows separately', () => {
    const session = fakeSession();
    const s = scheduler();
    s.add(stream(session, ['k1'], { width: 10 }).panel);
    s.add(stream(session, ['k1'], { width: 3600 }).panel);
    s.run();
    expect(session.queries.map((q) => NOW_MS / 1000 - q.from - QUERY_PADDING_S).sort((x, y) => x - y)).toEqual([
      10, 3600,
    ]);
  });

  it('queries a historical panel once and does not re-emit it', () => {
    const session = fakeSession();
    const s = scheduler();
    const h = stream(session, ['k1'], { live: false });
    s.add(h.panel);
    s.run();
    s.run();
    expect(session.queries).toHaveLength(1);
    expect(session.queries[0].to).toBe(NOW_MS / 1000 + QUERY_PADDING_S);
    expect(h.responses).toHaveLength(1);
  });

  it('adds the session error to the response', () => {
    const session = fakeSession();
    session.error = 'CAN1 is in use by another app';
    const s = scheduler();
    const a = stream(session, ['k1']);
    s.add(a.panel);
    s.run();
    expect(a.responses[0].errors).toEqual([{ message: 'CAN1 is in use by another app' }]);
  });

  it('stops listening to the session when a panel is removed', () => {
    const session = fakeSession();
    const s = scheduler();
    const a = stream(session, ['k1']);
    s.add(a.panel);
    expect(session.listenerCount()).toBe(1);
    s.remove(a.panel);
    expect(session.listenerCount()).toBe(0);
  });
});
