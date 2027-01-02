import copy
import json
from pathlib import Path
import re
import sys
import threading

import httpx

from fsutil import atomic_write_json
from models.model_auth import ChatGPTAuth, RESOURCE, read_json
from character_agent.harness.pi_config import user_models_path
from character_agent.harness.transport import classify_failure, failure_detail
from character_agent.services.providers import DEEPSEEK_BASE_URL, XAI_BASE_URL
from infra.inputs import clean_model_id, clean_secret, clean_url, valid_header_secret
from infra.platform import shell_quote
from infra.secrets import ModelError, setting_secret
from infra.paths import model_settings
from infra.set_aside import set_aside
from infra.tokens import ensure_state_dir
from infra.urls import api_url_problem, is_loopback, same_origin

DEFAULTS = {
    "anthropic": {"model": "claude-haiku-5-5", "base_url": "https://api.anthropic.com", "reasoning_effort": ""},
    "deepseek": {"model": "deepseek-flash", "base_url": DEEPSEEK_BASE_URL, "reasoning_effort": ""},
    "xai": {"model": "", "base_url": XAI_BASE_URL, "reasoning_effort": ""},
    "openai": {"model": "", "base_url": RESOURCE, "reasoning_effort": ""},
    "compatible": {"model": "", "reasoning_effort": "",
                   "supports_images": False, "context_window": 128000, "reasoning": False},
    "pi_catalog": {"model": "", "base_url": "", "pi_provider": "", "reasoning_effort": ""},
    "chatgpt": {"model": "", "base_url": RESOURCE, "reasoning_effort": ""},
}
# What a compatible API's server can say of its model; "chosen" in the saved settings names the ones the user set.
ABILITIES = ("supports_images", "context_window", "reasoning")
# key_url: the address the key was saved for; key_urls: {provider of Pi: the addresses it had then}.
PRIVATE = ("key_refs", "key_url", "key_urls", "chosen", "abilities_url")
MIN_WINDOW = 16384  # tokens: her persona and the descriptions of her tools fit
PROVIDER_SUFFIXES = {
    "openai": ("/chat/completions", "/responses"),
    "anthropic": ("/v1/messages", "/messages"),
}
KEY_SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "saved_key.py"
LIMITS = ("subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable")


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
    found = classify_failure(response.text, status=response.status_code, auth_source=None if signed_in else "api_key")["code"]
    if found in ("quota_exhausted", "rate_limited", "provider_overloaded", "auth_expired", "credentials_rejected"):
        raise ModelError(found, detail)
    raise ModelError("model_access_denied" if found == "access_denied" else "model_list_unavailable", detail)


def _ollama(method, base_url, route, **options):
    """An Ollama-style server's answer to its own API, an object; {} when it cannot be read."""
    root = base_url.rstrip("/")
    url = (root[:-3] if root.endswith("/v1") else root) + route
    try:
        # A request to this machine never goes through the environment's proxy.
        response = httpx.request(method, url, timeout=2, trust_env=not is_loopback(url), **options)
        body = response.json() if response.is_success else {}
    except (httpx.HTTPError, ValueError):
        return {}
    return body if isinstance(body, dict) else {}


def model_abilities(base_url, model):
    """ABILITIES of model as an Ollama-style server tells them (POST /api/show); {} when it does not."""
    shown = _ollama("POST", base_url, "/api/show", json={"model": model})
    told, info = shown.get("capabilities"), shown.get("model_info")
    found = {"supports_images": "vision" in told, "reasoning": "thinking" in told} if isinstance(told, list) else {}
    window = next((value for key, value in info.items() if key.endswith(".context_length")), None) if isinstance(info, dict) else None
    return {**found, "context_window": window} if type(window) is int and window > 0 else found


def served_window(base_url, model):
    """The context window an Ollama-style server holds model loaded with (GET /api/ps); None when it cannot be read."""
    rows = _ollama("GET", base_url, "/api/ps").get("models")
    tagged = lambda name: name if ":" in name.rsplit("/", 1)[-1] else name + ":latest"  # noqa: E731
    for row in rows if isinstance(rows, list) else []:
        names = [row.get(key) for key in ("name", "model")] if isinstance(row, dict) else []
        if model and tagged(model) in [tagged(name) for name in names if isinstance(name, str)]:
            window = row.get("context_length")
            return window if type(window) is int and window > 0 else None
    return None


