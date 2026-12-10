#!/usr/bin/env python3
"""Build Grafana dashboards for CANsub devices (the grafana-cansub data source plugin).

  datasources  List the CANsub data sources in Grafana: uid, name, device, DBC files per channel.
  signals      List the DBC signals that change in a raw trace CSV, with their exact signal key,
               unit, observed range and states. Decodes with the DBC files of the CANsub data source
               (the only one, else Grafana's default one, unless --datasource), as the plugin does (including ISO-TP, J1939 TP and NMEA 2000 Fast Packet).
  build        Turn a compact dashboard spec into Grafana dashboard JSON, starting from the
               plugin's template (CANsub, channel, message and signal dropdowns and their panel).
  validate     Check a dashboard JSON file: structure, grid, panels, options and signal keys.
  show         Draw a dashboard's grid as text, with one line per panel.
  deploy       Save a dashboard in Grafana and print its URL.

Grafana access: GRAFANA_URL (default http://localhost:3000) plus GRAFANA_TOKEN (a service
account token; Admin role, as reading a data source's DBC files needs it) or GRAFANA_USER and
GRAFANA_PASSWORD.

Requires: pip install cantools python-can-cansub (and pillow for images over 100 KB)
"""

import argparse
import base64
import copy
import io
import json
import os
import re
import sys
import urllib.error
import urllib.request
import warnings
from pathlib import Path
from urllib.parse import quote

PLUGIN_ID = "csselectronics-cansub-datasource"
TEMPLATE_PATH = Path(__file__).resolve().parent.parent / "assets" / "template.json"
GRID_COLUMNS = 24
IMAGE_MAX_BYTES = 100 * 1024
IMAGE_TYPES = {b"\x89PNG": "image/png", b"\xff\xd8\xff": "image/jpeg", b"GIF8": "image/gif", b"RIFF": "image/webp"}
MAX_STATES = 16
STATUS_RANK = {"varying": 0, "constant": 1, "n/a": 2}
HOUSEKEEPING_RE = re.compile(r"checksum|counter|crc|alive|_cnt$|_ctr$|^(length|service|r|s)$", re.IGNORECASE)
KEY_RE = re.compile(r"^CAN([1-4])_(\d+)_IDE([01])_DIR([01])_RTR[01]_TP([01])_(.+)$")
DS_REF = {"type": PLUGIN_ID, "uid": "${device}"}
GRAY = "#737272"
CALCS = {"last": "lastNotNull", "avg": "mean", "mean": "mean", "min": "min", "max": "max"}
# DBC unit -> Grafana unit id; other units are shown as a suffix.
UNITS = {
    "rpm": "rotrpm", "km/h": "velocitykmh", "kph": "velocitykmh", "kmh": "velocitykmh", "m/s": "velocityms",
    "mph": "velocitymph", "degc": "celsius", "°c": "celsius", "deg c": "celsius", "c": "celsius", "degf": "fahrenheit",
    "°f": "fahrenheit", "%": "percent", "v": "volt", "mv": "mvolt", "a": "amp", "ma": "mamp", "w": "watt",
    "kw": "kwatt", "kwh": "kwatth", "wh": "watth", "kpa": "pressurekpa", "pa": "pressurepa", "bar": "pressurebar",
    "psi": "pressurepsi", "hz": "hertz", "s": "s", "ms": "ms", "h": "h", "min": "m", "m": "lengthm",
    "km": "lengthkm", "mm": "lengthmm", "l": "litre", "l/h": "litreh", "l/min": "flowlpm", "deg": "degree",
    "°": "degree", "kg": "masskg", "g": "massg", "g-force": "accG", "m/s^2": "accMS2", "m/s2": "accMS2",
}
# Option keys per panel type (from @grafana/schema), to catch misspelt options.
OPTION_KEYS = {
    "stat": {"colorMode", "graphMode", "justifyMode", "percentChangeColorMode", "showPercentChange", "textMode",
             "wideLayout", "reduceOptions", "orientation", "text"},
    "gauge": {"showThresholdLabels", "showThresholdMarkers", "minVizHeight", "minVizWidth", "sizing", "reduceOptions",
              "orientation", "text", "barShape", "barWidthFactor", "effects", "endpointMarker", "neutral",
              "segmentCount", "segmentSpacing", "shape", "sparkline", "textMode"},
    "bargauge": {"displayMode", "maxVizHeight", "minVizHeight", "minVizWidth", "namePlacement", "showUnfilled",
                 "sizing", "valueMode", "reduceOptions", "orientation", "text", "legend"},
    "timeseries": {"legend", "tooltip", "orientation", "timezone", "timeCompare", "disableKeyboardEvents"},
    "histogram": {"bucketCount", "bucketOffset", "bucketSize", "combine", "legend", "tooltip"},
    "state-timeline": {"alignValue", "mergeValues", "perPage", "rowHeight", "showValue", "legend", "tooltip",
                       "timezone"},
    "text": {"code", "content", "mode", "renderMode"},
}
OTHER_PANEL_TYPES = {"barchart", "table", "piechart", "status-history", "xychart", "trend", "candlestick", "geomap",
                     "heatmap", "canvas", "row"}
SPEC_FIELDS = {"type", "title", "description", "grid", "signals", "unit", "unit_id", "decimals", "min", "max", "calc",
               "color", "thresholds", "base_color", "sparkline", "fill", "legend", "bucket_size", "states", "colors",
               "file", "grafana"}


# ---------------------------------------------------------------------------
# Grafana API
# ---------------------------------------------------------------------------

