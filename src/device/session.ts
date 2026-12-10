import type { WorkerBridge } from '@csselectronics/websocket-client/workers/WorkerBridge';
import { ConnectionService } from '@csselectronics/websocket-client/services/pipeline/ConnectionService';
import type { CanFrame } from '@csselectronics/websocket-client/models/CanFrame';
import {
  API_VERSION,
  FetchError,
  ResponseError,
  getTiming,
  resolvePhySelection,
  type DefaultApi,
} from '@csselectronics/rest-client';
import { DecodingEngine, type IDbcDefinition } from '@csselectronics/can-decode';
import { querySignals, type QueryScratch, type SignalQueryResult } from '@csselectronics/can-decode/utils/signalQuery';
import { FiltFrameStorageService, FullFrameStorageService } from '@csselectronics/can-pipeline';
import { parseSignalId } from '@csselectronics/can-decode/utils/SignalIdParser';
import { signal } from '@preact/signals-core';
import { TpAssignmentService, TpService, type StoredTpRule } from '@csselectronics/can-tp';
import type { DbcCatalog } from '../dbc';
import { channelNumber, type BusName, type PhySettings } from '../types';

/** The parts of `WorkerBridge` a session uses (a fake in tests). */
export type Bridge = Pick<WorkerBridge, 'init' | 'connect' | 'disconnect' | 'onBatch' | 'onBusClosed' | 'terminate'>;

export interface SessionDeps {
  api: DefaultApi;
  bridge: Bridge;
}

export interface DeviceInfo {
  id: string;
  fwVer: string;
  apiVersion: string;
  /** Channel numbers, e.g. [1, 2] on a CANsub.2 */
  channels: number[];
}

/** Frames kept in memory per device (all channels), and their memory budget. */
const STORAGE_FRAMES = 1_000_000;
const STORAGE_BYTES = 500_000_000;
/** Interval of the worker's frame batches. */
const BATCH_INTERVAL_MS = 100;
/** Device clock differences up to this are left alone (webCAN uses 5 s, but Grafana ends a live panel at the PC clock). */
const TIME_SYNC_THRESHOLD_MS = 500;
/** Delays between reconnect attempts; the last one repeats. */
export const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000];
/** A channel no panel uses stays open this long, so a query refresh does not reconnect it. */
export const CLOSE_GRACE_MS = 5000;

type ChannelStatus = 'idle' | 'connecting' | 'connected';

interface Channel {
  refs: number;
  status: ChannelStatus;
  error: string | null;
  attempt: number;
  /** Bumped to cancel an attempt that is in flight. */
  token: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** The PHY applied when the channel was opened, to spot changed settings. */
  appliedPhy: string | null;
}

/** What `configure` takes from the DBC catalog. */
export type SessionCatalog = Pick<DbcCatalog, 'definitions' | 'tpRules'>;

class SessionError extends Error {}

/**
 * One CANsub device as the plugin uses it: the REST client, the frame stream of the
 * channels panels need, and the decoded frame store they query.
 *
 * Opening follows the CANsub SDK's order: API version, device info and channels, then
 * the device clock (set to this PC's clock when it is off by more than 0.5 s, unless PTP
 * sets it, and only while no channel streams). A channel is opened only when the device
 * reports it stopped (one client per channel), after its PHY settings are applied.
 * Lost channels are reopened with a backoff while panels still use them.
 */
export class DeviceSession {
  readonly storage: FullFrameStorageService;
  /**
   * The frames of the messages panels show (see `watch`), as webCAN's filtered view: a query
   * walks every frame of its bus in the time window, so a store without other messages is
   * much faster on a busy bus. It holds references to the frames of `storage` and evicts with it.
   */
  readonly filtered: FiltFrameStorageService;
  /** Frame keys `filtered` keeps, with the number of panels that watch each. */
  private readonly watched = new Map<string, number>();
  private readonly watchedKeys = signal(new Set<string>());
  private readonly evictions = signal(0);
  private readonly api: DefaultApi;
  private readonly bridge: Bridge;
  private readonly connection: ConnectionService;
  private readonly decoder = new DecodingEngine();
  private readonly tpAssignment = new TpAssignmentService();
  private readonly tp = new TpService(this.tpAssignment);
  private tpBuses: number[] = [];
  private tpRules = new Map<BusName, StoredTpRule[]>();
  /** Keys of the signals decoded so far, for the signal picker; see `signals`. */
  private readonly signalKeys = new Set<string>();
  /** Frame keys whose signals are in `signalKeys`: true for multiplexed messages, whose frames vary. */
  private readonly decodedFrames = new Map<string, boolean>();
  private signalsChanged = 0;
  /** When `signalKeys` last gained a key (ms since epoch), 0 before the first. */
  private signalsChangedAt = 0;
  private readonly channels = new Map<BusName, Channel>();
  private readonly phy = new Map<BusName, PhySettings | undefined>();
  private definitions = new Map<BusName, IDbcDefinition>();
  private readonly batchListeners = new Set<() => void>();
  private readonly scratch: QueryScratch = { timestamps: [], values: [], counts: new Int32Array(0) };
  private opening: Promise<DeviceInfo> | null = null;
  private deviceError: string | null = null;
  private disposed = false;