def _read(path):
    """The settings file's object, {} without a file; ValueError when it is no object of entries."""
    stored = read_json(path, {})
    if not (isinstance(stored, dict) and isinstance(stored.get("backends", {}), dict)):
        raise ValueError("settings_unreadable")
    return stored


def user_providers():
    """{id: entry} of the providers in the user's own Pi models.json, excluding the app's own services."""
    try:
        text = user_models_path().read_text(encoding="utf-8-sig")
        # Pi takes // comments and trailing commas.
        text = re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*', lambda m: m[1] or "", text)
        text = re.sub(r'("(?:\\.|[^"\\])*")|,(\s*[}\]])', lambda m: m[1] or m[2], text)
        providers = {name: entry for name, entry in json.loads(text)["providers"].items() if name not in DEFAULTS}
        for entry in providers.values():
            models = entry.get("models") or []
            if not isinstance(models, list) or not all(isinstance(row.get("baseUrl") or "", str) for row in (entry, *models)):
                raise TypeError  # Pi takes nothing from such a file either
            # "$NAME" and "!command" name a key kept elsewhere.
            if entry.get("apiKey") and entry["apiKey"][0] in "$!":
                del entry["apiKey"]
        return providers
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # The parser's own words quote the file, keys included.
        raise ModelError("pi_models_unreadable") from None


def pi_address(entry, model):
    """Where model answers by entry, its provider in the user's Pi models.json."""
    return next((m for m in entry.get("models") or () if m.get("id") == model), {}).get("baseUrl") or entry.get("baseUrl") or ""


def pi_addresses(entry):
    """Every address the models of a provider answer at; "" stands for Pi's own."""
    return sorted({row.get("baseUrl") or entry.get("baseUrl") or "" for row in (entry, *(entry.get("models") or ()))})


def _forget_abilities(config):
    config.update({field: DEFAULTS["compatible"][field] for field in ABILITIES if field not in config.get("chosen", ())})
    config.pop("abilities_url", None)


