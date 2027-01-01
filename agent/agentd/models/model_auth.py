"""App-owned Sign in with ChatGPT registrations. Tokens never leave agentd's protected storage."""
import base64
import contextlib
import copy
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler
import json
import logging
import os
from pathlib import Path
import secrets
import threading
import time
from urllib.parse import parse_qs, urlencode, urlparse
import uuid
import webbrowser

import httpx

from fsutil import atomic_write_json
from infra.local_server import LocalServer
from infra.secrets import ModelError
from infra.set_aside import move_aside
from infra.platform import lock_file, unlock_file
from infra.tokens import ensure_state_dir, read_token, secret_fd

LOG = logging.getLogger(__name__)
ISSUER = "https://auth.openai.com"
RESOURCE = "https://api.openai.com/v1"
SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"


def read_json(path, default):
    try:
        raw = read_token(path)
    except FileNotFoundError:
        return default
    except OSError as error:
        raise ModelError("credential_permissions") from error
    return json.loads(raw)


class ChatGPTAuth:
    def __init__(self, directory, secrets):
        self.secrets = secrets
        self.path = Path(directory) / "chatgpt-auth.json"
        self.lock = threading.RLock()
        # Held over a refresh's request. self.lock is held over none: a settings page or a readiness check never waits for one.
        self.refreshing = threading.Lock()
        self.pending = None
        self.error = None
        self.listener = self.expiry = None
        self.on_change = None
        self.data = fresh = {"host_id": "urn:uuid:" + str(uuid.uuid4()), "active": None, "profiles": {}}
        try:
            with self._storage():
                if self.data is fresh:  # no file yet
                    self._save()
        except (ModelError, OSError) as error:
            self.error = str(error) if isinstance(error, ModelError) else "credential_permissions"

    @contextlib.contextmanager
    def _alone(self, suffix):
        """One at a time among the agentd processes sharing this directory."""
        try:
            fd = secret_fd(str(self.path) + suffix, os.O_RDWR | os.O_CREAT)
        except OSError as error:
            raise ModelError("credential_permissions") from error
        try:
            lock_file(fd)
            try:
                yield
            finally:
                unlock_file(fd)
        finally:
            os.close(fd)

    @contextlib.contextmanager
    def _storage(self):
        with self._alone(".lock"):
            try:
                data = read_json(self.path, self.data)
                if not (isinstance(data, dict) and {"host_id", "active"} <= data.keys() and isinstance(data.get("profiles"), dict)
                        and all(isinstance(profile, dict) for profile in data["profiles"].values())):
                    raise ValueError
            except ValueError:
                move_aside(self.path)  # the next use starts from the accounts in memory
                raise ModelError("settings_unreadable") from None
            self.data, saved = data, copy.deepcopy(data)
            try:
                yield
            except OSError:  # what the file did not take is not so in memory either
                self.data = saved
                raise

    def _save(self):
        ensure_state_dir(self.path.parent)
        atomic_write_json(self.path, self.data, ensure_ascii=False)

    def state(self):
        with self.lock:
            profiles = []
            for key, profile in self.data["profiles"].items():
                try:
                    connected = self._connected(profile, self._credentials(key))
                except ModelError:  # signed in, and the store does not give the tokens: a run on this account says so
                    connected = "expires_at" in profile
                profiles.append({"id": key, "email": profile.get("email", ""),
                                 "connected": connected,
                                 "sharing": connected and "chatgpt.tokens.use.direct" in profile.get("scopes", [])})
            return {"active": self.data["active"], "pending": self.pending is not None,
                    "error": self.error, "profiles": profiles}

    def select(self, profile_id):
        with self.lock, self._storage():
            if profile_id not in self.data["profiles"]:
                raise ModelError("unknown_profile")
            self.data["active"] = profile_id
            self.error = None
            self._save()
        if self.on_change:
            self.on_change()

    def start(self, profile_id=None):
        with self.lock:
            if self.pending:
                raise ModelError("sign_in_pending")
            if profile_id and profile_id not in self.data["profiles"]:
                raise ModelError("unknown_profile")
            profile_id = profile_id or str(uuid.uuid4())
            profile = self.data["profiles"].get(profile_id, {})
            credentials = self._credentials(profile_id) if profile else {}
            auth = self

            class Callback(BaseHTTPRequestHandler):
                def log_message(self, *_):
                    pass  # callback queries contain credentials

                def do_GET(self):
                    url = urlparse(self.path)
                    if url.path != "/auth/callback":
                        self.send_error(404)
                        return
                    ok = auth.finish(parse_qs(url.query))
                    body = ("Sign-in complete. Return to Agentic Complex." if ok else
                            "Sign-in could not be completed. Return to Agentic Complex settings.").encode()
                    self.send_response(200 if ok else 400)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            self.listener = LocalServer(("127.0.0.1", 0), Callback)
            redirect = f"http://127.0.0.1:{self.listener.server_port}/auth/callback"
            state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
            self.pending = {"id": profile_id, "state": state, "nonce": nonce, "verifier": verifier,
                            "redirect": redirect, "client_id": profile.get("client_id"), "expires": time.time() + 180}
            self.error = None
            params = {"client_id": profile.get("client_id", "dynamic_agent_client"),
                      "ext_agent_host_id": self.data["host_id"], "response_type": "code", "redirect_uri": redirect,
                      "scope": SCOPE, "resource": RESOURCE, "state": state, "nonce": nonce,
                      "code_challenge_method": "S256",
                      "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")}
            if not profile.get("client_id"):
                params["agent_name_hint"] = "Agentic Complex"
            if credentials.get("id_token"):
                params["id_token_hint"] = credentials["id_token"]
            if profile.get("email"):
                params["login_hint"] = profile["email"]
            listener = self.listener
            threading.Thread(target=listener.serve_forever, daemon=True).start()
            self.expiry = threading.Timer(180, self._expire, args=(state,))
            self.expiry.daemon = True
            self.expiry.start()
            try:
                if not webbrowser.open(ISSUER + "/api/accounts/authorize?" + urlencode(params)):
                    raise ModelError("browser_unavailable")
                return self.state()
            except Exception as error:
                self.cancel()
                if isinstance(error, (OSError, webbrowser.Error)):
                    raise ModelError("browser_unavailable") from error
                raise

    def _expire(self, state):
        with self.lock:
            if self.pending and self.pending["state"] == state:
                self.error = "sign_in_expired"
                self.cancel()

    def cancel(self):
        with self.lock:
            self.pending = None
            listener, self.listener = self.listener, None
            if listener:
                self.expiry.cancel()

                def close():
                    listener.shutdown()
                    listener.server_close()
                threading.Thread(target=close, daemon=True).start()
        if self.on_change:
            self.on_change()

    @staticmethod
    def _token(form):
        try:
            response = httpx.post(ISSUER + "/api/accounts/oauth/token", data=form, timeout=25)
            if response.status_code != 200:
                raise ModelError("sign_in_required" if response.status_code in (400, 401) else "auth_unavailable")
            return response.json()
        except (httpx.HTTPError, ValueError):
            raise ModelError("auth_unavailable") from None

    @staticmethod
    def _identity(encoded, client_id, nonce):
        import jwt
        try:
            # Fixed trusted discovery URL; never trust an issuer or JWKS URL from the received token.
            discovery = httpx.get(ISSUER + "/.well-known/openid-configuration", timeout=15).json()
            jwks = discovery["jwks_uri"]
            if not jwks.startswith(ISSUER + "/") or discovery["issuer"] != ISSUER:
                raise ModelError("invalid_identity")
            key = jwt.PyJWKClient(jwks).get_signing_key_from_jwt(encoded)
        except (httpx.HTTPError, ValueError, jwt.PyJWKClientConnectionError):
            raise ModelError("auth_unavailable") from None
        claims = jwt.decode(encoded, key.key, algorithms=["RS256"], audience=client_id, issuer=ISSUER,
                            options={"require": ["exp", "iss", "aud", "sub", "nonce"]})
        if not hmac.compare_digest(claims["nonce"], nonce):
            raise ModelError("invalid_identity")
        return claims

    def finish(self, query):
        with self.lock:
            attempt = self.pending
            if not attempt or not attempt["state"] or not hmac.compare_digest(
                    query.get("state", [""])[0].encode(), attempt["state"].encode()):
                return False  # an unrelated callback must not consume the pending attempt
            attempt["state"] = None  # answered: the page loaded again redeems the code no second time, and it no longer expires
        ident = attempt["id"]
        try:
            if attempt["expires"] < time.time():
                raise ModelError("sign_in_expired")
            if query.get("error"):
                raise ModelError("sign_in_denied")
            client_id = query.get("client_id", [attempt["client_id"]])[0]
            if not client_id or client_id == "dynamic_agent_client" or (
                    attempt["client_id"] and client_id != attempt["client_id"]):
                raise ModelError("invalid_registration")
            code = query.get("code", [""])[0]
            if not code:
                raise ModelError("invalid_registration")
            # An answer without "scope" grants what was asked for.
            tokens = {"scope": SCOPE, **self._token({
                "grant_type": "authorization_code", "client_id": client_id, "code": code, "code_verifier": attempt["verifier"],
                "redirect_uri": attempt["redirect"], "resource": RESOURCE})}
            identity = self._identity(tokens["id_token"], client_id, attempt["nonce"])
            with self.lock, self._storage():
                if self.pending is not attempt:
                    return False  # canceled during the request: that stands
                profile = self.data["profiles"].get(ident, {})
                if profile.get("subject") and (identity["sub"] != profile["subject"] or identity["iss"] != profile["issuer"]):
                    raise ModelError("account_mismatch")
                updated = {**profile, "client_id": client_id}
                previous = self._credentials(ident)
                self._store_tokens(ident, updated, tokens, previous)
                updated.update(subject=identity["sub"], issuer=identity["iss"], email=identity.get("email", ""))
                self.data["profiles"][ident] = updated
                self.data["active"] = ident
                try:
                    self._save()
                except OSError:
                    try:  # the file still names the account as it was, or none
                        if previous:
                            self.secrets.put("chatgpt-" + ident, json.dumps(previous).encode())
                        else:
                            self.secrets.delete("chatgpt-" + ident)
                    except ModelError as error:
                        LOG.warning("secrets: a credential of a failed sign-in stayed in the store: %s", error)
                    raise
                self.error = None
                self.cancel()
                return True
        except Exception as error:
            import jwt
            if not isinstance(error, (ModelError, jwt.PyJWTError)):
                LOG.exception("chatgpt sign-in failed")
            with self.lock:
                if self.pending is attempt:
                    self.error = str(error) if isinstance(error, ModelError) else "invalid_identity"
                    self.cancel()
            return False

    def _credentials(self, profile_id):
        raw = self.secrets.get("chatgpt-" + profile_id)
        return json.loads(raw) if raw is not None else {}

    def _store_tokens(self, profile_id, profile, tokens, previous):
        try:
            scopes = tokens["scope"].split() if "scope" in tokens else profile["scopes"]
            expires_at = time.time() + int(tokens["expires_in"])
            usable = tokens["access_token"].strip() and tokens["token_type"].lower() == "bearer"
        except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
            usable = False
        if not usable:
            raise ModelError("invalid_token_response")
        profile.update(scopes=scopes, expires_at=expires_at)
        credentials = {key: tokens.get(key, previous.get(key)) for key in ("access_token", "refresh_token", "id_token")}
        self.secrets.put("chatgpt-" + profile_id, json.dumps(credentials).encode())
        return credentials

    @staticmethod
    def _fresh(profile, credentials):
        return bool(credentials.get("access_token")) and profile["expires_at"] > time.time() + 60

    def _connected(self, profile, credentials):
        return "expires_at" in profile and (bool(credentials.get("refresh_token")) or self._fresh(profile, credentials))

    def _active(self):
        """(id, profile, credentials) of the account in use; raises when a run cannot use it."""
        ident = self.data["active"]
        profile = self.data["profiles"].get(ident, {})
        credentials = self._credentials(ident) if profile else {}
        if not self._connected(profile, credentials):
            raise ModelError("sign_in_required")
        if "chatgpt.tokens.use.direct" not in profile.get("scopes", []):
            raise ModelError("plan_usage_not_enabled")
        return ident, profile, credentials

    def saved_token(self):
        """The token as it is saved, perhaps expired; asks nobody. Raises when access_token() could give none."""
        with self.lock:
            return self._active()[2]["access_token"]

    def access_token(self):
        """A token that works now, refreshed over the network when it is about to expire."""
        with self.refreshing, self._alone(".refresh.lock"):
            with self.lock, self._storage():
                ident, profile, credentials = self._active()
                if self._fresh(profile, credentials):
                    return credentials["access_token"]
            used = credentials["refresh_token"]
            tokens = refused = None
            try:
                tokens = self._token({"grant_type": "refresh_token", "client_id": profile["client_id"],
                                      "refresh_token": used, "resource": RESOURCE})
            except ModelError as error:
                if str(error) != "sign_in_required":
                    raise
                refused = error
            with self.lock, self._storage():
                profile, credentials = self.data["profiles"][ident], self._credentials(ident)
                # Signed out or in again during the request: that stands.
                if credentials.get("refresh_token") == used:
                    if refused:
                        del profile["expires_at"]
                    else:
                        updated = dict(profile)
                        credentials = self._store_tokens(ident, updated, tokens, credentials)
                        profile.update(updated)
                    self._save()
                if not self._connected(profile, credentials):
                    raise ModelError("sign_in_required")
                if "chatgpt.tokens.use.direct" not in profile["scopes"]:
                    raise ModelError("plan_usage_not_enabled")
                return credentials["access_token"]

    def logout(self, profile_id):
        """Signed out here at once; the service is asked to revoke the token after that."""
        with self.lock, self._storage():
            if self.pending:
                raise ModelError("sign_in_pending")
            profile = self.data["profiles"].get(profile_id)
            if profile is None:
                raise ModelError("unknown_profile")
            try:
                token = self._credentials(profile_id).get("refresh_token")
                revoked = not token
            except ModelError:  # it goes from here all the same; nothing can be revoked
                token, revoked = None, False
            client_id = profile["client_id"]
            self.secrets.delete("chatgpt-" + profile_id)
            for name in ("expires_at", "scopes"):
                profile.pop(name, None)
            self.error = None
            self._save()
        if token:
            try:
                url = httpx.get(ISSUER + "/.well-known/openid-configuration", timeout=15).json()["revocation_endpoint"]
                revoked = url.startswith(ISSUER + "/") and httpx.post(
                    url, data={"token": token, "token_type_hint": "refresh_token", "client_id": client_id},
                    timeout=15).status_code == 200
            except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
                pass
        return {"revoked": revoked}
