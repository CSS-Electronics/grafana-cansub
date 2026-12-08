"""Send test traffic from one CANsub channel to another, for testing the plugin on a real CANsub.

Wire two channels together (e.g. CAN1 and CAN2 with termination), point the plugin at CAN1 and
send from CAN2. Needs python-can-cansub (pip install python-can-cansub cantools).

  py scripts/send_test_frames.py canmod <host> [seconds]   CANmod.input messages of the provisioned DBC, 10 Hz
  py scripts/send_test_frames.py tp <host> [seconds]       transport-protocol messages, 5 Hz:
      ISO-TP response on 0x7E8 (20 bytes, Value = 1000 + n in bytes 10-11),
      J1939 BAM for PGN 0xFECA from SA 0x00 (14 bytes, Value = 100 + n % 100 in byte 10),
      EEC1 from SA 0x00 (1000 +/- 500 rpm) and SA 0x03 (3000 +/- 800 rpm), as sine waves.
      The matching DBC files are ISOTP_DBC and J1939_DBC in src/testing/fixtures.ts.

<host> is the CANsub's hostname, e.g. 2c08fbb4-eth.local. Add --channel=N to send on another channel.
"""
import math
import pathlib
import random
import re
import sys
import time

import can

ROOT = pathlib.Path(__file__).resolve().parent.parent


def canmod_messages():
    import cantools

    yml = (ROOT / "provisioning" / "datasources" / "datasources.yml").read_text(encoding="utf-8")
    block = re.search(r"content: \|\n(.*)", yml, re.S).group(1)
    db = cantools.database.load_string("\n".join(line[16:] for line in block.splitlines()), "dbc")
    return [m for m in db.messages if m.length <= 8]


def send_canmod(bus, end):
    messages = canmod_messages()
    while time.time() < end:
        for m in messages:
            values = {
                s.name: random.uniform(s.minimum or 0, s.maximum if s.maximum is not None else 100) for s in m.signals
            }
            data = m.encode(values, strict=False)
            bus.send(can.Message(arbitration_id=m.frame_id, data=data, is_extended_id=m.is_extended_frame))
        time.sleep(0.1)


def send_tp(bus, end):
    n = 0
    while time.time() < end:
        value = 1000 + n
        payload = list(range(20))
        payload[10], payload[11] = value & 0xFF, value >> 8
        for data in ([0x10, 20] + payload[0:6], [0x21] + payload[6:13], [0x22] + payload[13:20]):
            bus.send(can.Message(arbitration_id=0x7E8, data=data, is_extended_id=False))
            time.sleep(0.005)
        payload = [0] * 14
        payload[10] = 100 + n % 100
        bus.send(can.Message(arbitration_id=0x1CECFF00, data=[0x20, 14, 0, 2, 0xFF, 0xCA, 0xFE, 0x00]))
        time.sleep(0.05)
        bus.send(can.Message(arbitration_id=0x1CEBFF00, data=[1] + payload[0:7]))
        time.sleep(0.05)
        bus.send(can.Message(arbitration_id=0x1CEBFF00, data=[2] + payload[7:14]))
        for sa, rpm in ((0x00, 1000 + 500 * math.sin(n / 10)), (0x03, 3000 + 800 * math.sin(n / 15))):
            raw = round(rpm * 8)
            bus.send(can.Message(arbitration_id=0x0CF00400 | sa, data=[0, 0, 0, raw & 0xFF, raw >> 8, 0, 0, 0]))
        n += 1
        time.sleep(0.2)


def wait_until_stopped(host, channel, timeout=30):
    """A channel reports 'stopped' only once its last client's queued frames are sent; wait for that."""
    import json
    import ssl
    import urllib.request

    context = ssl._create_unverified_context()  # the CANsub certificate may not be installed
    end = time.time() + timeout
    while True:
        with urllib.request.urlopen(f"https://{host}/api/can/{channel}", context=context, timeout=5) as response:
            state = json.load(response)["state"]
        if state == "stopped" or time.time() > end:
            return
        time.sleep(1)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    options = dict(a[2:].split("=", 1) for a in sys.argv[1:] if a.startswith("--") and "=" in a)
    if len(args) < 2 or args[0] not in ("canmod", "tp"):
        sys.exit(__doc__)
    mode, host = args[0], args[1]
    seconds = float(args[2]) if len(args) > 2 else 60
    channel = options.get("channel", "2")
    wait_until_stopped(host, channel)
    with can.Bus(interface="cansub", channel=f"{host}@{channel}", bitrate=500000) as bus:
        print(f"Sending {mode} frames on {host} CAN{channel} for {seconds:.0f} s")
        (send_canmod if mode == "canmod" else send_tp)(bus, time.time() + seconds)


if __name__ == "__main__":
    main()
