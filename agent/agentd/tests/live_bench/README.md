# Live collaboration benchmark

Run this optional offline diagnostic from `agent/agentd/tests` with the same `AGENTD_DEV_CATALOG` as the
agentd tests. Use `--help` to list the scenarios under `scenarios/`.

    ../../.venv/bin/python3 -I live_bench/run.py --scenario wizard12 --runs 50 --out wizard12.json

The real session client talks to a scripted WebSocket server on loopback. Each scenario sets the request,
response timing and expected action results. The simulated host answers immediately. The timings exclude model
inference, physical capture, accessibility calls, microphone input, speech output and rendering.

Inspect `failures` before comparing median and P95 times in milliseconds. Failed runs remain in the timing
sample and cause a nonzero exit. The first run on a connection is cold and the rest are warm.