def grafana(method, path, body=None):
    base = os.environ.get("GRAFANA_URL", "http://localhost:3000").rstrip("/")
    headers = {"Accept": "application/json"}
    if os.environ.get("GRAFANA_TOKEN"):
        headers["Authorization"] = "Bearer " + os.environ["GRAFANA_TOKEN"]
    elif os.environ.get("GRAFANA_USER"):
        pair = f"{os.environ['GRAFANA_USER']}:{os.environ.get('GRAFANA_PASSWORD', '')}"
        headers["Authorization"] = "Basic " + base64.b64encode(pair.encode()).decode()
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")[:400]
        if e.code in (401, 403):
            sys.exit(f"Grafana {method} {path}: HTTP {e.code}. Set GRAFANA_TOKEN (service account token, Admin "
                     "role) or GRAFANA_USER and GRAFANA_PASSWORD.")
        sys.exit(f"Grafana {method} {path}: HTTP {e.code} {detail}")
    except urllib.error.URLError as e:
        sys.exit(f"Cannot reach Grafana at {base}: {e.reason}. Set GRAFANA_URL.")


def cansub_datasource(uid):
    ds = grafana("GET", f"/api/datasources/uid/{quote(uid, safe='')}")
    if ds.get("type") != PLUGIN_ID:
        sys.exit(f"Data source {uid} is a {ds.get('type')} data source, not a CANsub one")
    return ds


def pick_datasource(uid=None):
    """The given data source, else the only CANsub data source, else Grafana's default one (as the template)."""
    if uid:
        return cansub_datasource(uid)
    found = [d for d in grafana("GET", "/api/datasources") if d.get("type") == PLUGIN_ID]
    if not found:
        sys.exit("No CANsub data source in this Grafana. Add one (Connections > Data sources) first.")
    chosen = found[0] if len(found) == 1 else next((d for d in found if d.get("isDefault")), None)
    if chosen is None:
        sys.exit(f"{len(found)} CANsub data sources and none is the default: pass --datasource <uid> "
                 "(the 'datasources' command lists them)")
    if len(found) > 1:
        print(f"Using the default data source '{chosen['name']}' (uid {chosen['uid']}); "
              "--datasource picks another", file=sys.stderr)
    return cansub_datasource(chosen["uid"])


def cmd_datasources(args):
    found = [d for d in grafana("GET", "/api/datasources") if d.get("type") == PLUGIN_ID]
    if not found:
        print("No CANsub data source in this Grafana. Add one (Connections > Data sources) first.")
        return 1
    for d in found:
        ds = cansub_datasource(d["uid"])
        j = ds.get("jsonData") or {}
        print(f"uid {d['uid']}: {d['name']}{' (default)' if d.get('isDefault') else ''}, device {j.get('deviceUrl', '-')}")
        for bus, ch in sorted((j.get("channels") or {}).items()):
            names = [f.get("name") for f in (ch or {}).get("dbcs") or []]
            print(f"  {bus}: {', '.join(names) if names else 'no DBC files'}")
    return 0


# ---------------------------------------------------------------------------
# signals
# ---------------------------------------------------------------------------

def is_j1939(db):
    attrs = getattr(getattr(db, "dbc", None), "attributes", None) or {}
    proto = attrs.get("ProtocolType")
    return proto is not None and str(proto.value).strip('"') == "J1939"


def pgn_mask(id29):
    """PDU1 keeps the PF (and DP), PDU2 also the PS."""
    return 0x03FF0000 if (id29 >> 16) & 0xFF < 0xF0 else 0x03FFFF00


class DbcLookup:
    """Matches frames to DBC messages as the plugin does: by (ID, IDE), with J1939 PGN masking
    when the DBC declares ProtocolType J1939. The first DBC of the channel wins."""

    def __init__(self, dbs):
        from cantools.j1939 import pgn_from_frame_id
        self.pgn = pgn_from_frame_id
        self.dbs = []
        for db in dbs:
            j1939 = is_j1939(db)
            table = {}
            for msg in db.messages:
                fid = self.pgn(msg.frame_id) if j1939 and msg.is_extended_frame else msg.frame_id
                table.setdefault((fid, msg.is_extended_frame), msg)
            self.dbs.append((j1939, table))

    def find(self, arb_id, ide):
        for j1939, table in self.dbs:
            msg = table.get((self.pgn(arb_id) if j1939 and ide else arb_id, ide))
            if msg is not None:
                return msg
        return None


