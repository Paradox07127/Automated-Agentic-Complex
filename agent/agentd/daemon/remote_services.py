import json
import logging
from pathlib import Path

from fsutil import atomic_write_json

LOG = logging.getLogger("daemon.main")


def ensurer(args, service):
    """None without both of its arguments."""
    from infra.service_ensure import ServiceEnsurer
    host, script = getattr(args, f"{service}_ensure_host"), getattr(args, f"{service}_ensure_script")
    return ServiceEnsurer(service, host, script) if host and script else None


def service_endpoint(args, service):
    return {"url": getattr(args, f"{service}_url") or "", "ssh_host": getattr(args, f"{service}_ssh_host") or ""}


def clear_moved_credentials(state_dir, services):
    path = Path(state_dir) / "service-endpoints.json"
    try:
        recorded = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        recorded = {}
    except (OSError, ValueError):
        recorded = None
    if not isinstance(recorded, dict):
        LOG.warning("service-endpoints.json unreadable; taken as absent")
        recorded = {}
    for service, (endpoint, clear) in services.items():
        if service in recorded and recorded[service] != endpoint:
            if not clear():
                LOG.warning("%s endpoint changed; credential kept until its settings read", service)
                continue
            LOG.warning("%s endpoint changed; credential cleared", service)
        recorded[service] = endpoint
    atomic_write_json(path, recorded)


def record_endpoint(state_dir, service, endpoint):
    path = Path(state_dir) / "service-endpoints.json"
    try:
        recorded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if isinstance(recorded, dict):
        atomic_write_json(path, {**recorded, service: endpoint})
