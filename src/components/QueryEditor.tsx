/* eslint-disable @typescript-eslint/no-deprecated -- Select is deprecated in favour of Combobox but works in every supported Grafana version. */
import React, { ChangeEvent, useEffect, useMemo, useState } from 'react';
import { InlineField, InlineFieldRow, Input, Select } from '@grafana/ui';
import type { QueryEditorProps, SelectableValue } from '@grafana/data';
import { parseSignalId } from '@csselectronics/can-decode/utils/SignalIdParser';
import { compareItemKeys } from '@csselectronics/can-pipeline/utils/compareItemKeys';
import type { DataSource } from '../datasource';
import { describeSignal, signalLabel, type DbcCatalog } from '../dbc';
import type { CansubOptions, CansubQuery } from '../types';

type Props = QueryEditorProps<DataSource, CansubQuery, CansubOptions>;

interface Picker {
  options: Array<SelectableValue<string>>;
  /** Why no signals are listed, when nothing streams. */
  error: string | null;
}

/**
 * As in webCAN, the signal picker lists the signals decoded on the bus while the editor is
 * open (it opens every channel with DBC files). A signal key can also be pasted, e.g. one
 * from webCAN or from a channel that is not connected.
 */
export function QueryEditor({ query, onChange, onRunQuery, datasource }: Props) {
  const catalog = useMemo(() => datasource.getCatalog(), [datasource]);
  const [picker, setPicker] = useState<Picker>({ options: [], error: null });
  const deviceUrl = query.deviceUrl;

  useEffect(
    () =>
      datasource.browse({ refId: '', deviceUrl }, (session, buses) =>
        setPicker({ options: signalOptions(catalog, session.signals.keys), error: session.getError(buses) })
      ),
    [datasource, catalog, deviceUrl]
  );

  const selected = query.signalKey ? optionOf(catalog, query.signalKey) : null;
  const select = (key: string | undefined) => {
    onChange({ ...query, signalKey: key });
    onRunQuery();
  };

  return (
    <InlineFieldRow>
      <InlineField
        label="Signal"
        labelWidth={10}
        tooltip="Signals decoded on the bus while this editor is open. Paste a signal key (e.g. from webCAN) to pick one that is not on the bus now, or enter a variable such as $signal (all its values are shown)."
      >
        <Select
          inputId={`query-signal-${query.refId}`}
          width={64}
          options={picker.options}
          value={selected}
          isSearchable
          isClearable
          allowCustomValue
          filterOption={matchesTerms}
          isValidNewOption={(input) => isSignalKey(input) || isVariable(input)}
          formatCreateLabel={(input) => `Use ${isVariable(input) ? 'variable' : 'key'} ${input.trim()}`}
          onCreateOption={(input) => select(input.trim())}
          placeholder="Select a signal"
          noOptionsMessage={
            picker.error ?? 'No signals on the bus yet. Check that the device streams, or paste a signal key.'
          }
          onChange={(v) => select(v?.value ?? undefined)}
        />
      </InlineField>
      <InlineField label="Alias" labelWidth={8} tooltip="Legend name (default: the signal name)">
        <Input
          id={`query-alias-${query.refId}`}
          width={20}
          value={query.alias ?? ''}
          onChange={(e: ChangeEvent<HTMLInputElement>) => onChange({ ...query, alias: e.target.value })}
          onBlur={onRunQuery}
        />
      </InlineField>
      <InlineField
        label="Device"
        labelWidth={10}
        tooltip="Overrides the data source's device URL. Supports variables, e.g. $device"
      >
        <Input
          id={`query-device-${query.refId}`}
          width={28}
          value={query.deviceUrl ?? ''}
          placeholder="data source default"
          onChange={(e: ChangeEvent<HTMLInputElement>) => onChange({ ...query, deviceUrl: e.target.value })}
          onBlur={onRunQuery}
        />
      </InlineField>
    </InlineFieldRow>
  );
}

function isVariable(input: string): boolean {
  return /^\$\{?\w+/.test(input.trim());
}

function isSignalKey(input: string): boolean {
  return !!parseSignalId(input.trim())?.signalName;
}

function optionOf(catalog: DbcCatalog, key: string): SelectableValue<string> {
  const info = describeSignal(catalog, key);
  return { value: key, label: info ? signalLabel(info) : key };
}

function signalOptions(catalog: DbcCatalog, keys: ReadonlySet<string>): Array<SelectableValue<string>> {
  return [...keys].sort(compareItemKeys).map((key) => optionOf(catalog, key));
}

/** Every whitespace-separated term occurs in the label or the key, as in webCAN's picker. */
function matchesTerms(option: SelectableValue<string>, search: string): boolean {
  const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${option.label ?? ''} ${option.value ?? ''}`.toLowerCase();
  return terms.every((t) => text.includes(t));
}