class TpReassembler:
    """Transport protocols of one channel, derived from its DBC files as the plugin does:
    J1939 TP (BAM, RTS/CTS) for J1939 DBC files, ISO-TP and NMEA 2000 Fast Packet for messages
    with TransportProtocolType ISOTP or NMEA. feed() returns (carrier consumed, assembled frame)."""

    def __init__(self, dbs):
        self.j1939 = any(is_j1939(db) for db in dbs)
        self.isotp, self.nmea, self.sessions = [], [], {}
        for db in dbs:
            j1939 = is_j1939(db)
            for msg in db.messages:
                attr = (getattr(msg.dbc, "attributes", None) or {}).get("TransportProtocolType")
                kind = str(attr.value).strip('"').strip().upper() if attr is not None else ""
                ext = msg.is_extended_frame
                key = msg.frame_id & pgn_mask(msg.frame_id) if j1939 and ext else msg.frame_id
                if kind in ("ISOTP", "ISO-TP", "ISO15765"):
                    mask = pgn_mask(key) if ext else 0x7FF
                    self.isotp.append((key & mask, mask, ext))
                elif kind in ("NMEA", "NMEATP", "NMEAFP", "NMEA-FP") and ext:
                    self.nmea.append((key & pgn_mask(key), pgn_mask(key)))

    def feed(self, arb_id, ide, data):
        if ide and self.j1939 and (arb_id >> 16) & 0xFF in (0xEC, 0xEB):
            return True, self._j1939(arb_id, data)
        for key, mask, ext in self.isotp:
            if ext == ide and arb_id & mask == key:
                return True, self._isotp(arb_id, data)
        if ide:
            for key, mask in self.nmea:
                if arb_id & mask == key:
                    return True, self._nmea(arb_id, data)
        return False, None

    def _j1939(self, arb_id, data):
        pf, sa, da = (arb_id >> 16) & 0xFF, arb_id & 0xFF, (arb_id >> 8) & 0xFF
        if len(data) < 8:
            return None
        if pf == 0xEC:
            if data[0] in (16, 32):  # RTS, BAM
                pgn = data[5] | data[6] << 8 | data[7] << 16
                self.sessions[("j", sa, da)] = {"size": data[1] | data[2] << 8, "packets": data[3], "pgn": pgn,
                                                "buf": bytearray(), "next": 1}
            elif data[0] == 255:
                self.sessions.pop(("j", sa, da), None)
            return None
        s = self.sessions.get(("j", sa, da))
        if s is None or data[0] != s["next"]:
            return None
        s["buf"] += data[1:8]
        s["next"] += 1
        if s["next"] <= s["packets"]:
            return None
        del self.sessions[("j", sa, da)]
        mask = pgn_mask(s["pgn"] << 8)
        return (arb_id & ~mask) | ((s["pgn"] << 8) & mask), bytes(s["buf"][:s["size"]])

    def _isotp(self, arb_id, data):
        if not data:
            return None
        pci, k = data[0] >> 4, ("i", arb_id)
        if pci == 0:
            n = data[0] & 0x0F or (data[1] if len(data) > 1 else 0)
            start = 1 if data[0] & 0x0F else 2
            return arb_id, bytes(data[start:start + n])
        if pci == 1 and len(data) > 2:
            self.sessions[k] = {"size": (data[0] & 0x0F) << 8 | data[1], "buf": bytearray(data[2:]), "next": 1}
            return None
        s = self.sessions.get(k)
        if pci != 2 or s is None or data[0] & 0x0F != s["next"]:
            return None
        s["buf"] += data[1:]
        s["next"] = (s["next"] + 1) & 0x0F
        if len(s["buf"]) < s["size"]:
            return None
        del self.sessions[k]
        return arb_id, bytes(s["buf"][:s["size"]])

    def _nmea(self, arb_id, data):
        if len(data) < 2:
            return None
        seq, k = data[0] & 0x1F, ("n", arb_id, data[0] >> 5)
        if seq == 0:
            s = self.sessions[k] = {"size": data[1], "buf": bytearray(data[2:8]), "next": 1}
        else:
            s = self.sessions.get(k)
            if s is None or seq != s["next"]:
                return None
            s["buf"] += data[1:8]
            s["next"] += 1
        if len(s["buf"]) < s["size"]:
            return None
        del self.sessions[k]
        return arb_id, bytes(s["buf"][:s["size"]])


def read_trace(path):
    """Frames from a raw trace CSV (webCAN or python-can-cansub), parsed by python-can-cansub."""
    from python_can_cansub import CanSubCSVReader
    with warnings.catch_warnings():
        warnings.simplefilter("error", UserWarning)
        try:
            with CanSubCSVReader(path) as reader:
                yield from reader
        except UserWarning as e:
            sys.exit(f"{path}: not a raw trace CSV. {e}")


def bus_databases(ds):
    """{channel number: [(DBC name, cantools database), ...]} from a data source's settings."""
    import cantools
    parsed, buses = {}, {}
    for bus, ch in ((ds.get("jsonData") or {}).get("channels") or {}).items():
        dbs = []
        for f in (ch or {}).get("dbcs") or []:
            name = f.get("name")
            if name not in parsed:
                parsed[name] = cantools.database.load_string(f.get("content", ""), database_format="dbc", strict=False)
            dbs.append((name, parsed[name]))
        if dbs:
            buses[int(bus[3:])] = dbs
    if not buses:
        sys.exit(f"Data source {ds.get('uid')}: no DBC files on any channel. Add them in the data source settings.")
    return buses


def collect_signals(ds, trace_path, as_bus=None):
    buses = bus_databases(ds)
    lookups = {bus: DbcLookup([db for _, db in dbs]) for bus, dbs in buses.items()}
    tps = {bus: TpReassembler([db for _, db in dbs]) for bus, dbs in buses.items()}
    msg_cache, stats, no_dbc, unmatched_ids = {}, {}, {}, set()
    frames = unmatched = 0

    def record(key, msg, name, arb_id, value):
        s = stats.get(key)
        if s is None:
            sig = msg.get_signal_by_name(name)
            s = stats[key] = {"key": key, "id": f"0x{arb_id:X}", "message": msg.name, "signal": name,
                              "unit": sig.unit or "", "selector": bool(sig.is_multiplexer), "dbc_min": sig.minimum, "dbc_max": sig.maximum,
                              "min": value, "max": value, "last": value, "count": 0, "in_range": 0,
                              "_sig": sig, "_values": {}}
        s["count"] += 1
        lo, hi = s["dbc_min"], s["dbc_max"]
        if lo == hi:
            lo = hi = None
        if (lo is None or value >= lo) and (hi is None or value <= hi):
            s["in_range"] += 1
        s["last"] = value
        s["min"], s["max"] = min(s["min"], value), max(s["max"], value)
        seen = s["_values"]
        if seen is not None:
            seen[value] = seen.get(value, 0) + 1
            if len(seen) > MAX_STATES:
                s["_values"] = None

    def decode(bus, arb_id, ide, data, rx, tp):
        nonlocal unmatched
        key = (bus, arb_id, ide)
        if key not in msg_cache:
            msg_cache[key] = lookups[bus].find(arb_id, ide)
        msg = msg_cache[key]
        if msg is None:
            if not tp:
                unmatched += 1
                unmatched_ids.add(key)
            return
        try:
            decoded = msg.decode(data, decode_choices=False, allow_truncated=True)
        except Exception:
            return
        prefix = f"CAN{bus}_{arb_id}_IDE{int(ide)}_DIR{0 if rx else 1}_RTR0_TP{int(tp)}_"
        for name, value in decoded.items():
            if isinstance(value, (int, float)):
                record(prefix + name, msg, name, arb_id, value)

    for frame in read_trace(trace_path):
        bus = as_bus or frame.channel
        frames += 1
        if frame.is_remote_frame:
            continue
        if bus not in lookups:
            no_dbc[bus] = no_dbc.get(bus, 0) + 1
            continue
        arb_id, ide, data = frame.arbitration_id, frame.is_extended_id, bytes(frame.data)
        consumed, assembled = tps[bus].feed(arb_id, ide, data)
        if not consumed:
            decode(bus, arb_id, ide, data, frame.is_rx, False)
        if assembled:
            decode(bus, assembled[0], ide, assembled[1], frame.is_rx, True)

    for s in stats.values():
        sig, seen = s.pop("_sig"), s.pop("_values")
        s["status"] = "n/a" if s["in_range"] == 0 else "varying" if s["min"] != s["max"] else "constant"
        s["states"] = [{"value": v, "label": str(sig.choices[v]) if v in sig.choices else "", "count": n}
                       for v, n in sorted(seen.items())] if sig.choices and seen else []
    return {
        "frames": frames,
        "unmatched_frames": unmatched,
        "unmatched_ids": [f"CAN{b} 0x{i:X}{' (29-bit)' if e else ''}" for b, i, e in sorted(unmatched_ids)],
        "channels_without_dbc": {f"CAN{b}": n for b, n in sorted(no_dbc.items())},
        "signals": sorted(stats.values(), key=lambda s: s["key"]),
    }


