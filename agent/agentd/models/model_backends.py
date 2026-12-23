"""pi's provider credentials and default connection; every model call runs as a character kernel session."""
import copy
from pathlib import Path
import threading
import time
from urllib.parse import urlparse

import httpx

from fsutil import atomic_write_json
from models.model_auth import ChatGPTAuth, RESOURCE, read_json
import re

from character_agent.harness.pi_config import THINKING_LEVELS
from character_agent.harness.transport import classify_failure, failure_detail
from character_agent.services.providers import DEEPSEEK_BASE_URL, XAI_BASE_URL
from infra import service_ensure
from infra.secrets import ModelError, setting_secret
from infra.paths import model_settings
from infra.set_aside import set_aside
from infra.tokens import ensure_state_dir
from infra.urls import api_url_problem, is_loopback

_BUDGET = {"max_output_tokens": 4096, "reasoning_effort": ""}
DEFAULTS = {
    "anthropic": {"model": "claude-haiku-5-5", "base_url": "https://api.anthropic.com", **_BUDGET},
    "deepseek": {"model": "deepseek-flash", "base_url": DEEPSEEK_BASE_URL, **_BUDGET},
    "xai": {"model": "", "base_url": XAI_BASE_URL, **_BUDGET},
    "openai": {"model": "", "base_url": RESOURCE, **_BUDGET},
    # Its address is agentd's --llm-url. supports_images, context_window, reasoning: Pi's defaults for a model
    # without a catalog entry.
    "compatible": {"model": "", **_BUDGET,
                   "supports_images": False, "context_window": 128000, "reasoning": False},
    # Another provider of Pi's catalog, named by `pi_provider`.
    "pi_catalog": {"model": "", "base_url": "", "pi_provider": "", **_BUDGET},
    "chatgpt": {"model": "", "base_url": RESOURCE, **_BUDGET},
}
# Services that list their own /models; Pi's offline catalog lists the others.
LISTS_OWN_MODELS = ("compatible", "chatgpt")
LIMITS = {"subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable"}


def check_response(response, key, signed_in):
    """A failed model list as a ModelError: a rejected key (signed_in: an expired account sign-in), a spent quota,
    a rate or load limit, else model_list_unavailable; its detail is the request, the HTTP status and the service's own text."""
    if response.is_success:
        return
    detail = failure_detail(f"GET {response.request.url} -> HTTP {response.status_code}: {response.text}", (key,))
    code = None
    try:
        code = response.json().get("error", {}).get("code")
    except (ValueError, AttributeError):
        pass
    if code in LIMITS:
        raise ModelError(code, detail)
    found = classify_failure(response.text, status=response.status_code)["code"]
    if found in ("quota_exhausted", "rate_limited", "provider_overloaded"):
        raise ModelError(found, detail)
    rejected = "auth_expired" if signed_in else "credentials_rejected"
    raise ModelError({"auth_expired": rejected, "access_denied": "model_access_denied"}.get(
        found, "model_list_unavailable"), detail)


def served_window(base_url, model):
    """The context window an Ollama-style server at the compatible API base_url (its /v1 optional) holds model loaded
    with, from GET /api/ps; None when that cannot be read: no such route, the model not loaded, no positive count."""
    root = base_url.rstrip("/")
    url = (root[:-3] if root.endswith("/v1") else root) + "/api/ps"
    try:
        # A request to this machine never goes through the environment's proxy.
        response = httpx.get(url, timeout=2, trust_env=not is_loopback(url))
        rows = response.json().get("models") if response.is_success else None
    except (httpx.HTTPError, ValueError, AttributeError):
        return None
    tagged = lambda name: name if ":" in name.rsplit("/", 1)[-1] else name + ":latest"  # noqa: E731
    for row in rows if isinstance(rows, list) else []:
        names = [row.get(key) for key in ("name", "model")] if isinstance(row, dict) else []
        if model and tagged(model) in [tagged(name) for name in names if isinstance(name, str)]:
            window = row.get("context_length")
            return window if type(window) is int and window > 0 else None
    return None


def _read(path):
    """The settings file's object, None without a file; ValueError when it is no object of entries."""
    stored = read_json(path, None)
    if stored is not None and not (isinstance(stored, dict) and isinstance(stored.get("backends", {}), dict)):
        raise ValueError("settings_unreadable")
    return stored