  constructor(
    readonly url: string,
    deps: SessionDeps
  ) {
    this.api = deps.api;
    this.bridge = deps.bridge;
    this.connection = new ConnectionService(this.bridge as WorkerBridge);
    this.storage = new FullFrameStorageService(STORAGE_FRAMES, STORAGE_BYTES, this.connection.connectedBuses);
    this.filtered = new FiltFrameStorageService(
      this.storage,
      this.watchedKeys,
      signal(true),
      this.connection,
      STORAGE_FRAMES,
      this.evictions
    );
    this.bridge.init(url, BATCH_INTERVAL_MS);
    this.bridge.onBatch((frames) => this.ingest(frames));
    // Registered after ConnectionService's own listener, so connectedBuses is already updated.
    this.bridge.onBusClosed((bus) => this.onBusClosed(bus));
  }

  /** Set the DBC files and PHY settings per channel; reopens open channels whose PHY changed. */
  configure(catalog: SessionCatalog, phy: Map<BusName, PhySettings | undefined>): void {
    const { definitions } = catalog;
    if (catalog.tpRules !== this.tpRules) {
      this.tpRules = catalog.tpRules;
      this.applyTpRules();
    }
    for (const bus of new Set<BusName>([...this.definitions.keys(), ...definitions.keys()])) {
      const definition = definitions.get(bus) ?? null;
      if (definition !== (this.definitions.get(bus) ?? null)) {
        this.decoder.setDefinition(bus, definition);
        this.forgetSignals(bus);
      }
    }
    this.definitions = new Map(definitions);
    this.phy.clear();
    for (const [bus, settings] of phy) {
      this.phy.set(bus, settings);
    }
    for (const [bus, channel] of this.channels) {
      if (channel.status === 'connected' && channel.appliedPhy !== phyKey(this.phy.get(bus))) {
        void this.reopen(bus);
      }
    }
  }

  /** A panel needs `bus`: opens it unless it is already open. */
  acquire(bus: BusName): void {
    const channel = this.channel(bus);
    channel.refs++;
    if (channel.refs === 1 && channel.timer) {
      // Pending close (or retry) is superseded.
      clearTimeout(channel.timer);
      channel.timer = null;
    }
    if (channel.status === 'idle' && !channel.timer) {
      void this.open(bus);
    }
  }

  /** A panel no longer needs `bus`: closes it after a grace period when no panel uses it. */
  release(bus: BusName): void {
    const channel = this.channels.get(bus);
    if (!channel || channel.refs === 0) {
      return;
    }
    channel.refs--;
    if (channel.refs > 0) {
      return;
    }
    if (channel.timer) {
      clearTimeout(channel.timer);
    }
    channel.timer = setTimeout(() => {
      channel.timer = null;
      if (channel.refs === 0) {
        void this.close(bus);
      }
    }, CLOSE_GRACE_MS);
  }

  /** True while any channel is in use by a panel or still within its close grace period. */
  get inUse(): boolean {
    for (const channel of this.channels.values()) {
      if (channel.refs > 0 || channel.status !== 'idle' || channel.timer) {
        return true;
      }
    }
    return false;
  }

  /** What stops data from flowing on any of `buses`, or null when nothing does. */
  getError(buses: Iterable<BusName>): string | null {
    if (this.deviceError) {
      return this.deviceError;
    }
    for (const bus of buses) {
      const error = this.channels.get(bus)?.error;
      if (error) {
        return error;
      }
    }
    return null;
  }

  /** Called after every frame batch (~10 Hz). Returns a function that stops it. */
  onBatch(listener: () => void): () => void {
    this.batchListeners.add(listener);
    return () => this.batchListeners.delete(listener);
  }

