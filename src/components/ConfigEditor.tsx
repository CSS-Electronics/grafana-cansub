/* eslint-disable @typescript-eslint/no-deprecated -- Select is deprecated in favour of Combobox but works in every supported Grafana version. */
import React, { ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  FieldSet,
  IconButton,
  InlineField,
  InlineFieldRow,
  InlineSwitch,
  Input,
  LinkButton,
  Select,
} from '@grafana/ui';
import type { DataSourcePluginOptionsEditorProps, SelectableValue } from '@grafana/data';
import {
  createApiClient,
  findConfigByTiming,
  formatBitrate,
  formatSamplePoint,
  getNominalBitrates,
  resolvePhySelection,
} from '@csselectronics/rest-client';
import { buildCatalog, findConflict } from '../dbc';
import { normalizeDeviceUrl } from '../deviceUrl';
import { describeError } from '../device/session';
import {
  DEFAULT_CHANNEL_COUNT,
  busNames,
  channelNumber,
  type BusName,
  type CansubOptions,
  type ChannelSettings,
  type DbcFile,
  type PhySettings,
} from '../types';

type Props = DataSourcePluginOptionsEditorProps<CansubOptions>;

/** DBC files beyond this total size slow down every Grafana page load (settings go to every viewer). */
const DBC_SIZE_WARNING_BYTES = 2_000_000;
const DEFAULT_SAMPLE_POINT = 87.5;
const KEEP_DEVICE_PHY = 0;
/** Wait this long after the Device URL stops changing before reading the device. */
const AUTO_READ_DELAY_MS = 800;

