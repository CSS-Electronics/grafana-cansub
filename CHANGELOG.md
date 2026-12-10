# Changelog

## 1.0.0 (2026-12-10)

First release.

- Stream decoded CAN signals from CANsub.2 and CANsub.4 devices over USB or Ethernet
- Bit rates (CAN and CAN FD), sample point and listen-only mode per channel, applied when a channel opens; read from the device when its URL is entered, as in webCAN
- DBC files per channel, with a check for message IDs defined twice
- Transport protocols set up from the DBC files, as in webCAN: J1939 TP for J1939 DBC files, ISO-TP and NMEA 2000 Fast Packet for messages tagged with `TransportProtocolType`
- Signal picker as in webCAN: signals decoded on the bus, labelled `channel | CAN ID | message | signal`, with webCAN's signal keys (pasting a key also works); J1939 messages have a key per source address
- Legend names as in webCAN (`channel | CAN ID | message | signal`); the DBC unit is the Grafana field unit
- Live panels read a store holding only the messages they show, as webCAN's filtered view (several times faster queries on a busy bus)
- Device clock set to the PC clock when it is more than 0.5 s off and no channel streams (unless PTP sets it), so live panels end at the newest data
- Shared connection per device for all panels, automatic reconnect, clear errors for busy channels and unreachable devices
- Device URL per query, with template variable support
- Template dashboard **CANsub signals** (import it from the data source's Dashboards tab): dropdowns for the CANsub, channels, messages and signals, filled from the bus
- Dashboard variables `channels()`, `messages(<channels>)` and `signals(<messages>)`; a query's signal can be a multi-value variable such as `$signal`
- AI agent skill `create-grafana-cansub-dashboards` (release asset): builds dashboards from the template with the signals found in a trace, validates them and saves them in Grafana
- Windows installer (`install/install-grafana.ps1`): latest Grafana with the plugin in one folder; running it again updates both and keeps data and settings