  /**
   * Keys of the signals decoded since the session opened (one per signal and frame key, so a
   * J1939 message from two source addresses gives two keys), with a counter that changes with them
   * and the time (ms since epoch) a key was last added.
   */
  get signals(): { keys: ReadonlySet<string>; version: number; changedAt: number } {
    return { keys: this.signalKeys, version: this.signalsChanged, changedAt: this.signalsChangedAt };
  }

  /**
   * Keep the messages of the signal `keys` in the filtered store, so their queries read it.
   * Adding a message copies its frames from the full store (scrolling back still works).
   * Returns a function that stops watching.
   */
  watch(keys: string[]): () => void {
    const frameKeys = [...new Set(keys.map(frameKeyOf).filter((k): k is string => k !== null))];
    let added = false;
    for (const key of frameKeys) {
      const users = this.watched.get(key) ?? 0;
      added ||= users === 0;
      this.watched.set(key, users + 1);
    }
    if (added) {
      this.watchedKeys.value = new Set(this.watched.keys());
    }
    let stopped = false;
    return () => {
      if (stopped) {
        return;
      }
      stopped = true;
      let removed = false;
      for (const key of frameKeys) {
        const users = (this.watched.get(key) ?? 1) - 1;
        if (users > 0) {
          this.watched.set(key, users);
        } else {
          this.watched.delete(key);
          removed = true;
        }
      }
      if (removed && !this.disposed) {
        this.watchedKeys.value = new Set(this.watched.keys());
      }
    };
  }

