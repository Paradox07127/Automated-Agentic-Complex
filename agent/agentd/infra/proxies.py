"""The proxy variables of agentd's environment: its own requests and every program it starts read them."""
import os

NAMES = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")


def current():
    return {key: value for key, value in os.environ.items() if key.upper() in NAMES}


def replace(proxies):
    # Written before the old ones go: a request on another thread always finds a proxy.
    os.environ.update(proxies)
    kept = set(map(os.environ.encodekey, proxies))  # Windows keeps every name in upper case
    for key in current():
        if os.environ.encodekey(key) not in kept:
            os.environ.pop(key, None)