def pick_signals(signals, status, grep=None, dedupe=False):
    allowed = {"all": STATUS_RANK, "data": ("varying", "constant"), "varying": ("varying",)}[status]
    out = [s for s in signals if s["status"] in allowed
           and (status == "all" or not (s["selector"] or HOUSEKEEPING_RE.search(s["signal"])))]
    if grep:
        pattern = re.compile(grep, re.IGNORECASE)
        out = [s for s in out if pattern.search(s["key"]) or pattern.search(s["message"])]
    if dedupe:
        groups = {}
        for s in out:
            tp = "_TP1_" in s["key"]
            groups.setdefault((s["key"].split("_", 1)[0], tp, s["message"], s["signal"]), []).append(s)
        out = []
        for group in groups.values():
            best = min(group, key=lambda s: (STATUS_RANK[s["status"]], s["last"] == 0, -s["in_range"],
                                             int(s["id"], 16)))
            out.append(dict(best, other_keys=len(group) - 1))
        out.sort(key=lambda s: s["key"])
    return out


def fmt(v):
    return "-" if v is None else f"{v:.6g}" if isinstance(v, float) else str(v)


def cmd_signals(args):
    result = collect_signals(pick_datasource(args.datasource), args.trace, args.as_bus)
    total = len(result["signals"])
    status = "all" if args.all else "data" if args.constant else "varying"
    result["signals"] = pick_signals(result["signals"], status, args.grep, args.dedupe)
    if args.json:
        text = json.dumps(result, indent=2)
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8")
            print(f"Wrote {args.out}")
        else:
            print(text)
        return 0
    shown = result["signals"]
    hidden = {"all": "", "data": " (hidden: n/a; --all shows them)",
              "varying": " (hidden: constant and n/a; --constant or --all shows them)"}[status]
    if status != "all":
        hidden += "; checksums, counters, multiplexer selectors and protocol fields are hidden too"
    print(f"{result['frames']} frames, {result['unmatched_frames']} without a DBC match "
          f"({len(result['unmatched_ids'])} IDs); {len(shown)} of {total} signals shown{hidden}\n")
    if result["unmatched_ids"]:
        ids = result["unmatched_ids"]
        print(f"IDs without a DBC match: {', '.join(ids[:20])}{' ...' if len(ids) > 20 else ''}\n")
    for bus, n in result["channels_without_dbc"].items():
        print(f"{bus}: {n} frames, but the data source has no DBC file on {bus} (see --as-bus)\n")
    print("status: varying / constant (never changes in this trace) / n/a (no value within the DBC min/max).")
    print("TP1 keys are messages reassembled from multi-frame transport protocols.")
    if args.dedupe:
        print("+N after the message: N more keys carry this signal (other source addresses).")
    print("states: observed values with their DBC value-table text and sample count.\n")
    cols = ["key", "unit", "min", "max", "last", "count", "status", "id", "message", "states"]
    rows = [[s["key"], s["unit"], fmt(s["min"]), fmt(s["max"]), fmt(s["last"]), str(s["count"]), s["status"], s["id"],
             s["message"] + (f" +{s['other_keys']}" if s.get("other_keys") else ""),
             ", ".join(f"{fmt(st['value'])}{' ' + st['label'][:40] if st['label'] else ''} ({st['count']})"
                       for st in s["states"])] for s in shown]
    widths = [max(len(c), *(len(r[i]) for r in rows)) if rows else len(c) for i, c in enumerate(cols)]
    print("  ".join(c.ljust(w) for c, w in zip(cols, widths)).rstrip())
    for r in rows:
        print("  ".join(v.ljust(w) for v, w in zip(r, widths)).rstrip())
    return 0


# ---------------------------------------------------------------------------
# build
# ---------------------------------------------------------------------------

def grafana_unit(unit):
    if not unit:
        return None
    return UNITS.get(unit.strip().lower(), f"suffix: {unit.strip()}")


def thresholds(steps, base):
    """[[value, color], ...] -> Grafana threshold steps; `base` colors values below the first."""
    return {"mode": "absolute", "steps": [{"color": base, "value": None}]
            + [{"color": color, "value": value} for value, color in steps or []]}


def deep_merge(base, extra):
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            deep_merge(base[k], v)
        else:
            base[k] = v
    return base


def readable(key):
    """Default legend name: the signal name, e.g. EngineSpeed -> Engine Speed."""
    name = re.sub(r"^S[0-9A-F]{2}PID[0-9A-F]{2,4}_", "", key.rsplit("_TP", 1)[-1].split("_", 1)[-1])  # OBD2 mux prefix
    return re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name.replace("_", " "))


def signal_entries(panel):
    out = []
    for s in panel.get("signals") or []:
        e = {"key": s} if isinstance(s, str) else dict(s)
        if not e.get("alias") and panel.get("type") in ("timeseries", "bar", "state_timeline"):
            single = panel.get("type") == "state_timeline" and len(panel["signals"]) == 1
            # One band under the panel title needs no row name: a zero-width space hides it.
            e["alias"] = "​" if single else readable(e["key"])
        out.append(e)
    return out


