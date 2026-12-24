import json


def earlier_addresses(path, now):
    """now, {service: address}, with those an earlier version kept in the file at path as where it last used each credential.
    Of a damaged file they are ones no service has, so no credential goes out."""
    try:
        return {**now, **{service: str(entry["url"]) for service, entry in json.loads(path.read_text(encoding="utf-8")).items()}}
    except FileNotFoundError:
        return now
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        return dict.fromkeys(now, "unknown:")