  /**
   * Decoded values of the signal `keys` between two epochs (seconds), downsampled; times in ms.
   * Reads the filtered store when it holds all of them (see `watch`), else every frame.
   */
  query(keys: string[], fromEpoch: number, toEpoch: number, maxPoints: number): Map<string, SignalQueryResult> {
    const watched = keys.every((key) => {
      const frameKey = frameKeyOf(key);
      return frameKey !== null && this.watched.has(frameKey);
    });
    return querySignals(watched ? this.filtered : this.storage, keys, fromEpoch, toEpoch, maxPoints, {
      scratch: this.scratch,
      epochToMs: true,
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const channel of this.channels.values()) {
      channel.token++;
      if (channel.timer) {
        clearTimeout(channel.timer);
      }
    }
    this.batchListeners.clear();
    this.filtered.dispose();
    this.tp.dispose();
    this.bridge.terminate();
  }

  /** Push the DBC-derived TP rules to the reassembler of each device channel. */
  private applyTpRules(): void {
    for (const n of this.tpBuses) {
      const bus = `CAN${n}` as BusName;
      const rules = this.tpRules.get(bus) ?? [];
      const assignment = this.tpAssignment.getAssignment(bus)!;
      assignment.setRules(rules);
      assignment.setEnabled(rules.length > 0);
    }
  }

  private channel(bus: BusName): Channel {
    let channel = this.channels.get(bus);
    if (!channel) {
      channel = { refs: 0, status: 'idle', error: null, attempt: 0, token: 0, timer: null, appliedPhy: null };
      this.channels.set(bus, channel);
    }
    return channel;
  }

  private async open(bus: BusName): Promise<void> {
    const channel = this.channel(bus);
    const token = ++channel.token;
    const stale = () => this.disposed || channel.token !== token;
    channel.status = 'connecting';
    const n = channelNumber(bus);
    try {
      const info = await this.openDevice();
      if (stale()) {
        return;
      }
      if (!info.channels.includes(n)) {
        throw new SessionError(`${bus} does not exist on this device (it has ${info.channels.length} channels).`);
      }
      const status = await this.api.apiCanChannelGet({ channel: n });
      if (status.state !== 'stopped') {
        throw new SessionError(
          `${bus} is in use by another app or browser tab (e.g. webCAN), or still closing. Retrying until it is free.`
        );
      }
      const phy = this.phy.get(bus);
      if (phy) {
        await this.applyPhy(n, phy);
      }
      if (stale()) {
        return;
      }
      await this.connection.connectBus(bus);
      if (stale()) {
        // Released or disposed while connecting: close what was just opened.
        if (!this.disposed) {
          await this.closeSocket(bus);
        }
        return;
      }
      channel.status = 'connected';
      channel.appliedPhy = phyKey(phy);
      channel.error = null;
      channel.attempt = 0;
    } catch (e) {
      if (stale()) {
        return;
      }
      channel.status = 'idle';
      channel.error = await describeError(e, bus, this.url);
      this.scheduleRetry(bus);
    }
  }

  private async close(bus: BusName): Promise<void> {
    const channel = this.channel(bus);
    channel.token++;
    channel.error = null;
    channel.attempt = 0;
    if (channel.status !== 'idle') {
      channel.status = 'idle';
      await this.closeSocket(bus);
    }
  }

  private async reopen(bus: BusName): Promise<void> {
    await this.close(bus);
    if (this.channel(bus).refs > 0) {
      await this.open(bus);
    }
  }

  private async closeSocket(bus: BusName): Promise<void> {
    try {
      await this.connection.disconnectBus(bus);
    } catch {
      // The close handshake stalled: make the device drop the socket and its queued frames.
      await this.api.apiCanChannelWsDelete({ channel: channelNumber(bus) }).catch(() => undefined);
    }
  }

  private scheduleRetry(bus: BusName): void {
    const channel = this.channel(bus);
    if (channel.refs === 0 || this.disposed) {
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(channel.attempt, RETRY_DELAYS_MS.length - 1)];
    channel.attempt++;
    channel.timer = setTimeout(() => {
      channel.timer = null;
      if (channel.refs > 0 && channel.status === 'idle') {
        void this.open(bus);
      }
    }, delay);
  }

  private onBusClosed(bus: BusName): void {
    const channel = this.channels.get(bus);
    if (!channel || channel.status !== 'connected') {
      return;
    }
    channel.token++;
    channel.status = 'idle';
    channel.error = `${bus}: connection lost. Reconnectingâ€¦`;
    if (this.connection.connectedBuses.value.size === 0) {
      // Every stream dropped, e.g. the device restarted: check the device (and its clock) again.
      this.opening = null;
    }
    this.scheduleRetry(bus);
  }

  /** Version check, device info and channels, clock sync; shared by all channels, retried after a failure. */
  private openDevice(): Promise<DeviceInfo> {
    if (!this.opening) {
      this.opening = this.readDevice().then(
        (info) => {
          this.deviceError = null;
          return info;
        },
        async (e) => {
          this.opening = null;
          this.deviceError = await describeError(e, null, this.url);
          throw e;
        }
      );
    }
    return this.opening;
  }

  private async readDevice(): Promise<DeviceInfo> {
    const apiVersion = await this.api.apiVersionGet();
    if (apiVersion !== API_VERSION) {
      throw new SessionError(
        `The device's API version is ${apiVersion}, but this plugin supports ${API_VERSION}. Update the CANsub firmware or the plugin.`
      );
    }
    const info = await this.api.apiInfoGet();
    const channels = await this.api.apiCanGet();
    this.connection.setAvailableChannels(channels);
    if (channels.join() !== this.tpBuses.join()) {
      this.tpBuses = channels;
      this.tpAssignment.initBuses(channels);
      this.applyTpRules();
    }
    if (this.connection.connectedBuses.value.size === 0) {
      await this.syncClock(channels);
    }
    return { id: info.id.toUpperCase(), fwVer: info.fwVer, apiVersion, channels };
  }

  /**
   * Set the device clock to this PC's clock when they differ by more than 0.5 s. Skipped when
   * PTP sets the clock, and when another client streams: changing the time under a running
   * stream breaks the time order of its frames.
   */
  private async syncClock(channels: number[]): Promise<void> {
    const ptp = await this.api.apiTimePtpGet().catch(() => null);
    if (ptp && ptp.master !== null && ptp.state !== 'disabled') {
      return;
    }
    for (const n of channels) {
      if ((await this.api.apiCanChannelGet({ channel: n })).state !== 'stopped') {
        return;
      }
    }
    const deviceTime = (await this.api.apiTimeGet()).utc;
    if (isNaN(deviceTime.getTime()) || Math.abs(deviceTime.getTime() - Date.now()) <= TIME_SYNC_THRESHOLD_MS) {
      return;
    }
    await this.api.apiTimePut({ time: { utc: new Date(), ratePpb: 0 } });
  }

  private async applyPhy(channel: number, settings: PhySettings): Promise<void> {
    const resolved = resolvePhySelection(settings);
    const timing = getTiming(resolved.nominalBitrate, resolved.dataBitrate, resolved.samplePoint);
    if (!timing) {
      throw new SessionError(
        `CAN${channel}: no bit timing for the configured bit rates. Check the data source settings.`
      );
    }
    // The device takes the whole PHY object; TX acks stay on as in webCAN.
    await this.api.apiCanChannelPhyPut({
      channel,
      phy: {
        listenOnly: settings.listenOnly,
        autoReset: true,
        errorFrames: false,
        txAckFrames: true,
        timing: timing.timing,
        timingData: timing.timingData,
      },
    });
  }

  // Same per-frame order as webCAN: TP, decode, store, then the reassembled frame (decoded and
  // stored after its last carrier). Carriers of a TP message are not decoded themselves.
  private ingest(frames: CanFrame[]): void {
    for (const frame of frames) {
      this.storage.assignId(frame);
      const tp = this.tp.processFrame(frame);
      if (tp.kind === 'passthrough') {
        this.decoder.decodeFrame(frame);
      }
      this.store(frame);
      if (tp.kind === 'assembled') {
        this.decoder.decodeFrame(tp.synthetic);
        this.store(tp.synthetic);
      }
    }
    const last = frames[frames.length - 1];
    if (last) {
      this.storage.recordArrival(last.epoch);
      this.storage.enforceBatchCapacity(last);
      this.evictions.value++;
    }
    for (const listener of this.batchListeners) {
      listener();
    }
  }

  private store(frame: CanFrame): void {
    this.storage.addFrame(frame);
    this.filtered.handleNewFrame(frame);
    if (frame.hasDecodedSignals()) {
      const multiplexed = this.decodedFrames.get(frame.key);
      if (multiplexed !== false) {
        this.registerSignals(frame, multiplexed === undefined);
      }
    }
  }

  /** Add the signals of `frame` to `signalKeys`: once per frame key, or per frame for multiplexed messages. */
  private registerSignals(frame: CanFrame, first: boolean): void {
    if (first) {
      const message = this.definitions.get(frame.bus as BusName)?.getMessageInfo(frame.arbitration_id, frame.ide);
      this.decodedFrames.set(frame.key, message?.isMultiplexed ?? false);
    }
    for (const key of frame.getSignalKeys()) {
      // Frames no DBC message matches carry the SDK's UNMATCHED placeholder key (`<frame key>_`,
      // no signal name, no values). webCAN leaves these out of its signal picker too.
      if (key.endsWith('_')) {
        continue;
      }
      if (!this.signalKeys.has(key)) {
        this.signalKeys.add(key);
        this.signalsChanged++;
        this.signalsChangedAt = Date.now();
      }
    }
  }

  /** Drop the listed signals of `bus`, e.g. when its DBC files change; frames that arrive list them again. */
  private forgetSignals(bus: BusName): void {
    const prefix = `${bus}_`;
    for (const key of this.decodedFrames.keys()) {
      if (key.startsWith(prefix)) {
        this.decodedFrames.delete(key);
      }
    }
    for (const key of this.signalKeys) {
      if (key.startsWith(prefix)) {
        this.signalKeys.delete(key);
      }
    }
    this.signalsChanged++;
  }
}

const frameKeys = new Map<string, string | null>();

/** The frame key of a signal key (the key without the signal name), or null for an invalid key. */
function frameKeyOf(key: string): string | null {
  let frameKey = frameKeys.get(key);
  if (frameKey === undefined) {
    frameKey = parseSignalId(key)?.frameKey ?? null;
    if (frameKeys.size > 10_000) {
      frameKeys.clear();
    }
    frameKeys.set(key, frameKey);
  }
  return frameKey;
}

function phyKey(phy: PhySettings | undefined): string | null {
  return phy ? JSON.stringify([phy.nominalBitrate, phy.dataBitrate, phy.samplePoint, phy.listenOnly]) : null;
}

/** A message for the panel: what went wrong and what the user can do about it. */
export async function describeError(e: unknown, bus: BusName | null, url: string): Promise<string> {
  const prefix = bus ? `${bus}: ` : '';
  if (e instanceof SessionError) {
    return e.message;
  }
  if (e instanceof FetchError || (e instanceof TypeError && /fetch/i.test(e.message))) {
    return (
      `Cannot reach the CANsub at ${url}. Check that it is connected, then open ${url} in a new browser tab ` +
      `and accept its certificate (or install the CANsub root certificate).`
    );
  }
  if (e instanceof ResponseError) {
    const body = await e.response.text().catch(() => '');
    return `${prefix}the device answered HTTP ${e.response.status}${body ? `: ${body}` : ''}.`;
  }
  const message = e instanceof Error ? e.message : String(e);
  return `${prefix}${message}`;
}
