# Live collaboration routing evaluation

Run this diagnostic from `agent/agentd/tests` to compare routing decisions against the labelled requests in
`utterances.jsonl`. Use the offline mode for routine checks.

    ../../.venv/bin/python3 -I live_route_eval/run.py --router local --out local.json

The offline mode scores what happens when the router gives no answer: the stop, takeover and no-look
phrases, written addresses and a fully dictated form (a field with its quoted value, named buttons and the quoted
final text) still decide, and every other request is answered from the picture and never acts. It does not exercise
capture, redaction, permission checks or real actions.

## Optional paid run

Set `LIVE_EVAL_KEY` in the environment. The command below sends the fixture text and session state to the model
once per entry per run. Check the fixture and requested run count before accepting the cost. Use `--model full`
to test the full model. The report includes the raw responses, usage and latency.

    ../../.venv/bin/python3 -I live_route_eval/run.py --router model --model mini --runs 1 --i-accept-cost --out model.json

Compare `route_accuracy`, `view_accuracy`, `when_accuracy`, `limit_accuracy` and the confusion table. Open the
entry IDs under `danger` to inspect unintended actions or screen access, missed stops, corrections delayed until
after an action, and a send, payment or deletion taken as asked for (`told_unsaid`) or not forbidden (`ban_missed`). The model evaluation measures the router alone. The app applies local permission checks separately.
