# Live collaboration benchmark

Times the live collaboration link (`agent/agentd/live/`) against a scripted model. `fake_realtime.py` is a
WebSocket server on 127.0.0.1 that answers the Realtime events the client sends and plays a timetable of text
deltas for every `response.create`. `run.py` opens a real `LiveSessions` on it (through `realtime.URL`, as the
unit tests do), sends one frame and one typed request per run, and fakes the native host: every named button
exists and every press reads back verified. Each run plays the timetables from the first. All runs of one call share one connection; the first is "cold".

## Scenarios

- `single_click`: one act request, one `["click","Review"]` at 180 ms and a final say. Measures submit to first
  frame sent, send to first token, first action, verified readback.
- `wizard12`: one act request naming twelve buttons; the model streams twelve clicks 40 ms apart. Measures how
  the per-step parse, dispatch and readback keep up with the stream (`submit_to_verified` per step).
- `ask`: one question; the answer streams as one say line in three pieces. Measures the read-only path to the
  first token.
- `eleven-lines`, `until`, `until-overshoot`: a wizard (`pages`) whose Next moves a "Step N of 12" line on, with a
  new picture after each press. Eleven Next lines in one reply; one Next per reply until a check; Next sent on past
  Step 12. `expect` holds the presses, verified steps, last page and end reason each run must show.
- `repeat-submit`: two Submit lines in one reply; the bench approves the card; the second is refused.

## Not measured

No real model latency or network, no speech synthesis or playback, no renderer, no native helper, capture or
accessibility work (the host fakes answer at once), no microphone or transcription.

## Run

From `agent/agentd/tests`, with `AGENTD_DEV_CATALOG` set as for the agentd tests:

    ../../.venv/bin/python3 -I live_bench/run.py --scenario wizard12 --runs 50 --out wizard12.json

The report lists, per timing name, count, median and P95 in ms: `samples` from `LiveSessions.measurements()`,
`turn` from each turn's end summary, both again split into `cold` and `warm`. Failed runs stay in the numbers and
are listed under `failures`; the exit status is 1 when any run failed.
