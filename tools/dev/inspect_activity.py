#!/usr/bin/env python3
"""Inspect an existing backend state directory from the command line. No daemon or write access required."""
import argparse
from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import sqlite3


STORES = ("agentd.sqlite", "activity.sqlite", "attention.sqlite", "timeline.sqlite",
          "character-agent/runs.sqlite", "character-agent/files/character-workspace.sqlite")


def read_only(path):
    """Keep the live WAL visible. Quote any '?' and '#' in the directory name before adding URI options."""
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)


def summary(args):
    stores = {}
    for name in STORES:
        path = args.directory / name
        info = stores[name] = {}
        try:
            info["bytes"] = path.stat().st_size
            try:
                info["wal_bytes"] = path.with_name(path.name + "-wal").stat().st_size
            except FileNotFoundError:
                info["wal_bytes"] = 0
            with closing(read_only(path)) as db:
                info["journal"] = db.execute("PRAGMA journal_mode").fetchone()[0]
                info["version"] = db.execute("PRAGMA user_version").fetchone()[0]
                if args.check:
                    info["quick_check"] = db.execute("PRAGMA quick_check").fetchone()[0]
                if name == "activity.sqlite":
                    info["events"], info["turns"], info["epochs"] = db.execute(
                        "SELECT count(*), count(DISTINCT turn_id), count(DISTINCT producer_epoch) FROM trace_events").fetchone()
                if name == "agentd.sqlite":
                    info["history"], info["unlinked"] = db.execute(
                        "SELECT count(*), count(*) FILTER (WHERE c.id IS NULL) FROM history_turns h"
                        " LEFT JOIN conversation_turns t USING(event_id) LEFT JOIN conversations c ON c.id=t.conversation_id").fetchone()
        except FileNotFoundError:
            info["missing"] = True
        except (OSError, sqlite3.Error) as error:
            info["error"] = str(error)
    sizes = [p.stat().st_size for p in args.directory.glob("*.json") if p.is_file() and not p.is_symlink()]
    return {"stores": stores, "top_level_json": {"files": len(sizes), "bytes": sum(sizes)}}


def timestamp(value):
    value = datetime.fromisoformat(value)
    if value.utcoffset() is None:
        raise argparse.ArgumentTypeError("include the UTC offset in the timestamp")
    return value.timestamp()


def events(args):
    where, values = [], []
    for predicate, value in (
            ("trace_id IN (SELECT trace_id FROM trace_events WHERE turn_id=?)", args.turn),
            ("trace_id=?", args.trace), ("event_id=?", args.event), ("producer_epoch=?", args.epoch),
            ("stored_at>=?", args.since), ("stored_at<?", args.until), ("id<?", args.before)):
        if value is not None:
            where.append(predicate)
            values.append(value)
    if args.kind:
        where.append("kind IN (" + ",".join("?" * len(args.kind)) + ")")
        values.extend(args.kind)
    # Keep text, heads, error messages, tool arguments and other free-form attributes out of the result.
    columns = ["id", "t_wall", "producer", "producer_epoch", "seq", "event_id", "trace_id", "turn_id", "kind", "status"]
    columns += [f"json_extract(event, '$.{key}') AS {key}" for key in ("causation_id", "span_id", "parent_span_id", "duration_ms")]
    columns += ["CASE WHEN kind='turn.settled' THEN json_extract(event, '$.attrs.error_code') END AS error_code",
                "CASE WHEN kind='turn.settled' THEN json_extract(event, '$.attrs.state') END AS state",
                "CASE WHEN kind IN ('trace.dropped','behavior.refused_repeats') THEN json_extract(event, '$.attrs.count') END AS count"]
    if args.behavior:
        columns += [f"CASE WHEN kind GLOB 'behavior.*' OR kind GLOB 'motion.*' THEN json_extract(event, '$.attrs.{key}') END AS {key}" for key in
                    ("behavior_id", "behavior_type", "phase", "clip", "layer", "why", "reason", "trigger_event")]
    sql = f"SELECT {', '.join(columns)} FROM trace_events"
    if where:
        sql += " WHERE " + " AND ".join(where)
    with closing(read_only(args.directory / "activity.sqlite")) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(sql + " ORDER BY id DESC LIMIT ?", (*values, args.limit + 1)).fetchall()
    return {"before": rows[args.limit - 1]["id"] if len(rows) > args.limit else None,
            "events": [{k: row[k] for k in row.keys() if row[k] is not None} for row in reversed(rows[:args.limit])]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    overview = commands.add_parser("summary", help="show database and JSON sizes without reading any chat text")
    overview.add_argument("directory", type=Path)
    overview.add_argument("--check", action="store_true", help="also run SQLite quick_check on each database")
    overview.set_defaults(run=summary)
    query = commands.add_parser("events", help="read the latest matching events in insertion order")
    query.add_argument("directory", type=Path)
    query.add_argument("--turn", help="include all events of traces linked to this turn")
    query.add_argument("--trace", help="exact trace id")
    query.add_argument("--event", help="exact event id, for example the causation_id of another event")
    query.add_argument("--kind", action="append", help="event kind, repeat to include another kind")
    query.add_argument("--epoch", type=int, help="producer epoch")
    query.add_argument("--since", type=timestamp, help="inclusive ISO timestamp with UTC offset")
    query.add_argument("--until", type=timestamp, help="exclusive ISO timestamp with UTC offset")
    query.add_argument("--before", type=int, help="exclusive row id returned by the previous page")
    query.add_argument("--limit", type=int, default=50)
    query.add_argument("--behavior", action="store_true", help="also include local action names, layers and reasons")
    query.set_defaults(run=events)
    args = parser.parse_args(argv)
    if not args.directory.is_dir():
        parser.error("expected a backend state directory")
    if args.run is events and args.limit < 1:
        parser.error("limit must be positive")
    try:
        print(json.dumps(args.run(args), indent=2, ensure_ascii=False))
    except (OSError, sqlite3.Error, OverflowError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
