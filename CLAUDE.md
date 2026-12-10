# grafana-cansub

Grafana data source plugin `csselectronics-cansub-datasource`: streams CAN signals from a CANsub into Grafana panels. Frontend only: the viewer's browser talks to the device (REST + WebSocket), decodes frames with the DBC files stored in the data source settings and pushes the values into panels. Self-hosted Grafana only; it is not in the Grafana catalog (unsigned, so Grafana needs `allow_loading_unsigned_plugins`).

Read `.config/AGENTS/instructions.md` before changing plugin code (Grafana plugin rules; never edit `.config/`, extend it from the root config files instead).

## Layout

- `src/device/session.ts`: one `DeviceSession` per device URL. Opens the device in the CANsub SDK's order (API version, info, channels, clock sync), applies PHY settings, opens channels the device reports `stopped`, reconnects with backoff, and holds the TP reassembly, decode and frame store. Lists the signal keys decoded so far for the picker (`signals`); `query` takes exact keys, as webCAN does (CAN ID as on the bus, `_TP1` for reassembled frames), and reads the filtered store (`FiltFrameStorageService`, messages of open queries via `watch`) when it holds them. Shared by all panels in a tab through `device/registry.ts`.
- `src/stream.ts`: one animation-frame loop emits all panels; live panels of one device and window share one query per batch.
- `src/dbc.ts`: DBC parsing (cached), signal key labels (`describeSignal`, `signalLabel`), TP rules derived from the DBC files as webCAN does (no TP settings in the UI).
- `src/datasource.ts`, `src/components/`: Grafana glue and editors; `metricFindQuery` serves the dashboard variables (`channels()`, `messages()`, `signals()`).
- `src/dashboards/`: the template dashboard the plugin includes (`plugin.json` `includes`), also provisioned for dev.
- `skills/create-grafana-cansub-dashboards/`: end-user AI skill (not a dev skill; zipped into each release). Its `assets/template.json` must equal `src/dashboards/cansub-signals.json` (jest checks); its decoding mirrors webCAN's `create-webcan-dashboards` tool.
- `provisioning/`: data source (CANmod.input DBC on CAN1, device from `CANSUB_URL`) and dashboard for the simulator, used by e2e tests and `docker compose up`.

## SDK packages

Depends on the npm packages `@csselectronics/websocket-client`, `rest-client`, `can-types`, `can-decode`, `can-pipeline` and `can-tp`. can-decode, can-pipeline and can-tp are under the CANsub SDK licence (CSS hardware only, minified): their notices must stay in `dist/LICENSE.txt` and in `THIRD_PARTY_NOTICES.md`. Never vendor their source into this repo: it becomes public. `webpack.config.ts` aliases `@preact/signals-core` to one copy; keep it.

## Commands

| What                           | Command                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Unit tests                     | `npx jest` (or `npm run test:ci`)                                                                                      |
| Typecheck, lint                | `npm run typecheck`, `npm run lint`                                                                                    |
| Build to `dist/`               | `npm run build`                                                                                                        |
| Local Grafana (TEMP\grafana_*) | `scripts/rebuild-grafana.bat` (set `CANSUB_URL`, default: simulator at https://localhost:5000)                         |
| E2E                            | `npm run e2e` against a running Grafana (`GRAFANA_URL`, default localhost:3000); the streaming test needs `CANSUB_URL` |

Test against a real CANsub, e.g. one on Ethernet (`[DEVICE-ID]-eth.local`) with CAN1 wired to CAN2: `scripts/send_test_frames.py` sends CANmod.input or TP traffic on CAN2. Or use the CANsub simulator (https://localhost:5000, see CONTRIBUTING.md); `CLAUDE.local.md` has local paths, if present.

## Git

- Commit messages: one short plain-English line, no tool attribution trailers.