export function ConfigEditor({ options, onOptionsChange }: Props) {
  const { jsonData } = options;
  const buses = busNames(jsonData.channelCount ?? DEFAULT_CHANNEL_COUNT);
  const catalog = useMemo(() => buildCatalog(jsonData), [jsonData]);
  const url = normalizeDeviceUrl(jsonData.deviceUrl);
  const [readState, setReadState] = useState<{ busy: boolean; error: string | null; message: string | null }>({
    busy: false,
    error: null,
    message: null,
  });

  const dbcBytes = buses.reduce(
    (sum, bus) => sum + (jsonData.channels?.[bus]?.dbcs ?? []).reduce((s, f) => s + f.content.length, 0),
    0
  );

  const update = (patch: Partial<CansubOptions>) =>
    onOptionsChange({ ...options, jsonData: { ...jsonData, ...patch } });

  const updateChannel = (bus: BusName, patch: Partial<ChannelSettings>) => {
    const current = jsonData.channels?.[bus] ?? { dbcs: [] };
    update({ channels: { ...jsonData.channels, [bus]: { ...current, ...patch } } });
  };

  // The read below finishes after later edits: always merge into the latest settings.
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  /**
   * Reads the channels and their PHY settings from the device, as webCAN does on connecting.
   * `auto` (after the Device URL is entered) fills in only channels without explicit settings
   * and stays quiet on errors: the URL may be incomplete or the certificate not accepted yet.
   */
  const readFromDevice = async (auto: boolean) => {
    const target = normalizeDeviceUrl(latest.current.jsonData.deviceUrl);
    if (!target) {
      return;
    }
    setReadState({ busy: true, error: null, message: null });
    const api = createApiClient(target);
    try {
      const info = await api.apiInfoGet();
      const numbers = await api.apiCanGet();
      const phys = new Map<BusName, Awaited<ReturnType<typeof api.apiCanChannelPhyGet>>>();
      for (const n of numbers) {
        phys.set(`CAN${n}` as BusName, await api.apiCanChannelPhyGet({ channel: n }));
      }
      const now = latest.current;
      if (normalizeDeviceUrl(now.jsonData.deviceUrl) !== target) {
        setReadState({ busy: false, error: null, message: null });
        return;
      }
      const channels = { ...now.jsonData.channels };
      const unknown: string[] = [];
      for (const [bus, phy] of phys) {
        if (auto && channels[bus]?.phy) {
          continue;
        }
        const config = findConfigByTiming(phy.timing, phy.timingData);
        if (!config) {
          unknown.push(bus);
          continue;
        }
        channels[bus] = {
          dbcs: channels[bus]?.dbcs ?? [],
          phy: {
            nominalBitrate: config.nominalBitrate,
            dataBitrate: config.dataBitrate,
            samplePoint: config.samplingPoint,
            listenOnly: phy.listenOnly,
          },
        };
      }
      onOptionsChange({ ...now, jsonData: { ...now.jsonData, channelCount: numbers.length, channels } });
      const note =
        unknown.length > 0
          ? ` ${unknown.join(', ')} use a bit timing outside the CANsub table and were left unchanged.`
          : '';
      setReadState({
        busy: false,
        error: null,
        message: `Read ${numbers.length} channels from CANsub ${info.id.toUpperCase()}. Save to keep them.${note}`,
      });
    } catch (e) {
      setReadState({ busy: false, error: auto ? null : await describeError(e, null, target), message: null });
    }
  };

  // A new data source reads the device once its URL is entered. channelCount marks a device read.
  const unread = jsonData.channelCount === undefined;
  useEffect(() => {
    if (!url || !unread) {
      return;
    }
    const timer = setTimeout(() => void readFromDevice(true), AUTO_READ_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readFromDevice reads the latest settings itself.
  }, [url, unread]);

  return (
    <>
      <FieldSet label="Device">
        <InlineFieldRow>
          <InlineField
            label="Device URL"
            labelWidth={20}
            tooltip="USB: [DEVICE-ID]-usb.local, Ethernet: [DEVICE-ID]-eth.local, as shown on the CANsub display. Queries can override it, e.g. with a $device variable."
          >
            <Input
              id="config-device-url"
              width={40}
              value={jsonData.deviceUrl ?? ''}
              placeholder="2c08fbb4-usb.local"
              onChange={(e: ChangeEvent<HTMLInputElement>) => update({ deviceUrl: e.target.value })}
            />
          </InlineField>
          <div style={{ display: 'flex', gap: 8, marginLeft: 4 }}>
            <LinkButton
              variant="secondary"
              icon="external-link-alt"
              href={url ?? undefined}
              target="_blank"
              rel="noreferrer"
              disabled={!url}
              tooltip="Open the device in a new tab to accept its certificate (needed once per browser unless the CANsub root certificate is installed)"
            >
              Open device
            </LinkButton>
            <Button
              variant="secondary"
              icon="sync"
              disabled={!url || readState.busy}
              onClick={() => void readFromDevice(false)}
            >
              Read from device
            </Button>
          </div>
        </InlineFieldRow>
        {readState.message && (
          <Alert severity="success" title="Device settings read" style={{ marginTop: 8 }}>
            {readState.message}
          </Alert>
        )}
        {readState.error && (
          <Alert severity="error" title="Could not read the device" style={{ marginTop: 8 }}>
            {readState.error}
          </Alert>
        )}
        <p style={{ opacity: 0.75, maxWidth: 720, marginTop: 8 }}>
          The connection runs from each viewer&apos;s browser, so the CANsub must be connected to that PC (USB) or
          reachable on its network (Ethernet).
        </p>
      </FieldSet>

      {buses.map((bus) => (
        <ChannelEditor
          key={bus}
          bus={bus}
          settings={jsonData.channels?.[bus] ?? { dbcs: [] }}
          counts={catalog.counts.get(bus)}
          errors={catalog.errors.filter((e) => e.bus === bus)}
          onChange={(patch) => updateChannel(bus, patch)}
        />
      ))}

      {dbcBytes > DBC_SIZE_WARNING_BYTES && (
        <Alert severity="warning" title="Large DBC files">
          The DBC files total {(dbcBytes / 1e6).toFixed(1)} MB. Grafana sends data source settings to every viewer on
          every page load, so large files slow Grafana down. Keep only the messages you need in the DBC files.
        </Alert>
      )}
    </>
  );
}

interface ChannelEditorProps {
  bus: BusName;
  settings: ChannelSettings;
  counts: { messages: number; signals: number } | undefined;
  errors: Array<{ file: string; message: string }>;
  onChange: (patch: Partial<ChannelSettings>) => void;
}

function ChannelEditor({ bus, settings, counts, errors, onChange }: ChannelEditorProps) {
  const phy = settings.phy;
  const resolved = phy ? resolvePhySelection(phy) : null;

  const setPhy = (next: PhySettings | undefined) => {
    if (!next) {
      onChange({ phy: undefined });
      return;
    }
    const snapped = resolvePhySelection(next);
    onChange({
      phy: {
        nominalBitrate: snapped.nominalBitrate,
        dataBitrate: snapped.dataBitrate,
        samplePoint: snapped.samplePoint,
        listenOnly: next.listenOnly,
      },
    });
  };

  const nominalOptions: Array<SelectableValue<number>> = [
    { label: 'Keep device setting', value: KEEP_DEVICE_PHY, description: 'Do not change the PHY settings' },
    ...getNominalBitrates().map((b) => ({ label: formatBitrate(b), value: b })),
  ];

  return (
    <FieldSet label={`Channel ${channelNumber(bus)} (${bus})`}>
      <InlineFieldRow style={{ marginBottom: 12 }}>
        <InlineField
          label="Nominal"
          labelWidth={20}
          tooltip="Nominal bit rate, applied each time the plugin opens the channel. Keep device setting leaves the PHY as the device has it (e.g. set in webCAN); the CANsub resets it at power-up."
        >
          <Select
            inputId={`config-bitrate-${bus}`}
            width={24}
            options={nominalOptions}
            value={phy?.nominalBitrate ?? KEEP_DEVICE_PHY}
            onChange={(v) =>
              setPhy(
                v.value
                  ? {
                      nominalBitrate: v.value,
                      dataBitrate: phy?.dataBitrate ?? v.value,
                      samplePoint: phy?.samplePoint ?? DEFAULT_SAMPLE_POINT,
                      listenOnly: phy?.listenOnly ?? false,
                    }
                  : undefined
              )
            }
          />
        </InlineField>
        {phy && resolved && (
          <>
            <InlineField label="Data" labelWidth={8} tooltip="Data bit rate of CAN FD frames">
              <Select
                inputId={`config-data-bitrate-${bus}`}
                width={16}
                options={resolved.options.dataBitrates.map((b) => ({ label: formatBitrate(b), value: b }))}
                value={resolved.dataBitrate}
                onChange={(v) => setPhy({ ...phy, dataBitrate: v.value! })}
              />
            </InlineField>
            <InlineField label="Sample Point" labelWidth={14}>
              <Select
                inputId={`config-sample-point-${bus}`}
                width={12}
                options={resolved.options.samplePoints.map((s) => ({ label: formatSamplePoint(s), value: s }))}
                value={resolved.samplePoint}
                onChange={(v) => setPhy({ ...phy, samplePoint: v.value! })}
              />
            </InlineField>
            <InlineField label="Listen Only" tooltip="Receive without acknowledging frames or transmitting">
              <InlineSwitch
                id={`config-listen-only-${bus}`}
                value={phy.listenOnly}
                onChange={(e) => setPhy({ ...phy, listenOnly: e.currentTarget.checked })}
              />
            </InlineField>
          </>
        )}
      </InlineFieldRow>
      <DbcFiles
        bus={bus}
        files={settings.dbcs}
        counts={counts}
        errors={errors}
        onChange={(dbcs) => onChange({ dbcs })}
      />
    </FieldSet>
  );
}

interface DbcFilesProps {
  bus: BusName;
  files: DbcFile[];
  counts: { messages: number; signals: number } | undefined;
  errors: Array<{ file: string; message: string }>;
  onChange: (files: DbcFile[]) => void;
}

function DbcFiles({ bus, files, counts, errors, onChange }: DbcFilesProps) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    setError(null);
    const dbc: DbcFile = { name: file.name, content: await file.text() };
    try {
      const conflict = findConflict(files, dbc);
      if (conflict) {
        setError(conflict);
        return;
      }
    } catch (e) {
      setError(`Could not read ${file.name}: ${e instanceof Error ? e.message : e}`);
      return;
    }
    onChange([...files, dbc]);
  };

  return (
    <>
      <InlineFieldRow>
        <InlineField
          label="DBC files"
          labelWidth={20}
          tooltip="Decode this channel's frames. Messages must not be defined in two files."
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, flexWrap: 'wrap' }}>
            {files.length === 0 && <span style={{ opacity: 0.6 }}>none</span>}
            {files.map((f) => (
              <span key={f.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {f.name}
                <IconButton
                  name="times"
                  size="sm"
                  tooltip={`Remove ${f.name}`}
                  onClick={() => onChange(files.filter((x) => x.name !== f.name))}
                />
              </span>
            ))}
            {counts && (
              <span style={{ opacity: 0.6 }}>
                ({counts.messages} messages, {counts.signals} signals)
              </span>
            )}
            <Button variant="secondary" icon="plus" onClick={() => input.current?.click()}>
              Add DBC
            </Button>
          </div>
        </InlineField>
        <input
          ref={input}
          type="file"
          accept=".dbc,.DBC"
          style={{ display: 'none' }}
          aria-label={`Add DBC file to ${bus}`}
          onChange={onFile}
        />
      </InlineFieldRow>
      {error && (
        <Alert severity="warning" title={`Cannot add the DBC file to ${bus}`}>
          {error}
        </Alert>
      )}
      {errors.map((e) => (
        <Alert key={e.file} severity="error" title={`${bus}: ${e.file} does not parse`}>
          {e.message}
        </Alert>
      ))}
    </>
  );
}