def targets_for(entries):
    return [dict({"refId": chr(65 + i), "signalKey": e["key"], "datasource": dict(DS_REF)},
                 **({"alias": e["alias"]} if e.get("alias") else {})) for i, e in enumerate(entries)]


def overrides(entries, unit):
    """Series colors, and the unit: the plugin sends each signal's DBC unit with the data, which
    wins over a panel default, so a Grafana unit must be an override."""
    out = [{"matcher": {"id": "byType", "options": "number"}, "properties": [{"id": "unit", "value": unit}]}] if unit else []
    return out + [{"matcher": {"id": "byFrameRefID", "options": chr(65 + i)},
                   "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": e["color"]}}]}
                  for i, e in enumerate(entries) if e.get("color")]


def fit_png(data, limit):
    """Shrink an image to a palette PNG (alpha kept) until it fits `limit` bytes."""
    try:
        from PIL import Image
    except ImportError:
        sys.exit("The image is over 100 KB; pip install pillow to shrink it, or use a smaller image")
    img = Image.open(io.BytesIO(data)).convert("RGBA")
    for width in (1000, 800, 640, 520, 400, 320):
        step = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS) if img.width > width else img
        for colors in (256, 128, 64):
            buf = io.BytesIO()
            step.quantize(colors=colors, method=Image.Quantize.FASTOCTREE).save(buf, "PNG", optimize=True)
            if buf.tell() <= limit:
                return buf.getvalue()
    sys.exit("Could not shrink the image below 100 KB; use a smaller or simpler image")


def image_content(path):
    data = Path(path).read_bytes()
    mime = next((m for magic, m in IMAGE_TYPES.items() if data.startswith(magic)), None)
    if mime is None:
        sys.exit(f"{path}: not a PNG, JPEG, GIF or WebP image")
    if len(data) > IMAGE_MAX_BYTES:
        data = fit_png(data, IMAGE_MAX_BYTES)
        mime = "image/png"
    uri = f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
    return (f'<img src="{uri}" alt="{Path(path).stem}" '
            'style="display:block;margin:auto;max-width:100%;max-height:100%;object-fit:contain">')


def state_mappings(panel, choices, colored=True):
    """Value mappings: DBC value-table text (or `states`), colored from `colors` ({value: color},
    or a list applied in value order); a stat keeps its own colors unless `colors` is given."""
    colored = colored or bool(panel.get("colors"))
    colors = panel.get("colors") or ["#10cba9", "#3d85c6", "#ff9900", "#ff6666", GRAY]
    labels = {str(k): str(v) for k, v in (choices or {}).items()}
    labels.update({str(k): str(v) for k, v in (panel.get("states") or {}).items()})
    if isinstance(colors, dict):
        labels.update({str(k): labels.get(str(k), str(k)) for k in colors})
    if not labels:
        return []

    def pick(i, k):
        if isinstance(colors, dict):
            return colors.get(k) or colors.get(int(float(k))) or GRAY
        return colors[i % len(colors)]
    ordered = sorted(labels.items(), key=lambda kv: float(kv[0]))
    return [{"type": "value", "options": {k: dict({"text": v, "index": i}, **({"color": pick(i, k)} if colored else {}))
                                          for i, (k, v) in enumerate(ordered)}}]


