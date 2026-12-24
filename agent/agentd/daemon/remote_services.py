import json


def earlier_addresses(path, now):
    """now, {service: address}, with those an earlier version kept in the file at path as where it last used each credential.
    A file that does not read names none, so no credential goes out by it."""
    try:
        return {**now, **{service: entry["url"] for service, entry in json.loads(path.read_text(encoding="utf-8")).items()}}
    except FileNotFoundError:
        return now
    except (OSError, ValueError):
        return dict.fromkeys(now, "unknown")
