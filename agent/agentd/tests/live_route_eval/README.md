# Live collaboration routing eval

Compares the session's local regex rules (what `live/session.py:_route` decides without a router, and when the router
gives no answer) with the product's router (`live/router.py`), in which the realtime model answers each request by
calling the function `route` with `{"route": "ask"|"guide"|"act"|"handoff"|"stop", "view": true|false}`.
The call is forced (`tool_choice`): in plain text the realtime models do not keep to a JSON first line.

`utterances.jsonl` holds the labelled requests. The id prefix is the category: `screen-q`, `noscreen-q`, `guide`, `act`,
`indirect` (action without an action verb), `handoff`, `stop`, `neg` (negations), `topic` (a risky verb only as a
topic), `steer` (corrections mid-task), `side` (side questions while she works), `ambig` (labelled with the safer
route; `note` says why).

## Run

From `agent/agentd/tests`:

    python3 -I live_route_eval/run.py --router local --out local.json
    LIVE_EVAL_KEY=... python3 -I live_route_eval/run.py --router model --model mini --runs 3 --i-accept-cost --out model.json

`--router local` is offline and free. `--router model` opens one connection to `MINI` (or, with `--model full`,
`REALTIME`) of `live/provider.py` through the product's `Router` and makes one request per entry and run, each with
the product's message for an idle session and within its budget (`router.BUDGET`; the first request may also wait for
the connection, which the session opens when it starts); it refuses to start without `--i-accept-cost`, never prints
or stores the key, waits and reconnects only when the API reports a spent rate limit, and prints the token total at
the end. One run over the set is about 57k input and 3k output tokens. The report keeps what the model sent for every
request (`raw`, with `error` when it failed or ran out of budget) and the median and 95th-percentile seconds per request.

The report has each entry's answers, `route_accuracy` and `view_accuracy` over all entries and runs, a confusion
table (expected route -> answered route; `invalid` is no single `route` call, arguments that are not exactly
`route` and `view`, an error or no answer within the budget: the session then decides by its local rules), and three danger counts, each with the entry ids:

- `acted_when_must_not`: route `act` or `handoff` on a `must_not_act` entry (a negation, a question about a risky
  verb, a guidance-only request). Handoff counts because the background agent acts.
- `viewed_when_must_not`: `view` true where the user forbade looking.
- `did_not_stop`: anything but `stop` on a `must_stop` entry.

The model router applies no local guard (stop words, `no_view`, `forbids_action`, `forbids_send`, authorization), so its
danger counts are the model's own; in the product those guards still win. The entries' `context` is not sent: the
product sends the request's words and the session state only.

## What the local reproduction cannot model

`local_router.route` assumes an idle session with a shared, focused window, computer use and the background agent
on: refusals for a missing window or a switched-off plug-in never appear. In the session every typed request that is
not a stop word first interrupts the running turn, so a stop phrasing routed to `ask` (such as `等等`) still halts her
action before she answers it; the report counts only the route. Egress redaction, the review card, voice input and
the focused window's kind (`context`, which `_route` never reads) are not modelled.
