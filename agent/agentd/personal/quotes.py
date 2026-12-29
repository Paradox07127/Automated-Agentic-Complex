import datetime
import json

QUOTE = "quote:"  # evidence: the chat words a fact was taken from, as quote:<their local date>:<words>; the date alone once they may not be kept
QUOTE_CHARS = 200


def quoted(words, at):
    return f"{QUOTE}{datetime.date.fromtimestamp(at).isoformat()}:{words.strip()[:QUOTE_CHARS]}"


def unquoted(evidence):
    """evidence with the dates of its quotes and not their words."""
    return [ref[:len(QUOTE) + 11] if ref.startswith(QUOTE) else ref for ref in evidence]


def forget_quotes(db, turns=None, jobs=()):
    """The words taken from these turns and written at these jobs go, with None those from any, and what the log of her own lines keeps of them; the facts stay.
    Runs in the caller's transaction."""
    blank = "UPDATE proactive_log SET text = '' WHERE channel = 'line'"
    if turns is None:
        db.execute(blank)
    else:
        db.execute(blank + " AND id IN (SELECT value FROM json_each(?))", (json.dumps(list(turns)),))
    sources = None if turns is None else {*(f"history:{turn}" for turn in turns), *(f"job:{job}" for job in jobs)}
    for row_id, fact_id, raw in db.execute("SELECT id, fact_id, evidence FROM facts WHERE instr(evidence, ?) > 0", (f'"{QUOTE}',)).fetchall():
        evidence = json.loads(raw)
        if sources is None or any(ref.startswith("role_run:") and ref[len("role_run:"):] in turns for ref in evidence):
            kept = unquoted(evidence)
        else:
            # The daily pass names no turn with a quote, only the day it was said.
            days = {day for source, day in db.execute("SELECT source_id, day FROM fact_sightings WHERE fact_id = ?", (fact_id,)) if source in sources}
            kept = [unquoted([ref])[0] if ref[len(QUOTE):len(QUOTE) + 10] in days else ref for ref in evidence]
        if kept != evidence:
            db.execute("UPDATE facts SET evidence = ? WHERE id = ?", (json.dumps(kept, ensure_ascii=False), row_id))
