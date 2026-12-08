import { WorkerBridge } from '@csselectronics/websocket-client/workers/WorkerBridge';
import { createApiClient } from '@csselectronics/rest-client';
import { DeviceSession, type SessionDeps } from './session';

/** A session no panel uses is kept this long, so its stored frames survive a dashboard reload. */
const DISPOSE_AFTER_MS = 60_000;

function createDeps(url: string): SessionDeps {
  const worker = new Worker(new URL('../workers/CommunicationWorker', import.meta.url));
  return { api: createApiClient(url), bridge: new WorkerBridge(worker) };
}

/**
 * One session per device URL for the whole browser tab: The device allows one client
 * per channel, so all panels and data source instances that read a device share it.
 */
export class SessionRegistry {
  private readonly sessions = new Map<
    string,
    { session: DeviceSession; users: number; timer: ReturnType<typeof setTimeout> | null }
  >();

  constructor(private readonly createSessionDeps: (url: string) => SessionDeps = createDeps) {}

  acquire(url: string): DeviceSession {
    let entry = this.sessions.get(url);
    if (!entry) {
      entry = { session: new DeviceSession(url, this.createSessionDeps(url)), users: 0, timer: null };
      this.sessions.set(url, entry);
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.users++;
    return entry.session;
  }

  release(session: DeviceSession): void {
    const entry = this.sessions.get(session.url);
    if (!entry || entry.session !== session || entry.users === 0) {
      return;
    }
    entry.users--;
    if (entry.users > 0) {
      return;
    }
    const scheduleDispose = () => {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (entry.users > 0) {
          return;
        }
        if (session.inUse) {
          // A channel is still closing: check again later.
          scheduleDispose();
          return;
        }
        session.dispose();
        this.sessions.delete(session.url);
      }, DISPOSE_AFTER_MS);
    };
    scheduleDispose();
  }
}

export const sessions = new SessionRegistry();