class ModelSettings:
    def __init__(self, directory, secrets, llm_url=None):
        """llm_url: the compatible API's address, None when off."""
        self.directory, self.secrets = directory, secrets
        self.llm_url = llm_url
        self.path = model_settings(directory)
        self.lock = threading.RLock()
        self.data, self.error, self.broken = self._load()
        self.auth = ChatGPTAuth(directory, secrets)

    def _load(self):
        error, stored, broken = None, {}, {}
        try:
            stored = _read(self.path)
        except (ModelError, ValueError) as failure:
            error = str(failure) if isinstance(failure, ModelError) else "settings_unreadable"
        defaults = {"provider": "chatgpt", "backends": DEFAULTS}
        data = copy.deepcopy(defaults)
        data["provider"] = stored.get("provider", defaults["provider"])
        if "backends" in stored:
            for provider, config in data["backends"].items():
                fields = (*config, *PRIVATE)
                saved = stored["backends"].get(provider, {})
                if not isinstance(saved, dict) or not isinstance(saved.get("key_refs", {}), dict) \
                        or not isinstance(saved.get("key_urls", {}), dict) or any(
                        field in saved and type(saved[field]) is not type(config[field]) for field in config) or not isinstance(
                        saved.get("key_url"), (str, type(None))):
                    broken[provider] = saved
                    continue
                if provider == "compatible":
                    config["chosen"] = [field for field in ABILITIES if saved.get(field, config[field]) != config[field]]
                config.update({field: saved[field] for field in fields if field in saved})
                if provider == "compatible":
                    if config.get("abilities_url", self.llm_url) != self.llm_url:  # another server's are not known yet
                        _forget_abilities(config)
                    config["context_window"] = max(config["context_window"], MIN_WINDOW)
                if "key_refs" in config:
                    config["key_refs"] = {slot: ref for slot, ref in config["key_refs"].items()
                                          if isinstance(ref, str) and ref.startswith("provider-")}
                    if provider == "compatible" and config["key_refs"]:
                        config.setdefault("key_url", "")  # a key that names no address goes to none
        if not isinstance(data["provider"], str) or data["provider"] not in DEFAULTS:
            data["provider"], error = defaults["provider"], "settings_unreadable"
        # A key for these services only ever goes to the service's own address.
        data["backends"]["chatgpt"]["base_url"] = RESOURCE
        data["backends"]["deepseek"]["base_url"] = DEEPSEEK_BASE_URL
        return data, error, broken

    def _recover(self):
        with self.lock:
            if self.error or self.broken:
                data, error, broken = self._load()
                if self.error or error != "credential_permissions":  # else what is in memory is whole but for the broken entries
                    self.data, self.error, self.broken = data, error, broken

    @staticmethod
    def _with_broken(data, broken):
        return {**data, "backends": {**data["backends"], **broken}}

    def _unreadable(self):
        return self.error or ("settings_unreadable" if self.data["provider"] in self.broken else None)

    def _address(self, provider, config):
        return self.llm_url or "" if provider == "compatible" else config["base_url"]

    def _elsewhere(self, provider, config):
        """Whether the provider's key was saved for another address than the one it has now, so it goes nowhere."""
        if provider == "pi_catalog":
            name = config["pi_provider"]
            if name not in config.get("key_refs", {}) or (then := config.get("key_urls", {}).get(name)) is None:
                return False
            try:
                now = pi_addresses(user_providers().get(name, {}))
            except ModelError:  # connection() raises it
                return False
            return not all(url in then or any(same_origin(url, old) for old in then) for url in now)
        address = self._address(provider, config)
        return bool(config.get("key_refs")) and not same_origin(config.get("key_url", address), address)

    def _key(self, provider, config):
        if self._elsewhere(provider, config):
            return ""
        ref = config.get("key_refs", {}).get(config.get("pi_provider", provider))
        value = self.secrets.get(ref) if ref else None
        return value.decode() if value else ""

    def key_command(self, provider):
        """(a shell command that prints the key saved for the provider, the address it was saved for), for a program that runs on it.
        It names this one key: after another is saved, for another address maybe, it prints nothing."""
        with self.lock:
            config = self.data["backends"][provider]
            if not self._key(provider, config):
                raise ValueError("missing_provider_api_key")
            return " ".join(map(shell_quote, (sys.executable, "-I", "-B", str(KEY_SCRIPT), str(self.directory),
                                              config["key_refs"][provider]))), config["base_url"].rstrip("/")

    def openai_key(self):
        """The key saved for OpenAI's own address, "" when there is none."""
        with self.lock:
            config = self.data["backends"]["openai"]
            return self._key("openai", config) if config["base_url"] == RESOURCE else ""

    def user_key(self, name, providers=None):
        """Whether Pi's provider name runs with the key in the user's own Pi config: the app has none for it."""
        if not name or name in self.data["backends"]["pi_catalog"].get("key_refs", {}):
            return False
        return bool((user_providers() if providers is None else providers).get(name, {}).get("apiKey"))

    def on_this_computer(self, provider, model=""):
        """Whether model, "" for the saved one, of Pi's provider, "" for the connection, runs on this computer; None while it cannot be told."""
        with self.lock:
            provider = provider or self.data["provider"]
            config = self.data["backends"].get(provider, {})
            unread = self.error or provider in self.broken
        if provider == "compatible":
            return is_loopback(self.llm_url) if self.llm_url else None
        if unread:
            return None
        try:
            user = {} if config and provider != "pi_catalog" else user_providers().get(config.get("pi_provider", provider), {})
        except ModelError:
            return None
        return is_loopback(pi_address(user, model or config.get("model")) or config.get("base_url") or "")

    def snapshot(self):
        """The settings with each provider's key as api_key, or key_error when the store does not give it: saved_key() reads the two."""
        with self.lock:
            data = copy.deepcopy(self.data)
            for provider, config in data["backends"].items():
                try:
                    found = {"api_key": key} if (key := self._key(provider, config)) else {}
                except ModelError as error:
                    found = {"key_error": str(error)}
                for private in PRIVATE:
                    config.pop(private, None)
                config.update(found)
            return data

    def public(self):
        self._recover()
        data = self.snapshot()
        for config in data["backends"].values():
            config["has_key"] = bool(config.pop("api_key", None) or config.pop("key_error", None))
        pi = data["backends"]["pi_catalog"]
        try:
            pi["user_key"] = self.user_key(pi["pi_provider"])
        except ModelError:
            pi["user_key"] = False
        pi["has_key"] = pi["has_key"] or pi["user_key"]
        with self.lock:
            elsewhere = sorted(provider for provider, config in self.data["backends"].items() if self._elsewhere(provider, config))
        return {**data, "chatgpt": self.auth.state(), "error": self._unreadable(),
                **({"key_elsewhere": elsewhere} if elsewhere else {})}

    def save(self, body):
        provider = body["provider"]
        # Claude Code and Codex save theirs beside Pi, whose provider stays.
        key_only = ("api_key" in body or "base_url" in body or body.get("clear_key") is True) and not any(key in body for key in (
            "model", "reasoning_effort", *ABILITIES)) and not (provider == "pi_catalog" and "base_url" in body)
        self._recover()
        with self.lock:
            if self.error == "credential_permissions":
                raise ModelError(self.error)
            updated = copy.deepcopy(self.data)
            config = updated["backends"][provider]
            if provider == "pi_catalog":
                unplaced = config.get("key_refs", {}).keys() - config.get("key_urls", {}).keys()
                if unplaced and body.get("clear_key") is not True:
                    users = user_providers()
                    config.setdefault("key_urls", {}).update({name: pi_addresses(users.get(name, {})) for name in unplaced})
            elif config.get("key_refs"):
                config.setdefault("key_url", self._address(provider, config))
            slot = config.get("pi_provider", provider)
            if provider == "pi_catalog" and "pi_provider" in body:
                name = body["pi_provider"]
                if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", name):
                    raise ModelError("invalid_pi_provider")
                slot = name
                if name != config["pi_provider"] and not key_only:
                    config.update(pi_provider=name, model="")
            key_value = None
            if provider == "compatible":
                config["chosen"] = [field for field in ABILITIES if field in config.get("chosen", ()) or field in body]
                if body.get("model", config["model"]).strip() != config["model"]:  # another model's are not known yet
                    _forget_abilities(config)
                if "base_url" in body:
                    raise ModelError("invalid_base_url")
            for key in ("model", "base_url", "api_key"):
                if key in body:
                    if len(body[key]) > (8192 if key == "api_key" else 1024):
                        raise ModelError("invalid_" + key)
                    if key == "api_key":
                        key_value = clean_secret(body[key])
                        if not valid_header_secret(key_value):  # no request header carries it
                            raise ModelError("invalid_api_key")
                    elif key == "model":
                        config[key] = clean_model_id(body[key])
                    else:
                        cleaned = clean_url(body[key], endpoint_suffixes=PROVIDER_SUFFIXES.get(provider, ())) if body[key].strip() else ""
                        config[key] = cleaned
            if "reasoning_effort" in body:
                config["reasoning_effort"] = body["reasoning_effort"]
            if provider == "compatible":
                for field in ABILITIES:
                    if field in body:
                        value = body[field]
                        if type(value) is not type(DEFAULTS[provider][field]) or (
                                field == "context_window" and not MIN_WINDOW <= value <= 10_000_000):
                            raise ModelError("invalid_" + field)
                        config[field] = value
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
                config["base_url"] = config["base_url"].rstrip("/")
            if not key_only:
                updated["provider"] = provider
            ensure_state_dir(self.path.parent)
            if self.error:
                try:
                    set_aside(self.path)
                except OSError:
                    raise ModelError(self.error) from None
            old_ref = config.get("key_refs", {}).get(slot)
            with setting_secret(self.secrets, old_ref, "provider-", None if key_value is None else key_value.encode()) as ref:
                if ref:
                    config.setdefault("key_refs", {})[slot] = ref
                    if key_value and provider == "pi_catalog":
                        config.setdefault("key_urls", {})[slot] = pi_addresses(user_providers().get(slot, {}))
                    elif key_value:
                        config["key_url"] = self._address(provider, config)
                elif old_ref:
                    config["key_refs"].pop(slot)
                    config.get("key_urls", {}).pop(slot, None)
                broken = {name: entry for name, entry in self.broken.items() if name != provider}
                atomic_write_json(self.path, self._with_broken(updated, broken), ensure_ascii=False)
            self.data = updated
            self.error, self.broken = None, broken
        return self.public()

    def read_abilities(self):
        """Fills what the compatible API's server says its model can do, except what the user set. Returns whether that changed anything."""
        with self.lock:
            model, url = self.data["backends"]["compatible"]["model"], self.llm_url
            if self._unreadable() or not model or not url:
                return False
        told = model_abilities(url, model)
        with self.lock:
            updated = copy.deepcopy(self.data)
            config = updated["backends"]["compatible"]
            if config["model"] != model:
                return False
            if config.get("abilities_url", url) != url:
                _forget_abilities(config)
            config.update({field: value for field, value in told.items() if field not in config.get("chosen", ())})
            config["context_window"] = max(config["context_window"], MIN_WINDOW)
            changed = updated != self.data
            config["abilities_url"] = url
            if updated == self.data:
                return False
            atomic_write_json(self.path, self._with_broken(updated, self.broken), ensure_ascii=False)
            self.data = updated
        return changed

    def _selected(self):
        self._recover()
        with self.lock:
            if error := self._unreadable():
                raise ModelError(error)
            provider = self.data["provider"]
            config = self.data["backends"][provider].copy()
            key = self._key(provider, config)
            for private in ("key_refs", "key_url", "key_urls", "abilities_url"):
                config.pop(private, None)
            return provider, config, key

    def connection(self):
        """(provider, its settings, its key); for ChatGPT the saved token, which may be expired."""
        provider, config, key = self._selected()
        if provider == "chatgpt":
            key = self.auth.saved_token()
        if provider == "pi_catalog":
            providers = user_providers()
            config["user_models"] = config["pi_provider"] in providers
            config["user_key"] = self.user_key(config["pi_provider"], providers)
        if not key and provider != "compatible" and not config.get("user_key"):
            raise ModelError("missing_api_key")
        return provider, config, key

    @staticmethod
    def _listed(url, key, headers, field):
        """The rows of the model list at url, which are its answer's `field` or the whole answer."""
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
                # iter_bytes already decoded the Content-Encoding.
                response = httpx.Response(raw.status_code, content=b"".join(chunks), request=raw.request,
                                          headers={"Content-Type": raw.headers.get("Content-Type", "application/json")})
        except httpx.HTTPError as error:
            raise ModelError("provider_unreachable", failure_detail(f"GET {url}: {type(error).__name__}: {error}", (key,))) from None
        check_response(response, key, field == "models")
        try:
            body = response.json()
        except ValueError:
            body = None
        rows = body.get(field) if isinstance(body, dict) else body
        if not isinstance(rows, list):
            raise ModelError("model_list_unavailable", failure_detail(
                f"GET {url} -> HTTP {response.status_code} without a model list: {response.text}", (key,)))
        ident = "slug" if field == "models" else "id"
        return [{**row, "id": row[ident], "name": row.get("display_name") or row.get("name") or row[ident]}
                for row in rows if isinstance(row, dict) and isinstance(row.get(ident), str) and row[ident]]

    def catalog(self, pi_models, refresh=False):
        """pi_models(Pi provider id or None): the SDK's offline catalog. refresh: a service with a key is asked as well, for
        the models which that catalog lacks."""
        provider, config, key = self._selected()
        bearer = lambda key: {"Authorization": "Bearer " + key} if key else {}  # noqa: E731
        fact = lambda row, known: {"id": row["id"], "name": row["name"], **dict.fromkeys(  # noqa: E731
            ("context_window", "max_tokens", "input", "reasoning", "thinking_levels", "priced")), **known}
        if provider == "compatible":
            if self.llm_url is None:
                raise ModelError("llm_service_off")
            return {"providers": [], "models": [fact(row, {}) for row in self._listed(self.llm_url + "/models", key, bearer(key), "data")]}
        if provider == "chatgpt":
            key = self.auth.access_token()
            rows = self._listed(config["base_url"] + "/models", key, bearer(key), "models")
            known = {row["id"]: {name: row[name] for name in ("context_window", "max_tokens", "input", "reasoning", "thinking_levels")}
                     for row in pi_models("openai")["models"]}
            return {"providers": [], "models": [fact(row, known.get(row["id"], {})) for row in rows if row.get("visibility") == "list"]}
        listed = pi_models(config.get("pi_provider", provider) or None)
        usual = listed.pop("usual", None)
        if not (refresh and key and usual) or provider == "pi_catalog" and "user_models_error" in listed:
            return listed
        api, address = usual["api"], (config["base_url"] or usual["base_url"]).rstrip("/")
        if not address or "{" in address:  # one that Pi fills in from the environment
            return listed
        rows = self._listed(address + "/v1/models?limit=1000", key, {"x-api-key": key, "anthropic-version": "2023-06-01"}, "data") \
            if api == "anthropic-messages" else \
            self._listed(address + ("/v1" if api == "mistral-conversations" else "") + "/models", key, bearer(key), "data")
        here = {row["id"] for row in listed["models"]}
        more = sorted((row for row in rows if row["id"] not in here), reverse=True,
                      key=lambda row: row["created"] if type(row.get("created")) is int else 0)
        return {**listed, "models": [*listed["models"], *(fact(row, {}) for row in more)]}