def build_panel(spec, pid, lookup_choices):
    t = spec.get("type")
    unknown = set(spec) - SPEC_FIELDS
    if unknown:
        sys.exit(f"Panel '{spec.get('title', t)}': unknown spec field(s) {sorted(unknown)}; see SKILL.md section 3")
    x, y, w, h = spec["grid"]
    title = spec.get("title", "")
    p = {"id": pid, "type": t, "title": title, "gridPos": {"h": h, "w": w, "x": x, "y": y}}
    if spec.get("description"):
        p["description"] = spec["description"]
    if t == "image":
        p.update(type="text", transparent=True,
                 options={"mode": "html", "content": image_content(spec["file"]),
                          "code": {"language": "plaintext", "showLineNumbers": False, "showMiniMap": False}})
        return deep_merge(p, spec.get("grafana"))
    entries = signal_entries(spec)
    defaults = {"color": {"mode": "palette-classic"}}
    unit = spec.get("unit_id") or grafana_unit(spec.get("unit"))
    if unit:
        defaults["unit"] = unit
    for k in ("decimals", "min", "max"):
        if spec.get(k) is not None:
            defaults[k] = spec[k]
    calc = CALCS.get(str(spec.get("calc", "last")).lower(), "lastNotNull")
    reduce = {"calcs": [calc], "fields": "", "values": False}
    steps = spec.get("thresholds")
    color = spec.get("color")
    p.update(datasource=dict(DS_REF), targets=targets_for(entries))

    if t == "stat":
        if steps:
            defaults["color"] = {"mode": "thresholds"}
            defaults["thresholds"] = thresholds(steps, spec.get("base_color", GRAY))
        else:
            defaults["color"] = {"mode": "fixed", "fixedColor": color or "#3d85c6"}
        mappings = state_mappings(spec, lookup_choices(entries[0]["key"]) if entries else {}, colored=False)
        if mappings:
            defaults["mappings"] = mappings
        p["options"] = {"reduceOptions": reduce, "colorMode": "background_solid" if (steps or color) else "value",
                        "graphMode": "area" if spec.get("sparkline", True) else "none", "textMode": "value",
                        "justifyMode": "center", "orientation": "auto", "wideLayout": True,
                        "showPercentChange": False}
    elif t == "gauge":
        defaults["color"] = {"mode": "thresholds"}
        defaults["thresholds"] = thresholds(steps or [], spec.get("base_color", color or "#3d85c6"))
        p["options"] = {"reduceOptions": reduce, "showThresholdMarkers": bool(steps), "showThresholdLabels": False,
                        "orientation": "auto", "sizing": "auto", "minVizHeight": 75, "minVizWidth": 75}
    elif t == "bar":
        p["type"] = "bargauge"
        if steps:
            defaults["color"] = {"mode": "thresholds"}
            defaults["thresholds"] = thresholds(steps, spec.get("base_color", color or "#3d85c6"))
        else:
            defaults["color"] = {"mode": "fixed", "fixedColor": color or "#3d85c6"}
        p["options"] = {"reduceOptions": reduce, "orientation": "horizontal", "displayMode": "gradient",
                        "valueMode": "color", "namePlacement": "auto", "showUnfilled": True, "sizing": "auto",
                        "minVizHeight": 16, "minVizWidth": 8, "maxVizHeight": 300}
    elif t == "timeseries":
        defaults["custom"] = {"drawStyle": "line", "lineInterpolation": "stepAfter", "lineWidth": 2,
                              "fillOpacity": 18 if spec.get("fill", True) else 0, "gradientMode": "opacity",
                              "showPoints": "auto", "pointSize": 3, "spanNulls": True}
        if color and len(entries) == 1:
            defaults["color"] = {"mode": "fixed", "fixedColor": color}
        legend = spec.get("legend", len(entries) > 1)
        p["options"] = {"legend": {"showLegend": bool(legend), "displayMode": "list", "placement": "bottom",
                                   "calcs": []},
                        "tooltip": {"mode": "multi", "sort": "none"}}
    elif t == "histogram":
        defaults["color"] = {"mode": "fixed", "fixedColor": color or "#3d85c6"}
        defaults["custom"] = {"fillOpacity": 80, "lineWidth": 1, "gradientMode": "none"}
        p["options"] = {"combine": False, "legend": {"showLegend": False, "displayMode": "list", "placement": "bottom",
                                                     "calcs": []}}
        if spec.get("bucket_size"):
            p["options"]["bucketSize"] = spec["bucket_size"]
    elif t == "state_timeline":
        p["type"] = "state-timeline"
        choices = {}
        for e in entries:
            choices.update(lookup_choices(e["key"]))
        mappings = state_mappings(spec, choices)
        if mappings:
            defaults["mappings"] = mappings
        defaults["color"] = {"mode": "thresholds"} if steps else {"mode": "fixed", "fixedColor": color or "#3d85c6"}
        if steps:
            defaults["thresholds"] = thresholds(steps, spec.get("base_color", GRAY))
        defaults["custom"] = {"fillOpacity": 80, "lineWidth": 0}
        p["options"] = {"showValue": "auto", "mergeValues": True, "alignValue": "left", "rowHeight": 0.9,
                        "legend": {"showLegend": False, "displayMode": "list", "placement": "bottom"},
                        "tooltip": {"mode": "single", "sort": "none"}}
    else:
        sys.exit(f"Panel '{title}': unknown type {t!r} (stat, gauge, bar, timeseries, histogram, state_timeline, "
                 "image, dropdowns)")
    p["fieldConfig"] = {"defaults": defaults, "overrides": overrides(entries, unit)}
    return deep_merge(p, spec.get("grafana"))


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:40] or "cansub-dashboard"


def check_grid(p):
    grid = p.get("grid")
    if not (isinstance(grid, list) and len(grid) == 4 and all(isinstance(v, int) for v in grid)):
        sys.exit(f"Panel '{p.get('title', p.get('type'))}': grid must be [x, y, w, h] (integers)")


def cmd_build(args):
    spec = load_json(args.spec)
    base = Path(args.spec).resolve().parent
    ds = pick_datasource(args.datasource or spec.get("datasource"))
    cache = {}

    def lookup_choices(key):
        m = KEY_RE.match(key)
        if not ds or not m:
            return {}
        if not cache:
            cache["lookups"] = {b: DbcLookup([db for _, db in dbs]) for b, dbs in bus_databases(ds).items()}
        lookup = cache["lookups"].get(int(m[1]))
        msg = lookup.find(int(m[2]), m[3] == "1") if lookup else None
        sig = next((s for s in msg.signals if s.name == m[6]), None) if msg else None
        return dict(sig.choices or {}) if sig else {}

    dash = load_json(TEMPLATE_PATH)
    dash["title"] = spec["title"]
    dash["uid"] = spec.get("uid") or slug(spec["title"])
    dash["description"] = spec.get("description", "")
    dash["tags"] = sorted(set(["cansub"] + list(spec.get("tags") or [])))
    dash["time"] = {"from": spec.get("time", "now-2m"), "to": "now"}
    dash["refresh"] = spec.get("refresh", "5s")
    dash.pop("id", None)
    variables = {v["name"]: v for v in dash["templating"]["list"]}
    if ds:
        variables["device"]["current"] = {"selected": True, "text": ds["name"], "value": ds["uid"]}
    dynamic = dash["panels"][0]
    panels = []
    for pid, p in enumerate(spec["panels"], start=1):
        check_grid(p)
        if p.get("file") and not Path(p["file"]).is_absolute():
            p = dict(p, file=str(base / p["file"]))
        if p.get("type") == "dropdowns":
            d = copy.deepcopy(dynamic)
            x, y, w, h = p["grid"]
            d.update(id=pid, gridPos={"h": h, "w": w, "x": x, "y": y}, title=p.get("title", d["title"]))
            if p.get("signals"):
                keys = [s if isinstance(s, str) else s["key"] for s in p["signals"]]
                frames = sorted({"_".join(k.split("_")[:6]) for k in keys if KEY_RE.match(k)})
                variables["message"]["current"] = {"selected": True, "text": frames, "value": frames}
                variables["signal"]["current"] = {"selected": True, "text": keys, "value": keys}
            if p.get("color"):
                d["fieldConfig"]["defaults"]["color"] = {"mode": "fixed", "fixedColor": p["color"]}
            panels.append(deep_merge(d, p.get("grafana")))
        else:
            panels.append(build_panel(p, pid, lookup_choices))
    dash["panels"] = panels
    text = json.dumps(dash, indent=2, ensure_ascii=False)
    Path(args.out).write_text(text + "\n", encoding="utf-8")
    print(f"Wrote {args.out} ({len(panels)} panels, {len(text.encode()) // 1024} KB). Next: validate, then deploy.")
    return 0


