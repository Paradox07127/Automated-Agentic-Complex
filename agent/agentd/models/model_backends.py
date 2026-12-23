import copy
import json
from pathlib import Path
import re
import threading
import time
from urllib.parse import urlparse

import httpx

from fsutil import atomic_write_json
from models.model_auth import ChatGPTAuth, RESOURCE, read_json
from character_agent.harness.pi_config import user_models_path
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
    "compatible": {"model": "", **_BUDGET,
                   "supports_images": False, "context_window": 128000, "reasoning": False},
    "pi_catalog": {"model": "", "base_url": "", "pi_provider": "", **_BUDGET},
    "chatgpt": {"model": "", "base_url": RESOURCE, **_BUDGET},
}
LISTS_OWN_MODELS = ("compatible", "chatgpt")
LIMITS = {"subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable"}


def check_response(response, key, signed_in):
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
    """The context window an Ollama-style server holds model loaded with (GET /api/ps); None when it cannot be read."""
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


def user_providers():
    """{id: entry} of the providers whose key is written in the user's own Pi models.json; never the app's own services."""
    try:
        text = user_models_path().read_text(encoding="utf-8-sig")
        # Pi takes // comments and trailing commas.
        text = re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*', lambda m: m[1] or "", text)
        text = re.sub(r'("(?:\\.|[^"\\])*")|,(\s*[}\]])', lambda m: m[1] or m[2], text)
        # "$NAME" and "!command" name a key kept elsewhere.
        return {name: entry for name, entry in json.loads(text)["providers"].items()
                if name not in DEFAULTS and entry.get("apiKey") and entry["apiKey"][0] not in "$!"}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # The parser's own words quote the file, keys included.
        raise ModelError("pi_models_unreadable") from None


class ModelSettings:
    def __init__(self, directory, secrets, llm_url=None, llm_ensurer=None):
        """llm_url: the compatible API's address, None when off; llm_ensurer: starts that API, or None."""
        self.secrets = secrets
        self.llm_url, self.llm_ensurer = llm_url, llm_ensurer
        self.directory = Path(directory)
        self.path = model_settings(self.directory)
        self.lock = threading.RLock()
        self.data, self.error, self.broken = self._load(start=True)
        self._moved = set()  # providers clear_key could not clear: their saved key goes nowhere this run
        self._cleared = set()
        self.key_saved = None
        self.auth = ChatGPTAuth(directory, secrets)

    def _load(self, start=False):
        error, stored, broken = None, None, {}
        try:
            stored = _read(self.path)
        except (ModelError, ValueError) as failure:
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
                        broken[provider] = saved
                        continue
                    config.update({field: saved[field] for field in fields if field in saved})
                    if "key_refs" in config:
                        config["key_refs"] = {slot: ref for slot, ref in config["key_refs"].items()
                                              if isinstance(ref, str) and ref.startswith("provider-")}
                        if provider == "compatible" and start:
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
        return {**data, "backends": {**data["backends"], **copy.deepcopy(broken)}}

    def _unreadable(self):
        return self.error or ("settings_unreadable" if self.data["provider"] in self.broken else None)

    def _key(self, provider, config):
        if provider in self._moved:
            return ""
        if provider == "compatible" and config.get("key_url") != self.llm_url:
            return ""  # a compatible key goes only to the address it was saved for
        ref = config.get("key_refs", {}).get(config.get("pi_provider", provider))
        value = self.secrets.get(ref) if ref else None
        return value.decode() if value else ""

    def user_key(self, name):
        """Whether Pi's provider name runs with the key in the user's own Pi config: the app has none for it."""
        return bool(name) and name not in self.data["backends"]["pi_catalog"].get("key_refs", {}) and name in user_providers()

    def on_this_computer(self, provider):
        """Whether the model of Pi's provider, "" for the connection, runs on this computer."""
        with self.lock:
            provider = provider or self.data["provider"]
            config = self.data["backends"].get(provider, {})
        if provider == "compatible":
            return is_loopback(self.llm_url or "")
        try:
            user = user_providers().get(config.get("pi_provider", provider), {})
        except ModelError:
            return False
        return is_loopback(user.get("baseUrl") or config.get("base_url") or "")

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
        self._recover()
        data = self.snapshot()
        for config in data["backends"].values():
            config["has_key"] = bool(config.pop("api_key", None))
        pi = data["backends"]["pi_catalog"]
        try:
            pi["user_key"] = self.user_key(pi["pi_provider"])
        except ModelError:
            pi["user_key"] = False
        pi["has_key"] = pi["has_key"] or pi["user_key"]
        with self.lock:
            cleared = sorted(self._cleared | {slot for slot in self._moved if slot in self.data["backends"][slot].get("key_refs", {})})
        return {**data, "chatgpt": self.auth.state(), "error": self._unreadable(),
                **({"key_cleared": cleared} if cleared else {})}

    def save(self, body):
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
                    raise ModelError(self.error) from None
                except ValueError:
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
                    config.update(pi_provider=name, model="")
            key_value, moved = None, False
            if provider == "compatible" and "base_url" in body:
                raise ModelError("invalid_base_url")
            for key in ("model", "base_url", "api_key"):
                if key in body:
                    if len(body[key]) > (8192 if key == "api_key" else 1024):
                        raise ModelError("invalid_" + key)
                    if key == "api_key":
                        key_value = body[key].strip()
                    else:
                        config[key] = body[key].strip()
            if "max_output_tokens" in body:
                budget = body["max_output_tokens"]
                if not 128 <= budget <= 32768:
                    raise ModelError("invalid_output_budget")
                config["max_output_tokens"] = budget
            if "reasoning_effort" in body:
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
            if moved and old_ref:
                self._cleared.add(provider)
            elif not moved and key_value is not None:
                self._cleared.discard(provider)
            if key_value is not None and provider in self._moved:
                self._moved.discard(provider)
                if provider == "compatible" and self.key_saved:
                    self.key_saved()
        return self.public()

    def clear_key(self, slot):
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
        if provider == "pi_catalog" and self.user_key(config["pi_provider"]):
            config["user_key"] = True
        elif not key and provider != "compatible":
            raise ModelError("missing_api_key")
        return provider, config, key

    def llm_ready(self, cancelled=lambda: False, timeout=None):
        """timeout: seconds, None for the ensure's own limit. False soon after cancelled() turns true."""
        if self.llm_ensurer is None:
            return True
        self.llm_ensurer.request()
        deadline = time.monotonic() + (service_ensure.TIMEOUT if timeout is None else min(timeout, service_ensure.TIMEOUT))
        while not cancelled():
            step = min(0.1, max(0.0, deadline - time.monotonic()))
            waited = time.monotonic()
            if self.llm_ensurer.wait_ready(step):
                return True
            if time.monotonic() >= deadline or time.monotonic() - waited < step / 2:
                return False
        return False

    def catalog(self, pi_models):
        """pi_models(Pi provider id or None): the SDK's offline catalog."""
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
