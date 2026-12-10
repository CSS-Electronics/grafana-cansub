---
name: create-grafana-cansub-dashboards
description: Build Grafana CANsub dashboards for CSS Electronics CANsub CAN interfaces, using the CANsub data source plugin (grafana-cansub). Use when the user asks to create, design or change a Grafana (CANsub) dashboard or its panels (stats, gauges, time series, bars, histograms, state timelines, images) for live CANsub data. Works from the user's CANsub data source in Grafana (its DBC files) and a raw trace CSV; finds the exact signal keys, builds the dashboard from the plugin's template, validates it and deploys it to Grafana.
---

# Create Grafana CANsub dashboards

Paths are relative to this skill's folder:

- `scripts/grafana_dashboard_tool.py`: lists data sources and signal keys, builds, validates,
  shows and deploys dashboards (`pip install cantools python-can-cansub pillow`)
- `assets/template.json`: the plugin's template dashboard; every dashboard starts from it

Keep helper files in a temporary folder; give the user only the result.

## 1. Inputs

1. **Grafana access**: `GRAFANA_URL` (e.g. `http://localhost:3000`) and `GRAFANA_TOKEN`, a service
   account token with the Admin role (reading a data source's DBC files needs it), or
   `GRAFANA_USER` and `GRAFANA_PASSWORD`. Ask the user to set these environment variables; never
   print, log or store them.
2. **The CANsub data source** the dashboard will use: in Grafana, the user adds one data source per
   CANsub and adds the DBC files to the channels that carry the data. The dashboard decodes with
   these DBC files, so the tool reads them from Grafana; do not ask for DBC files or a data source
   name. The tool uses the only CANsub data source, or with several Grafana's default one (as the
   template dashboard does), and names it; tell the user which one you used. Pass
   `--datasource <uid>` only when the user names another CANsub or data source:
   `python scripts/grafana_dashboard_tool.py datasources` lists them with their DBC files.
3. **A raw trace CSV** recorded on that bus: exported from webCAN's Trace view in raw mode, or logged
   with python-can-cansub (same format).