# ---------------------------------------------------------------------------
# validate / show
# ---------------------------------------------------------------------------

def load_json(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            return json.load(f)
    except json.JSONDecodeError as e:
        sys.exit(f"{path}: invalid JSON: {e}")
    except OSError as e:
        sys.exit(f"{path}: {e.strerror}")


def refresh_seconds(text):
    m = re.fullmatch(r"(\d+)([smhd])", str(text or ""))
    return int(m[1]) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m[2]] if m else None


def boxes(panels):
    out = []
    for i, p in enumerate(panels):
        g = p.get("gridPos") if isinstance(p, dict) else None
        if isinstance(g, dict) and all(isinstance(g.get(k), int) for k in ("x", "y", "w", "h")):
            out.append((i, p, g))
    return out


def dashboard_problems(d):
    errors, warns = [], []
    for k in ("uid", "title", "schemaVersion", "panels", "templating", "time"):
        if k not in d:
            errors.append(f"missing top-level '{k}'")
    if errors:
        return errors, warns
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", str(d["uid"])):
        errors.append(f"uid {d['uid']!r}: 1-40 letters, digits, '-' or '_'")
    if (refresh_seconds(d.get("refresh")) or 5) < 5:
        errors.append(f"refresh {d.get('refresh')!r}: Grafana's minimum is 5s")
    variables = {v.get("name"): v for v in (d.get("templating") or {}).get("list") or [] if isinstance(v, dict)}
    expected = {"device": "csselectronics-cansub-datasource", "channel": "channels()",
                "message": "messages(${channel})", "signal": "signals(${message})"}
    for name, query in expected.items():
        if (variables.get(name) or {}).get("query") != query:
            errors.append(f"templating: variable '{name}' with query {query!r} from the template is missing or changed")
    panels = d["panels"] if isinstance(d["panels"], list) else []
    ids = [p.get("id") for p in panels if isinstance(p, dict)]
    for pid in {i for i in ids if ids.count(i) > 1}:
        errors.append(f"duplicate panel id {pid}")
    titles = [p.get("title") for p in panels if isinstance(p, dict) and p.get("title")]
    for title in sorted({t for t in titles if titles.count(t) > 1}):
        warns.append(f"several panels are titled {title!r}; give each a distinct title")
    dynamic = 0
    for p in panels:
        where = f"panel {p.get('id')} '{p.get('title', '')}'"
        t = p.get("type")
        if t not in OPTION_KEYS and t not in OTHER_PANEL_TYPES:
            errors.append(f"{where}: unknown panel type {t!r}")
            continue
        if t in OTHER_PANEL_TYPES:
            warns.append(f"{where}: panel type {t!r} is not covered by this skill's checks")
        for k in (p.get("options") or {}):
            if t in OPTION_KEYS and k not in OPTION_KEYS[t]:
                warns.append(f"{where}: option {k!r} is not a {t} option (misspelt?)")
        if not isinstance(p.get("gridPos"), dict):
            errors.append(f"{where}: no gridPos")
        if t == "text":
            content = (p.get("options") or {}).get("content", "")
            if len(content) > 150_000:
                warns.append(f"{where}: {len(content) // 1024} KB of content; keep images under 100 KB")
            continue
        if t == "row":
            continue
        if p.get("datasource") != DS_REF:
            errors.append(f"{where}: datasource must be {json.dumps(DS_REF)} so it follows the CANsub dropdown")
        targets = p.get("targets") or []
        if not targets:
            errors.append(f"{where}: no targets (signals)")
        refs = [tg.get("refId") for tg in targets]
        if len(set(refs)) != len(refs):
            errors.append(f"{where}: duplicate refId")
        for tg in targets:
            key = tg.get("signalKey", "")
            if key == "$signal":
                dynamic += 1
            elif not KEY_RE.match(key) and not key.startswith("$"):
                errors.append(f"{where}: signalKey {key!r} is not a signal key (run signals for the exact keys)")
            if tg.get("datasource") not in (None, DS_REF):
                errors.append(f"{where}: target datasource must be {json.dumps(DS_REF)}")
    if dynamic != 1:
        errors.append(f"{dynamic} panels use $signal; keep exactly one (the template's dropdowns panel)")
    placed = boxes(panels)
    for i, p, g in placed:
        where = f"panel {p.get('id')} '{p.get('title', '')}'"
        if g["x"] < 0 or g["w"] < 1 or g["h"] < 1 or g["x"] + g["w"] > GRID_COLUMNS:
            errors.append(f"{where}: gridPos x{g['x']} w{g['w']} must fit 24 columns")
        for j, q, h in placed:
            if j < i and g["x"] < h["x"] + h["w"] and h["x"] < g["x"] + g["w"] and g["y"] < h["y"] + h["h"] \
                    and h["y"] < g["y"] + g["h"]:
                errors.append(f"{where}: overlaps panel {q.get('id')}; Grafana would push one of them down")
        if g["y"] > 0 and not any(j != i and h["x"] < g["x"] + g["w"] and g["x"] < h["x"] + h["w"]
                                  and h["y"] <= g["y"] - 1 < h["y"] + h["h"] for j, q, h in placed):
            warns.append(f"{where}: empty grid row above it (y {g['y'] - 1}); Grafana moves it up")
    return errors, warns