class ModelSettings:
    def __init__(self, directory, secrets, llm_url=None, llm_ensurer=None):
        """llm_url: --llm-url, the compatible API's address, None when it is off; llm_ensurer: the ServiceEnsurer that
        starts that API before each use, or None."""
        self.secrets = secrets
        self.llm_url, self.llm_ensurer = llm_url, llm_ensurer
        self.directory = Path(directory)
        self.path = model_settings(self.directory)
        self.lock = threading.RLock()
        self.data, self.error, self.broken = self._load(start=True)
        self._moved = set()  # providers clear_key could not clear: their saved key goes nowhere this run
        self._cleared = set()  # providers whose saved key clear_key removed, until a key is saved for them
        self.key_saved = None  # () once the user saves the compatible key clear_key could not clear, for this run's address
        self.auth = ChatGPTAuth(directory, secrets)

    def _load(self, start=False):
        """(data, error, broken): error is the file's own, broken each provider whose own entry did not read, with that entry.
        start: the read at agentd's start, before a moved --llm-url clears the compatible key."""
        error, stored, broken = None, None, {}
        try:
            stored = _read(self.path)
        except (ModelError, ValueError) as failure:
            # Run on defaults with model calls disabled until the file reads again or save() rewrites it.
            error = str(failure) if isinstance(failure, ModelError) else "settings_unreadable"
        defaults = {"provider": "chatgpt", "backends": copy.deepcopy(DEFAULTS)}
        data = copy.deepcopy(defaults)
        if isinstance(stored, dict):
            data["provider"] = stored.get("provider", defaults["provider"])
            backends = stored.get("backends")
            if isinstance(backends, dict):
                for provider, config in data["backends"].items():
                    fields = (*config, "key_refs", "key_url")
                    saved = backends.get(provider, {})
                    if not isinstance(saved, dict) or not isinstance(saved.get("key_refs", {}), dict) or any(
                            field in saved and type(saved[field]) is not type(config[field]) for field in config) or not isinstance(
                            saved.get("key_url"), (str, type(None))):
                        # This entry stays at its defaults and only its provider is off; the others load and stay usable.
                        broken[provider] = saved
                        continue
                    config.update({field: saved[field] for field in fields if field in saved})
                    if "key_refs" in config:
                        # Keys live in the secret store under names save() made.
                        config["key_refs"] = {slot: ref for slot, ref in config["key_refs"].items()
                                              if isinstance(ref, str) and ref.startswith("provider-")}
                        if provider == "compatible" and start:
                            # A key saved without its address: the start's own, as the move check right after sees it.
                            config.setdefault("key_url", self.llm_url)
            if not isinstance(data["provider"], str) or data["provider"] not in DEFAULTS:
                data["provider"], error = defaults["provider"], error or "settings_unreadable"
        # A key for these services only ever goes to the service's own address.
        data["backends"]["chatgpt"]["base_url"] = RESOURCE
        data["backends"]["deepseek"]["base_url"] = DEEPSEEK_BASE_URL
        return data, error, broken

    def _recover(self):
        with self.lock:
            if self.error:
                data, error, broken = self._load()
                if error is None:
                    self.data, self.error, self.broken = data, None, broken

    @staticmethod
    def _with_broken(data, broken):
        """data to write, each entry that did not read put back as it was in the file."""
        return {**data, "backends": {**data["backends"], **copy.deepcopy(broken)}}

    def _unreadable(self):
        """The code that keeps the saved provider from use: the file's own error, or its entry not reading."""
        return self.error or ("settings_unreadable" if self.data["provider"] in self.broken else None)

    def _key(self, provider, config):
        if provider in self._moved:
            return ""
        if provider == "compatible" and config.get("key_url") != self.llm_url:
            return ""  # a compatible key goes only to the address it was saved for
        ref = config.get("key_refs", {}).get(config.get("pi_provider", provider))
        value = self.secrets.get(ref) if ref else None
        return value.decode() if value else ""

    def snapshot(self):
        with self.lock:
            data = copy.deepcopy(self.data)
            for provider, config in data["backends"].items():
                key = self._key(provider, config)
                config.pop("key_refs", None)
                config.pop("key_url", None)
                if key:
                    config["api_key"] = key
            return data

    def public(self):
        """key_cleared, only while true: a moved address removed the key saved for the old one (clear_key), or
        withholds it this run, and no key was saved for that provider since."""
        self._recover()
        data = self.snapshot()
        for config in data["backends"].values():
            config["has_key"] = bool(config.pop("api_key", None))
        with self.lock:
            cleared = self._cleared or any(slot in self.data["backends"][slot].get("key_refs", {}) for slot in self._moved)
        return {**data, "chatgpt": self.auth.state(), "error": self._unreadable(),
                **({"key_cleared": True} if cleared else {})}

    def save(self, body):
        """A body with `api_key` or `clear_key` and none of the connection's fields (`pi_provider` picks Pi's catalog slot; unknown
        keys are ignored) writes that one key slot,
        leaving the active provider and Pi's catalog choice as they are; any other body also makes its provider the active one.
        Answers public() with key_cleared: a new address dropped the key saved for the old one."""
        if not isinstance(body, dict) or body.get("provider") not in DEFAULTS:
            raise ModelError("invalid_provider")
        provider = body["provider"]
        key_only = ("api_key" in body or body.get("clear_key") is True) and not any(key in body for key in (
            "model", "base_url", "max_output_tokens", "reasoning_effort", "supports_images", "context_window", "reasoning"))
        self._recover()
        with self.lock:
            damaged = False
            if self.error:
                try:
                    _read(self.path)
                except ModelError:
                    # It cannot be opened: a save would write defaults over every provider in it.
                    raise ModelError(self.error) from None
                except ValueError:
                    # Past reading: kept aside below, and the file then holds this save on the defaults.
                    damaged = True
            updated = copy.deepcopy(self.data)
            config = updated["backends"][provider]
            host = urlparse(config.get("base_url", "")).hostname
            slot = config.get("pi_provider", provider)
            if provider == "pi_catalog" and "pi_provider" in body:
                name = body["pi_provider"]
                if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", name):
                    raise ModelError("invalid_pi_provider")
                slot = name
                if name != config["pi_provider"] and not key_only:
                    # Model ids belong to one provider.
                    config.update(pi_provider=name, model="")
            key_value, moved = None, False
            if provider == "compatible" and "base_url" in body:
                raise ModelError("invalid_base_url")
            for key in ("model", "base_url", "api_key"):
                if key in body:
                    if not isinstance(body[key], str) or len(body[key]) > (8192 if key == "api_key" else 1024):
                        raise ModelError("invalid_" + key)
                    if key == "api_key":
                        key_value = body[key].strip()
                    else:
                        config[key] = body[key].strip()
            if "max_output_tokens" in body:
                budget = body["max_output_tokens"]
                if type(budget) is not int or not 128 <= budget <= 32768:
                    raise ModelError("invalid_output_budget")
                config["max_output_tokens"] = budget
            if "reasoning_effort" in body:
                if body["reasoning_effort"] not in ("", *THINKING_LEVELS):
                    raise ModelError("invalid_reasoning_effort")
                config["reasoning_effort"] = body["reasoning_effort"]
            if provider == "compatible" and "supports_images" in body:
                if type(body["supports_images"]) is not bool:
                    raise ModelError("invalid_supports_images")
                config["supports_images"] = body["supports_images"]
            if provider == "compatible" and "context_window" in body:
                if type(body["context_window"]) is not int or not 1024 <= body["context_window"] <= 10_000_000:
                    raise ModelError("invalid_context_window")
                config["context_window"] = body["context_window"]
            if provider == "compatible" and "reasoning" in body:
                if type(body["reasoning"]) is not bool:
                    raise ModelError("invalid_reasoning")
                config["reasoning"] = body["reasoning"]
            if body.get("clear_key") is True:
                key_value = ""
            if provider == "chatgpt":
                config["base_url"] = RESOURCE  # OAuth tokens only ever go to the public OpenAI endpoint
                key_value = None
            if provider == "deepseek":
                config["base_url"] = DEEPSEEK_BASE_URL
            if provider == "pi_catalog":
                # Pi's catalog has each provider's address; a key goes to the chosen provider's own slot.
                if key_value is not None and not slot:
                    raise ModelError("invalid_pi_provider")
                config["base_url"] = ""
            elif provider != "compatible":
                if api_url_problem(config["base_url"]):
                    raise ModelError("invalid_base_url")
                if urlparse(config["base_url"]).hostname != host and "api_key" not in body:
                    key_value, moved = "", True  # a stored key never follows the URL to another host
                config["base_url"] = config["base_url"].rstrip("/")
            if not key_only:
                updated["provider"] = provider
            ensure_state_dir(self.path.parent)
            if damaged:
                try:
                    set_aside(self.path)
                except OSError:
                    raise ModelError(self.error) from None
            old_ref = config.get("key_refs", {}).get(slot)
            with setting_secret(self.secrets, old_ref, "provider-", None if key_value is None else key_value.encode()) as ref:
                if ref:
                    config.setdefault("key_refs", {})[slot] = ref
                    if provider == "compatible" and key_value:
                        config["key_url"] = self.llm_url
                elif old_ref:
                    config["key_refs"].pop(slot)
                broken = {name: entry for name, entry in self.broken.items() if name != provider}
                atomic_write_json(self.path, self._with_broken(updated, broken), ensure_ascii=False)
            self.data = updated
            self.error, self.broken = None, broken
            if key_value is not None:
                self._cleared.discard(provider)
            if key_value is not None and provider in self._moved:
                self._moved.discard(provider)  # a key saved now is for this run's address
                if provider == "compatible" and self.key_saved:
                    self.key_saved()
        return {**self.public(), "key_cleared": moved and bool(old_ref)}

    def clear_key(self, slot):
        """Remove the key saved in slot, a provider id of DEFAULTS; False, removing nothing, while the file or slot's
        entry does not read: then the key saved there is not used this run, and the next start decides."""
        with self.lock:
            if self.error or slot in self.broken:
                self._moved.add(slot)
                return False
            updated = copy.deepcopy(self.data)
            refs = updated["backends"][slot].get("key_refs", {})
            if slot in refs:
                with setting_secret(self.secrets, refs.pop(slot), "provider-", b""):
                    atomic_write_json(self.path, self._with_broken(updated, self.broken), ensure_ascii=False)
                self.data = updated
                self._cleared.add(slot)
            return True

    def connection(self):
        """(provider, config, key) of the saved provider."""
        self._recover()
        with self.lock:
            if self._unreadable():
                raise ModelError(self._unreadable())
            provider = self.data["provider"]
            config = self.data["backends"][provider].copy()
            key = self._key(provider, config)
            config.pop("key_refs", None)
            config.pop("key_url", None)
        if provider == "chatgpt":
            key = self.auth.access_token()
        if not key and provider != "compatible":
            raise ModelError("missing_api_key")
        return provider, config, key

    def llm_ready(self, cancelled=lambda: False, timeout=None):
        """Whether the compatible API can take a request: True without an ensurer, else once its ensure answered
        ready within timeout seconds (None: the ensure's own limit). False soon after cancelled() turns true."""
        if self.llm_ensurer is None:
            return True
        self.llm_ensurer.request()
        deadline = time.monotonic() + (service_ensure.TIMEOUT if timeout is None else min(timeout, service_ensure.TIMEOUT))
        while not cancelled():
            step = min(0.1, max(0.0, deadline - time.monotonic()))
            waited = time.monotonic()
            if self.llm_ensurer.wait_ready(step):
                return True
            # wait_ready answers False before its timeout only once the ensure ended without ready; half a step
            # leaves room for timer slack.
            if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                return False
        return False

    def catalog(self, pi_models):
        """{providers, models} of the saved service. Pi's providers: `pi_models(Pi provider id or None)`, the SDK's
        offline catalog. A compatible API or ChatGPT: its own /models, without Pi's providers or model capabilities."""
        self._recover()
        with self.lock:
            if self._unreadable():
                raise ModelError(self._unreadable())
            data = self.data
        if data["provider"] not in LISTS_OWN_MODELS:
            pi = data["backends"]["pi_catalog"]["pi_provider"] or None if data["provider"] == "pi_catalog" else data["provider"]
            return pi_models(pi)
        provider, config, key = self.connection()
        if provider == "compatible":
            if self.llm_url is None:
                raise ModelError("llm_service_off")
            if not self.llm_ready():
                ensurer = self.llm_ensurer
                raise ModelError("llm_ensure_failed", failure_detail(f"{ensurer.script} ensure on {ensurer.host}: {ensurer.why or 'no answer'}"))
        url = (self.llm_url if provider == "compatible" else config["base_url"]) + "/models"
        headers = {"Authorization": "Bearer " + key} if key else {}
        max_bytes = 4 * 1024 * 1024
        try:
            # A request to this machine never goes through the environment's proxy.
            with httpx.stream("GET", url, headers=headers, timeout=20, trust_env=not is_loopback(url)) as raw:
                chunks, total = [], 0
                for chunk in raw.iter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        raise ModelError("model_list_unavailable", failure_detail(
                            f"GET {url} -> HTTP {raw.status_code} response too large", (key,)))
                    chunks.append(chunk)
                response = httpx.Response(raw.status_code, headers=raw.headers, content=b"".join(chunks),
                                          request=raw.request)
        except httpx.HTTPError as error:
            raise ModelError("provider_unreachable", failure_detail(f"GET {url}: {type(error).__name__}: {error}", (key,))) from None
        check_response(response, key, provider == "chatgpt")
        # An OpenAI-style {"data": [{"id"}]}, ChatGPT's {"models": [{"slug"}]}, or a bare list; rows without an id are left out.
        try:
            body = response.json()
        except ValueError:
            body = None
        rows = body.get("models" if provider == "chatgpt" else "data") if isinstance(body, dict) else body
        if not isinstance(rows, list):
            raise ModelError("model_list_unavailable", failure_detail(
                f"GET {url} -> HTTP {response.status_code} without a model list: {response.text}", (key,)))
        ident = "slug" if provider == "chatgpt" else "id"
        unknown = dict.fromkeys(("context_window", "max_tokens", "input", "reasoning", "thinking_levels", "priced"))
        return {"providers": [], "models": [{"id": m[ident], "name": m.get("display_name") or m[ident], **unknown}
                                            for m in rows if isinstance(m, dict) and isinstance(m.get(ident), str) and m[ident]
                                            and (provider != "chatgpt" or m.get("visibility") == "list")]}