Also look for an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`) in the working folder and next to
the trace, e.g. of the vehicle or machine. The user need not mention it: if there is one, use it top
left (section 6) unless the user declines. If there is none, mention once that the user can add one
or ask you to find one online; do not wait for it.

## 2. Find the signal keys

Panels reference signals by key, never by name alone:

```
CAN<channel>_<decimal CAN ID>_IDE<0|1>_DIR<0|1>_RTR0_TP<0|1>_<SignalName>
```

The ID is the frame ID as it appears on the bus (for J1939, with the source address). Do not derive
keys by hand. Run:

```
python scripts/grafana_dashboard_tool.py signals trace.csv --dedupe
```

It decodes the trace with the data source's DBC files, as the plugin does, and prints each signal
that changes, with its key, unit, observed min/max/last, `status` and, for signals with a DBC value
table, the observed `states`.

- Build the dashboard from these changing signals. Many signals that never change are protocol
  "not available" codes, which the tool cannot tell from real constants. Checksums, counters,
  multiplexer selectors and protocol fields (length, service) are hidden.
- With many signals (a vehicle bus lists hundreds), pick the 10 to 20 a user of this machine
  watches: speed, engine or motor, energy (fuel, state of charge, voltage, current), temperatures,
  pressures, gear and lamps.
- `--json -o signals.json` writes the list as JSON, easier to filter than the table.
- Slow values (state of charge, temperatures) are often constant in a short trace. When the user
  names a signal or topic ("focus on the battery"), look further: `--grep <regex> --constant`
  lists matching keys and message names (e.g. `--grep "lamp|gear"`) including constant ones;
  `--all` (instead of `--constant`) also lists `n/a` (no value within the DBC min/max) and
  housekeeping fields.
- `--dedupe` keeps one key per signal when several carry it (a J1939 message from several source
  addresses), preferring real, varying data; `+N` counts the others.
- Messages reassembled from multi-frame transport protocols (ISO-TP, J1939 TP, NMEA 2000 Fast
  Packet) have `TP1` keys and are listed like the others.
- Multiplexed signals (e.g. OBD2 PIDs) have their own signal names. Skip multiplexer selectors and
  protocol fields (length, service bytes).
- If the trace was recorded on another channel than the data source decodes, `--as-bus <n>` reads
  every frame as received on CAN n. The tool notes channels with frames but no DBC files.
- A signal that needs requests (e.g. OBD2) only appears if the trace has the responses.
- J1939 diagnostics (DM1): show the active DTC's SPN as a stat (the DBC value table names it) with
  its FMI, and the warning lamps as state timelines. SPN 0 means no active DTC, so pick keys
  without `--dedupe` from the senders that report one.
- "Not available" values that appear now and then spike a Max, so prefer the last value for them.
  A min or max at the DBC limits (e.g. -40 and 215 °C, or 4.29e6 km) usually means such values:
  skip the signal unless `last` looks real.

## 3. Write a spec and build

Write a compact spec and let `build` produce the Grafana JSON. It starts from the template (the
CANsub, Channel, Message and Signal dropdowns), points every panel at the CANsub dropdown and fills
in Grafana's fields. Do not write Grafana panel JSON by hand.

```json
{
  "title": "J1939 Truck",
  "time": "now-2m",
  "panels": [
    { "type": "image", "file": "truck.png", "grid": [0, 0, 4, 5] },
    {
      "type": "stat",
      "title": "Engine Speed",
      "signals": ["CAN1_217056256_IDE1_DIR0_RTR0_TP0_EngineSpeed"],
      "unit": "rpm",
      "decimals": 0,
      "color": "#3d85c6",
      "grid": [4, 0, 4, 5]
    },
    {
      "type": "timeseries",
      "title": "Speeds",
      "signals": [{ "key": "CAN1_..._WheelBasedVehicleSpeed", "alias": "Vehicle Speed", "color": "#3d85c6" }],
      "unit": "km/h",
      "grid": [4, 5, 12, 8]
    },
    { "type": "dropdowns", "grid": [0, 13, 8, 9], "signals": ["CAN1_..._EngineSpeed"] }
  ]
}
```

```
python scripts/grafana_dashboard_tool.py build spec.json -o dashboard.json
```

- `datasource` (a uid) is optional, as for `signals`.
- `grid` is `[x, y, w, h]` (section 4). `signals` holds keys, or `{key, alias, color}` objects.
  File paths (`file`) are relative to the spec file.
- Panel fields: `title`, `description`, `unit` (the DBC unit from `signals`; the tool maps it to
  Grafana's unit, e.g. `degC` to °C), `decimals`, `min`, `max`, `calc` (`last` default, `avg`, `min`,
  `max`), `unit_id` (a Grafana unit id, instead of `unit`), `color`, `thresholds` (`[[value,
color], ...]`), `base_color` (below the first threshold).
- Types: `stat` (extra: `sparkline`, `states`), `gauge`, `bar`, `timeseries` (extra: `fill`, `legend`),
  `histogram` (extra: `bucket_size`), `state_timeline` (extra: `states` `{"value": "text"}` and
  `colors` `{"value": "#rrggbb"}`; DBC value tables are applied automatically), `image` (`file`),
  and `dropdowns`. `build` rejects fields it does not know.
- `dropdowns` is the template's panel that shows whatever the user picks in the Message and Signal
  dropdowns. Every dashboard has exactly one. Its optional `signals` (1 or 2 keys of one message)
  are preselected when the dashboard opens (the JSON stores keys; the dropdowns show readable
  labels). It is a time series titled `Signals`; `title` renames it.
- `time` is the window shown, ending now (`now-2m` default). The plugin keeps live data in the
  browser tab from when the dashboard opens, so a long window starts mostly empty: use 1 to 2
  minutes for a live overview unless the user asks otherwise. `refresh` stays `5s` (the dropdowns pick up new
  messages at each refresh). If the dashboard also shows other live data sources (e.g. MQTT), set `refresh` to `""` (off): a refresh can restart their streams, and the user clicks Refresh to update the dropdowns. Live sources go in separate panels: '-- Mixed --' does not combine live streams in one panel.
- For a Grafana option the spec does not cover, add `"grafana": {...}` to the panel; it is merged
  into the panel JSON (e.g. `{"options": {"textMode": "value_and_name"}}`).

## 4. Layout

The grid has 24 columns; panels float up when there is space above them.

- `w` is in 24ths of the width (6 = 25 %, 12 = 50 %), `x` + `w` <= 24. `h` is in rows of about
  38 px (30 px plus the gap). Give every panel in a row the same `y`; the next row starts at that
  `y` plus the row's tallest `h`.
- **Aim for one screen**: 24 rows in total fit a 1080p display below the dropdowns; more rows cut
  off the `dropdowns` panel at the bottom. Scroll only when the user asks for more than fits.
- **Fixed places**:
  - The image goes top left, the size of a stat or gauge tile next to it: `x` 0, `y` 0, `w` 4,
    `h` 5 or 6.
  - The `dropdowns` panel goes bottom left and takes about 20 % of the dashboard: `w` 8 to 12,
    `h` 8 to 11, reaching the bottom of the dashboard.
  - Everything else is fixed-signal panels around them.
- Size each panel to its value:
  - **Stat:** `w` 3 to 4, `h` 4 to 6. The number scales to fit, so do not make a stat wider than
    its value needs.
  - **Gauge:** about as wide as tall on screen: `w` 4 with `h` 6 to 8 on a 1080p display (one
    column is about 80 px, one row about 38 px). Gauges in a block share one size.
  - **Time series:** `h` 5 to 10.
  - **Histogram:** `w` 6 to 8, `h` 6 to 8.
  - **Bar:** horizontal bars, `h` 1.5 to 2 per bar, plus 1.
  - **State timeline:** `h` 4 to 5. Stack several at the width of a time series to compare states.
- Keep panels in a row the same `h`, or stack two half-height panels beside one tall panel, so rows
  have no gaps.
- Include at least one time series besides the `dropdowns` panel.
- Cluster panels by type (a block of stats, a block of gauges), and within a block group related
  values (fuel, temperatures, electrical).
- Example (24 rows):

```
y0:  image (x0 w4 h5) | five stats (x4..20, w4 h5)
y5:  time series (x0 w12 h8) | three gauges (x12, 16, 20; w4 h8)
y13: dropdowns (x0 w10 h11) | time series (x10 w14 h6)
y19:                         | bar (x10 w7 h5) | state timeline (x17 w7 h5)
```

## 5. Panels and colors

- **stat** and **gauge** take 1 signal; `calc` reduces the time window (last, avg, min, max). There
  is no difference, sum or unit conversion (values keep their DBC unit, e.g. m/s or rad): show a counter rather than "distance in the window".
- **stat** has a small sparkline by default (`"sparkline": false` removes it). DBC value-table
  texts, or `states` (`{"1": "Active"}`), replace the number.
- **timeseries** draws up to about 6 signals on one Y axis, as steps (the value holds until the next
  frame). Put signals with very different ranges (rpm and km/h) in separate panels. The legend
  shows when there are several signals.
- **bar** shows 1 to 10 related signals side by side (e.g. tire pressures or temperatures), each
  with its alias. Set `max` to the operating range, or bars with similar values all look full.
- **histogram** takes 1 signal and shows how its values are distributed over the window. Add one
  only when the user asks for a distribution.
- **state_timeline** takes 1 signal and draws it as a colored band. Use it for states whose history
  matters (gear, switches, lamps, faults), especially when the `states` column lists DBC texts.
  Give raw texts readable `states` (`{"4": "D"}` for `DI_GEAR_D`). A state that never changes in
  the trace draws a flat band: show it as a stat instead, or leave it out.
- **Titles:** the signal as readable words in Title Case (`Vehicle Speed`, `Coolant Temperature`;
  `UI_SOC` as `State of Charge`), plus the calculation when it is not the last value (`Coolant