def cmd_validate(args):
    d = load_json(args.file)
    if not isinstance(d, dict):
        print("FAIL: top level must be a JSON object (the dashboard)")
        return 1
    if "dashboard" in d and "panels" not in d:
        d = d["dashboard"]
    errors, warns = dashboard_problems(d)
    if args.trace:
        found = collect_signals(pick_datasource(args.datasource), args.trace, args.as_bus)["signals"]
        present = {s["key"] for s in found}
        for p in d.get("panels") or []:
            for tg in p.get("targets") or []:
                key = tg.get("signalKey", "")
                if KEY_RE.match(key) and key not in present:
                    warns.append(f"panel {p.get('id')} '{p.get('title', '')}': {key} not found in the trace")
    for e in errors:
        print(f"ERROR   {e}")
    for w in warns:
        print(f"WARNING {w}")
    print(f"{'FAIL' if errors else 'OK'}: {len(errors)} error(s), {len(warns)} warning(s)")
    return 1 if errors else 0


def cmd_show(args):
    d = load_json(args.file)
    d = d.get("dashboard", d) if "panels" not in d else d
    placed = boxes(d.get("panels") or [])
    cells = {}
    for _, p, g in placed:
        for y in range(g["y"], g["y"] + g["h"]):
            for x in range(g["x"], min(g["x"] + g["w"], GRID_COLUMNS)):
                cells[(x, y)] = "##" if (x, y) in cells else str(p.get("id", "?"))[-2:]
    rows = max((y for _, y in cells), default=-1) + 1

    def line(yy):
        return "".join(cells.get((x, yy), ".").rjust(2) + " " for x in range(GRID_COLUMNS)).rstrip()
    print(f"{d.get('title')} (uid {d.get('uid')}), time {d.get('time', {}).get('from')}, refresh {d.get('refresh')}\n")
    print("      y | " + "".join(f"{x:<3}" if x % 4 == 0 else "   " for x in range(GRID_COLUMNS)).rstrip())
    start = 0
    for y in range(rows):
        if y + 1 < rows and line(y) == line(y + 1):
            continue
        print(f"{f'{start}-{y}' if y > start else str(start):>7} | {line(y)}")
        start = y + 1
    print(f"\nTotal height {rows} rows (about {rows * 38} px)\n")
    for _, p, g in sorted(placed, key=lambda t: t[1].get("id", 0)):
        image = p.get("type") == "text" and "<img" in (p.get("options") or {}).get("content", "")
        kind = "image" if image else p.get("type", "?")
        print(f"{p.get('id'):>3} {kind:<14} x{g['x']} y{g['y']} w{g['w']} h{g['h']}  \"{p.get('title', '')}\"")
        for tg in p.get("targets") or []:
            alias = (tg.get("alias") or "").strip("​")
            print(f"      {tg.get('signalKey')}{'  as ' + alias if alias else ''}")
    return 0


# ---------------------------------------------------------------------------
# deploy
# ---------------------------------------------------------------------------

def cmd_deploy(args):
    d = load_json(args.file)
    errors, _ = dashboard_problems(d)
    if errors:
        sys.exit("Not deployed: validate reports errors. Fix them first.")
    folder_uid = None
    if args.folder:
        folders = grafana("GET", "/api/folders?limit=1000") or []
        folder = next((f for f in folders if f.get("title") == args.folder), None)
        if folder is None:
            folder = grafana("POST", "/api/folders", {"title": args.folder})
            print(f"Created folder '{args.folder}'")
        folder_uid = folder["uid"]
    d.pop("id", None)
    body = {"dashboard": d, "overwrite": True, "message": "create-grafana-cansub-dashboards"}
    if folder_uid:
        body["folderUid"] = folder_uid
    r = grafana("POST", "/api/dashboards/db", body)
    base = os.environ.get("GRAFANA_URL", "http://localhost:3000").rstrip("/")
    print(f"Deployed '{d.get('title')}' (version {r.get('version')}): {base}{r.get('url')}")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("datasources", help="list the CANsub data sources and their DBC files").set_defaults(fn=cmd_datasources)

    s = sub.add_parser("signals", help="list signal keys and value ranges found in a trace")
    s.add_argument("trace", help="raw trace CSV (webCAN or python-can-cansub)")
    s.add_argument("--datasource", help="uid of the CANsub data source (default: the only or the default one)")
    s.add_argument("--as-bus", type=int, choices=[1, 2, 3, 4], help="treat every frame as received on this channel")
    s.add_argument("--dedupe", action="store_true", help="one key per signal (best source address); +N marks the others")
    s.add_argument("--grep", help="only keys or message names matching this regular expression (case-insensitive)")
    which = s.add_mutually_exclusive_group()
    which.add_argument("--constant", action="store_true", help="also signals whose value never changes")
    which.add_argument("--all", action="store_true", help="also constant signals and those never within the DBC min/max")
    s.add_argument("--json", action="store_true", help="JSON output")
    s.add_argument("-o", "--out", help="with --json: write to this file")
    s.set_defaults(fn=cmd_signals)

    b = sub.add_parser("build", help="build dashboard JSON from a compact spec")
    b.add_argument("spec", help="dashboard spec JSON (see SKILL.md)")
    b.add_argument("-o", "--out", required=True, help="dashboard JSON to write")
    b.add_argument("--datasource", help="data source uid (default: the spec's 'datasource', else as for signals)")
    b.set_defaults(fn=cmd_build)

    v = sub.add_parser("validate", help="check a dashboard JSON file")
    v.add_argument("file")
    v.add_argument("--trace", help="also check that every signal key occurs in this trace CSV")
    v.add_argument("--datasource", help="data source uid for --trace (default as for signals)")
    v.add_argument("--as-bus", type=int, choices=[1, 2, 3, 4], help="as for signals")
    v.set_defaults(fn=cmd_validate)

    sh = sub.add_parser("show", help="draw a dashboard's grid as text")
    sh.add_argument("file")
    sh.set_defaults(fn=cmd_show)

    d = sub.add_parser("deploy", help="save a dashboard in Grafana (overwrites one with the same uid)")
    d.add_argument("file")
    d.add_argument("--folder", default="CANsub", help="Grafana folder (created if missing; default CANsub)")
    d.set_defaults(fn=cmd_deploy)

    args = ap.parse_args()
    sys.stdout.reconfigure(errors="replace")  # e.g. a Windows console that cannot print a DBC text
    sys.exit(args.fn(args))


if __name__ == "__main__":
    main()
