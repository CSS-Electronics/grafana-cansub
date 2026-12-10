import type { DataSourceJsonData } from '@grafana/data';
import type { DataQuery } from '@grafana/schema';
import type { CanBusName } from '@csselectronics/websocket-client';

/** Bus names, `CAN1`..`CAN4`; a CANsub.2 has CAN1 and CAN2. */
export type BusName = CanBusName;

/** A DBC file stored in the data source settings. */
export interface DbcFile {
  name: string;
  content: string;
}

/** PHY settings the plugin applies before it opens a channel. */
export interface PhySettings {
  nominalBitrate: number;
  /** CAN FD data-phase bit rate; classical CAN frames ignore it. */
  dataBitrate: number;
  /** Sample point in percent, e.g. 87.5 */
  samplePoint: number;
  listenOnly: boolean;
}

export interface ChannelSettings {
  /** Absent: the plugin leaves the device's PHY as it is. */
  phy?: PhySettings;
  /** DBC files that decode this channel, in priority order. */
  dbcs: DbcFile[];
}

/** Data source settings (stored in Grafana and sent to every viewer's browser). */
export interface CansubOptions extends DataSourceJsonData {
  /** Device endpoint, e.g. `2c08fbb4-usb.local` or `https://2c08fbb4-eth.local`. */
  deviceUrl?: string;
  /** Number of CAN channels, read from the device (2 or 4). */
  channelCount?: number;
  channels?: Partial<Record<BusName, ChannelSettings>>;
}

export interface CansubQuery extends DataQuery {
  /** Overrides the data source's device URL; supports template variables such as `$device`. */
  deviceUrl?: string;
  /** Full signal key: `<bus>_<decimal id>_IDE<n>_DIR<n>_RTR<n>_TP<n>_<signal name>` */
  signalKey?: string;
  /** Legend name; defaults to the signal name. */
  alias?: string;
}

export const DEFAULT_CHANNEL_COUNT = 4;

export function busNames(count: number): BusName[] {
  return Array.from({ length: Math.min(count, 4) }, (_, i) => `CAN${i + 1}` as BusName);
}

export function channelNumber(bus: BusName): number {
  return Number(bus.slice(3));
}