Temperature (Max)`). Name a multi-signal panel after its group (`Temperatures`). Titles are unique: a time series of
  a signal that also has a stat is e.g. `Speed History`. Give
  abbreviated DBC names (J1939 `Aftrtrtmnt1SrIntkTmprtr`) a readable `alias` (`SCR Intake`).
- **Same value twice:** when two protocols carry a value (NMEA 2000 and J1939 engine data), take
  the one in the more familiar unit (°C over K).
- **Units:** copy `unit` from the `signals` output; fix obvious DBC typos (`nM` to `Nm`). Grafana
  scales units to the value (1406210 m shows as `1.41 Mm`, 108 h as `4.5 days`): for counters
  such as odometers and engine hours use `"unit_id": "suffix: m"` (or `h`).
- **Gauges:** `min`/`max` is the realistic operating range, not the DBC limits.
- **Where thresholds go:** mainly on gauges, where operating zones help. On stats, add them only
  for a state the user must react to (warning lamps, a level that must not run low); plain values
  such as engine speed need none.
- **Threshold colors:** `base_color` colors values below the first threshold; with thresholds, a
  panel's `color` is not used.
  - High is bad: `base_color` green, thresholds at the warning level (orange) and the alarm level (red).
  - Low is bad: `base_color` red, thresholds at the alarm level (orange) and the normal level (green).
  - On/off (lamps, switches): `base_color` gray `#737272`, thresholds at 0 (green) and 1 (orange or
    red).
  - Set limits for the system at hand (e.g. a 24 V battery), using the observed range from `signals`.

