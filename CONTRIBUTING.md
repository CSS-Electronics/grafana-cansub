# Development

The plugin was scaffolded with [`@grafana/create-plugin`](https://grafana.com/developers/plugin-tools/). The files in `.config/` belong to that tool: extend them from the root config files (`webpack.config.ts`, `jest.config.js`, `eslint.config.mjs`, `playwright.config.ts`) and update them with `npx @grafana/create-plugin@latest update`.

## Setup

Node.js 24 or later.

```bash
npm install
npm run dev        # build to dist/ and rebuild on changes
npm run build      # production build
npm run typecheck
npm run lint
npm run test:ci    # unit tests
```

## Run it in Grafana

With Docker:

```bash
npm run build
CANSUB_URL=https://host.docker.internal:5000 docker compose up
```

Grafana runs at http://localhost:3000 with the plugin, a provisioned CANsub data source (`provisioning/datasources/datasources.yml`, CANmod.input DBC on CAN1) and a dashboard. `CANSUB_URL` is the device the provisioned data source uses. Without Docker, unzip a Grafana release, copy `dist/` to `data/plugins/csselectronics-cansub-datasource/`, allow the unsigned plugin (see [README.md](README.md)) and copy the provisioning files to `conf/provisioning/`. `rebuild-grafana.bat` does this for a Grafana zip unpacked under `TEMP\`.

To test on a CANsub, wire CAN1 to CAN2 (with termination), set `CANSUB_URL` to the device (e.g. `https://2c08fbb4-eth.local`) and send traffic on CAN2 with `scripts/send_test_frames.py` (python-can-cansub): `canmod` mode sends the CANmod.input messages of the provisioned DBC, `tp` mode sends ISO-TP and J1939 TP messages that match `ISOTP_DBC` and `J1939_DBC` in `src/testing/fixtures.ts`. Without a CANsub, CSS Electronics developers use the CANsub simulator (not public), which serves CANmod.input traffic at https://localhost:5000; the streaming e2e tests and the CPU check need one of the two.

## Tests

- **Unit tests** (`src/**/*.test.ts`, Jest): DBC parsing, signal key labels and TP rules, the device session (call order, clock sync rules, PHY, busy channels, reconnects, ISO-TP and J1939 TP reassembly, listed signal keys) against fakes, the stream scheduler, the query lifecycle, legend names and the editor's channel browsing.
- **E2E tests** (`tests/`, Playwright + `@grafana/plugin-e2e`) against a running Grafana (`GRAFANA_URL`, default http://localhost:3000): config editor and Save & test against a mocked device, query editor against the provisioned data source (pasted key; the live signal list needs `CANSUB_URL`). `tests/streaming.spec.ts` streams from a real device or the simulator, and checks that a panel waits for a channel another client holds; it runs only when `CANSUB_URL` is set.

```bash
npm exec playwright install chromium
npm run e2e
```

CI (`.github/workflows/ci.yml`) runs lint, type check, unit tests, build and the e2e tests against the Grafana versions `grafanaDependency` in `src/plugin.json` allows.

## CPU check

Run it before and after changes to the query or emit path. It needs a busy bus and Grafana with the build to check (`rebuild-grafana.bat`, which also provisions the 10-panel _CANsub CPU check_ dashboard):

1. Start the CANsub simulator with about 2000 frames/s on CAN1 (CANmod.input plus filler IDs), using the simulator's Python: `venv\Scripts\python <this repo>\scripts\load_simulator.py`.
2. `node scripts/cpu-check.mjs --warmup 150 --profile` opens the dashboard in Chromium, waits while the 5-minute window fills, and prints how busy the main thread is, with the plugin's share and the top functions.

Compare the plugin's share between builds; the total depends on the PC and is mostly Grafana drawing the panels. Reference (December 2026, after 150 s): the plugin takes about 3.6 % of the main thread (queries 2.4 %), against 6.8 % when queries read every frame instead of the filtered store.

## Release

1. Update the version in `package.json` and add a dated entry to `CHANGELOG.md`.
2. After dependency changes, run `npm run notices` to refresh `THIRD_PARTY_NOTICES.md`.
3. Push a tag `v<version>`: `.github/workflows/release.yml` builds the plugin zip and drafts a GitHub release with it.

The plugin is not signed, so users allow it with `allow_loading_unsigned_plugins` (it is not in the Grafana catalog).

The Windows installer (`install/install-grafana.ps1`) downloads the latest release ZIP from GitHub, so publishing the draft release updates it for users. To test the installer with a local build, pass `-PluginZip <zip> -InstallDir <test folder> -Port <free port>`. Build that ZIP with forward slashes in its paths (e.g. Python's `zipfile`): Windows PowerShell 5.1's `Compress-Archive` writes backslashes, which `grafana cli` on Linux rejects.
