# CANsub data source for Grafana

Plot live CAN signals from the [CANsub.2](https://www.csselectronics.com/products/can-fd-usb-interface-ethernet-cansub-2) and [CANsub.4](https://www.csselectronics.com/products/can-bus-interface-usb-ethernet-cansub-4) CAN interfaces by [CSS Electronics](https://www.csselectronics.com/) in Grafana dashboards.

The plugin runs in the browser and talks directly to the CANsub over USB or Ethernet - no backend, database or driver required. It sets the bit rates, DBC decodes your raw CAN data (with TP support) and lists the signals on the bus for easy dashboard customization.

For most use cases, we recommend using the [webCAN](https://www.csselectronics.com/pages/webcan-can-bus-streaming-software-browser) GUI, which is hosted on the CANsub. This comes with a built-in dashboard view offering a similar experience - with zero setup. However, if your team already uses Grafana and/or needs to mix CAN bus data with other data sources, this plugin is a good fit.

**Note:** We recommend reading our related article [Grafana CAN bus dashboards with the CANsub](https://www.csselectronics.com/pages/grafana-can-bus-interface-real-time-dashboards) and the [CANsub Intro guide](https://canlogger.csselectronics.com/cansub-intro/software-tools/grafana/).

[![Watch the Grafana CANsub demo](https://raw.githubusercontent.com/CSS-Electronics/grafana-cansub/main/docs/grafana-cansub-intro-thumbnail.png)](https://canlogger.csselectronics.com/video/cansub/grafana/261210-grafana-cansub-intro-v4.mp4)

Questions and feedback are very welcome: Open an issue or [contact us](https://www.csselectronics.com/pages/contact-us).

## Quick start

### Prerequisites

- A CANsub.2 or CANsub.4 with firmware for REST API 05.00, and Chrome or Edge
- The [CANsub certificate](https://canlogger.csselectronics.com/cansub-docs/cansub2/getting_started/certificate/index.html) installed on your PC
- Self-hosted Grafana 12.4 or newer (the Windows installer below sets it up)

### Install

#### Windows (installer)

Run this in PowerShell. It sets up Grafana with the plugin, opens it and lets you log in with `admin` / `admin`:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/CSS-Electronics/grafana-cansub/main/install/install-grafana.ps1)))
```

Later, start Grafana with `start-grafana.cmd` in `%USERPROFILE%\grafana-cansub`.

#### Windows (manual)

1. Download the [standalone Windows build](https://grafana.com/grafana/download?platform=windows) of Grafana and unpack it
2. Unzip the [plugin ZIP](https://github.com/CSS-Electronics/grafana-cansub/releases) into Grafana's `data\plugins` folder
3. Allow the plugin, which is not signed by Grafana: Save this as `conf\custom.ini` in the Grafana folder

   ```ini
   [plugins]
   allow_loading_unsigned_plugins = csselectronics-cansub-datasource
   ```

4. Run `bin\grafana.exe server` in the Grafana folder and open http://localhost:3000 (`admin` / `admin`)

#### Linux

[Install Grafana](https://grafana.com/docs/grafana/latest/setup-grafana/installation/), add the `[plugins]` setting to `/etc/grafana/grafana.ini` and run with the ZIP's URL:

```bash
sudo grafana cli --pluginUrl <plugin ZIP URL> plugins install csselectronics-cansub-datasource
sudo systemctl restart grafana-server
```

#### macOS

```bash
brew install grafana
unzip csselectronics-cansub-datasource-<version>.zip -d "$(brew --prefix)/var/lib/grafana/plugins"
```

Add the `[plugins]` setting above to `$(brew --prefix)/etc/grafana/grafana.ini`, then run `brew services start grafana` and open http://localhost:3000.

#### Docker

Unzip the plugin ZIP, then:

```bash
docker run -d -p 3000:3000 -v grafana-data:/var/lib/grafana \
  -v "$PWD/csselectronics-cansub-datasource:/var/lib/grafana/plugins/csselectronics-cansub-datasource" \
  -e GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=csselectronics-cansub-datasource grafana/grafana
```

### Set up

1. In Grafana, go to **Connections > Data sources > Add data source** and pick **CANsub**
2. **Device URL**: `[DEVICE-ID]-usb.local` (USB) or `[DEVICE-ID]-eth.local` (Ethernet)
3. Check the bit rates read from the device, or set them yourself
4. Add **DBC files** to the channels you want to decode
5. Click **Save & test**: It shows the device, its firmware and any channel in use
6. In the data source's **Dashboards** tab, import the **CANsub signals** template dashboard
7. Pick the messages and signals to show in its dropdowns

## Signals

The signal list shows the signals decoded on the bus, as in webCAN: While the query editor is open, the plugin streams every channel with DBC files. An entry such as `CAN1 | 0x0CF00403 | EEC1 | EngineSpeed` (channel, CAN ID on the bus, message, signal) is also the legend name, unless you set an **Alias**. The DBC unit becomes the field unit.

- **Signal keys**: As in webCAN, e.g. `CAN1_2_IDE0_DIR0_RTR0_TP0_Analog1`. Paste one for a signal not on the bus
- **J1939**: PGNs decode from any source address, with one entry per sender (CAN ID)
- **Transport protocols**: Set up from the DBC files [as in webCAN](https://canlogger.csselectronics.com/cansub-intro/software-tools/webcan/configuration/#transport-protocols). Reassembled messages are marked `TP`
- **Template dashboard**: Ships in the plugin ([cansub-signals.json](https://github.com/CSS-Electronics/grafana-cansub/blob/main/src/dashboards/cansub-signals.json)). Use **Save as** to keep changes past updates
- **New messages**: The dropdowns update every 5 s. With other live sources (e.g. MQTT), set auto refresh **Off**
- **Own panels**: Pick a **Signal** (e.g. search `eec1 speed`) and a time range ending at _now_
- **Several devices**: Add one data source per CANsub; the CANsub dropdown switches between them
- **Variables**: Query `channels()`, `messages($channel)` or `signals($message)`. Set **Signal** to `$signal`
- **Past time ranges**: Show the data stored since the dashboard was opened (up to 1 million frames per device)

## Build dashboards with AI

The [create-grafana-cansub-dashboards](https://github.com/CSS-Electronics/grafana-cansub/tree/main/skills/create-grafana-cansub-dashboards) skill lets an AI agent such as Claude Code or Codex build a dashboard for your CANsub. It reads the DBC files of your data source, finds the signals in a trace, builds the dashboard from the template and saves it in Grafana.

1. Download `create-grafana-cansub-dashboards.zip` from [Releases](https://github.com/CSS-Electronics/grafana-cansub/releases) and unzip it into:
   - `~/.claude/skills/` for Claude Code
   - `~/.codex/skills/` for Codex
2. Install its Python packages: `pip install cantools python-can-cansub pillow`
3. Record a raw trace CSV of the bus, e.g. in webCAN's Trace view (raw export)
4. Set `GRAFANA_URL` and `GRAFANA_TOKEN` (a [service account token](https://grafana.com/docs/grafana/latest/administration/service-accounts/) with the Admin role)
5. Ask the agent, e.g.: _Build a CANsub dashboard for my Tesla from trace.csv with speed and battery data_

An image next to the trace (e.g. of the vehicle) goes top left. With several CANsubs, name the data source.

## How it works

When a dashboard opens, the plugin checks the API version, syncs the device clock if needed, applies the bit rates and opens the channels in use. Panels in a browser tab share one connection per device. Streams reconnect automatically, and channels close 5 s after the last panel using them.

- **One client per channel**: If webCAN or another tab streams a channel, panels show _in use_ and retry
- **Data lives in the browser tab**: Lost on reload; no Grafana alerting, reporting or public dashboards
- **Settings load into each viewer's browser**: Trim very large DBC files to the needed messages
- **Grafana on a server**: The CANsub must be on the viewer's network. Allow local network access

## Troubleshooting

**Cannot reach the CANsub**: Check the cable and the device URL, then open the URL in a new tab and accept the certificate (or install it). Use the hostname, not the IP address: The certificate only covers the hostname.

**CANx is in use**: Disconnect it in webCAN or close the other tab. The panel resumes by itself.

**API version mismatch**: Update the CANsub firmware or the plugin.

**No data, no error**: Check the bit rate, and that the signal's message is on the bus (e.g. in webCAN).

## Windows installer

The installer puts the latest Grafana and plugin in `%USERPROFILE%\grafana-cansub` and needs no administrator rights.

- **Update**: Run the command again. Dashboards and settings are kept
- **Options**: `-InstallDir <folder>`, `-Port <port>`, `-Autostart` (start Grafana at login) and `-NoStart`

## Development

See [CONTRIBUTING.md](https://github.com/CSS-Electronics/grafana-cansub/blob/main/CONTRIBUTING.md).

## Licence

[MIT License](https://github.com/CSS-Electronics/grafana-cansub/blob/main/LICENSE). The bundled SDK packages `can-decode`, `can-pipeline` and `can-tp` may only be used with CSS Electronics hardware ([notices](https://github.com/CSS-Electronics/grafana-cansub/blob/main/THIRD_PARTY_NOTICES.md)).