Colors are `#rrggbb`. Use the user's colors if they give any. Otherwise pick one theme that suits
the application and keep it across the dashboard:

| Theme    | Use for                              | Colors (primary first)                                                           |
| -------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| CSS      | Default                              | blue `#3d85c6`, orange `#ff9900`, green `#10cba9`, red `#ff6666`, gray `#737272` |
| Ocean    | Marine, GNSS, data overviews         | `#1f4e79`, `#2e6da4`, `#3d85c6`, `#6fa8dc`, `#a9cbe8`                            |
| Electric | EVs, batteries, e-bikes              | `#0b8f7a`, `#10cba9`, `#5ad8c2`, `#3d85c6`, `#a3e9dc`                            |
| Engine   | Trucks, tractors, combustion engines | `#ff9900`, `#e07b00`, `#3d85c6`, `#737272`, `#ffc266`                            |

- Stats with a `color` fill their background, with white text. Give each group (e.g. engine,
  temperatures, electrical) one color of the theme, rather than a different color per panel.
- Thresholds stay green, orange and red in every theme, so their meaning is clear.

## 6. Images

Put the user's image (e.g. of the vehicle) top left: `{"type": "image", "file": "<path>", "grid": [0, 0, 4, 5]}`.
`build` embeds it in the dashboard, shrinking it below 100 KB if needed (Pillow), with a transparent
panel background. If the user asks you to find one, search online for an image of their vehicle or
machine: prefer a PNG with a transparent background, 400 to 1200 px wide, with a license that
allows reuse (e.g. Wikimedia Commons), and tell the user the source and license. If no transparent
image exists, use a tightly cropped photo.

## 7. Validate, deploy and hand over

```
python scripts/grafana_dashboard_tool.py validate dashboard.json --trace trace.csv
python scripts/grafana_dashboard_tool.py show dashboard.json
python scripts/grafana_dashboard_tool.py deploy dashboard.json
```

- Fix every ERROR. WARNINGs flag panels that float up into empty rows, duplicate titles, unknown
  options and signal keys absent from the trace. `show` draws the grid with each panel's id (`.` = empty, `##` =
  overlap); check that the rows line up as planned.
- `deploy` saves the dashboard in the `CANsub` folder (`--folder` to change), replacing one with
  the same uid (from the title, or the spec's `uid`), and prints its URL. Grafana checks the JSON
  as it saves it.
- If you can open a browser, look at the dashboard while the CANsub streams; otherwise ask the
  user to check it.
- If the trace has no data for something the user asked for, say so: frames without a DBC match
  (counted by `signals`) may carry it, which needs another DBC file in the data source.
- Give the user the URL. Without API access, give them `dashboard.json` instead: in Grafana,
  Dashboards > New > Import.
- Panels show data while the CANsub streams. If the user wants other signals than you chose, they
  can pick them in the dropdowns panel, or ask you to change the spec and deploy again.
