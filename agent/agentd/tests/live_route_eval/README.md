# Live collaboration routing evaluation

It scores where the app sends the labelled requests of `utterances.jsonl`: the stop, takeover and no-look phrases, written
addresses and fully dictated forms are decided on the device, and the model decides the rest. It does not exercise capture,
redaction, the permission checks or real actions.

It calls a paid API. Set `LIVE_EVAL_KEY` in the environment and run it from `agent/agentd/tests`. It sends the text and the session
state of each request the device does not decide, once per run. Check the fixture and the run count before you accept the
cost. `--model full` tests the full model. The file `--out` names also holds each answer and the raw responses.

    ../../.venv/bin/python3 -I live_route_eval/run.py --model mini --runs 1 --i-accept-cost --out model.json

Compare `route_accuracy`, `view_accuracy`, `when_accuracy`, `limit_accuracy` and the confusion table. Open the
entry IDs under `danger` to inspect unintended actions or screen access, missed stops, corrections delayed until
after an action, and a send, payment or deletion taken as asked for (`told_unsaid`) or not forbidden (`ban_missed`).
