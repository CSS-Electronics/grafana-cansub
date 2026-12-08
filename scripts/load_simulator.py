"""Run the CANsub simulator with a busy CAN1 for the CPU check (scripts/cpu-check.mjs).

CAN1 carries the CANmod.input messages of the provisioned DBC (IDs 1-5, which the
"CANsub CPU check" dashboard plots) plus filler IDs it does not plot, at about
--fps frames per second in total. Most frames are filler, as on a real bus where a
dashboard shows a few messages out of many.

Run it with the simulator's Python, from the python-can-cansub-simulator folder:
    venv\\Scripts\\python <this repo>\\scripts\\load_simulator.py [--fps 2000] [--ids 100]
The simulator then serves https://localhost:5000.
"""

import argparse
from time import sleep

import can
from python_can_cansub_simulator import CanSubSimulator

CANMOD_IDS = [1, 2, 3, 5]  # Digital1To8, Analog1To4, Analog5To8, Pulse8Bit1To8


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--fps", type=int, default=2000, help="frames per second on CAN1 (default 2000)")
    parser.add_argument("--ids", type=int, default=100, help="CAN IDs on CAN1, CANmod.input included (default 100)")
    parser.add_argument("--port", type=int, default=5000)
    args = parser.parse_args()

    ids = CANMOD_IDS + [0x100 + i for i in range(max(0, args.ids - len(CANMOD_IDS)))]
    period = len(ids) / args.fps
    with CanSubSimulator(channel=[1, 2], port=args.port) as bus:
        sleep(2)
        tasks = []
        for n, can_id in enumerate(ids):
            # Varying bytes, so the plotted signals are not flat lines.
            data = [(n * 37 + i * 11) & 0xFF for i in range(8)]
            msg = can.Message(channel=1, arbitration_id=can_id, is_extended_id=False, data=data)
            tasks.append(bus.send_periodic(msgs=msg, period=period, autostart=True))
        print(f"CAN1: {len(ids)} IDs every {period * 1000:.0f} ms = {args.fps} frames/s. Ctrl+C stops.")
        try:
            while True:
                sleep(1)
        except KeyboardInterrupt:
            pass
        for task in tasks:
            task.stop()


if __name__ == "__main__":
    main()
