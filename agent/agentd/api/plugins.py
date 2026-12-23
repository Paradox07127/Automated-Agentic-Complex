"""GET /plugins, POST /plugins/install and /plugins/install/<token>, PUT and DELETE /plugins/<id> and
POST /plugins/<id>/actions/<action>: the one table of built-in and user plug-ins, and the user's own plug-ins' import,
switch, settings, removal and actions. Built-ins keep their config.json switch, which takes effect at agentd's restart."""
import os

from infra import plugins
from infra.plugins_generated import PLUGINS
from models import plugin_state
from plugins import actions
from plugins.manifest import PluginError, text

BUILTIN_FIELDS = ("id", "icon", "section", "entries", "default", "requires", "permissions", "outbound", "cost")
# A PluginError's own text (kept in logs and the table's `reason`) to the error table code the page words.
REFUSED = {"invalid_package: archive": "plugin_not_archive", "invalid_package: kind": "plugin_unsupported_kind",
           "invalid_package: bytes": "plugin_too_large", "invalid_package: files": "plugin_too_many_files",
           "invalid_package: link": "plugin_has_link", "invalid_manifest: plugin.json": "plugin_manifest_missing",
           "invalid_manifest: id": "plugin_invalid_id", "state_unreadable": "state_unreadable"}


def table(server):
    """GET /plugins body: {"plugins": built-ins in plugins.json order, then user plug-ins by name, "usage", "at"}."""
    state = plugin_state.collect(server)
    builtins = [{**{key: entry[key] for key in BUILTIN_FIELDS}, "kind": "builtin", "on": plugins.switched(entry["id"]),
                 **state["plugins"][entry["id"]]} for entry in PLUGINS]
    language = server.reply_language_now()
    users = sorted(server.user_plugins.entries(), key=lambda entry: (text(entry["name"], language).casefold(), entry["id"]))
    return {"plugins": builtins + users, "usage": state["usage"], "at": state["at"]}


def refused(error):
    """The 400 body of a PluginError: its code, and the manifest field or setting key as `detail`."""
    reason = str(error)
    if reason in REFUSED:
        return {"error": REFUSED[reason]}
    kind, _, detail = reason.partition(": ")
    return {"error": {"invalid_manifest": "plugin_invalid_manifest", "invalid_setting": "plugin_invalid_setting"}[kind],
            "detail": detail}


class PluginsMixin:
    def _plugins_get(self):
        return self.json(200, table(self.server))

    def _plugins_install(self, body):
        path = body["path"]
        if not os.path.isabs(path):
            return self.json(400, {"error": "invalid_payload"})
        if not os.path.exists(path):
            return self.json(404, {"error": "not_found"})
        try:
            return self.json(200, self.server.user_plugins.stage(path))
        except PluginError as error:
            return self.json(400, refused(error))

    def _plugins_install_decision(self, token, body):
        store = self.server.user_plugins
        if not body["confirm"]:
            return self.json(200, {"cancelled": True}) if store.cancel(token) else self.json(404, {"error": "unknown_token"})
        try:
            plugin_id = store.confirm(token)
        except PluginError as error:
            return self.json(400, refused(error))
        if plugin_id is None:
            return self.json(404, {"error": "unknown_token"})
        return self.json(200, {"plugin": store.entry(plugin_id)})

    def _plugin_put(self, plugin_id):
        store = self.server.user_plugins
        if store.installed(plugin_id) is None:
            return self.json(404, {"error": "unknown_plugin"})
        body = self.body()
        if not body:  # the schema names both keys optional; one of them must come
            return self.json(400, {"error": "invalid_payload"})
        try:
            return self.json(200, store.set(plugin_id, on=body.get("on"), settings=body.get("settings")))
        except PluginError as error:
            return self.json(400, refused(error))

    def _plugin_delete(self, plugin_id):
        try:
            removed = self.server.user_plugins.remove(plugin_id)
        except PluginError as error:
            return self.json(400, refused(error))
        if not removed:
            return self.json(404, {"error": "unknown_plugin"})
        return self.json(200, {"removed": plugin_id})

    def _plugin_action(self, plugin_id, action_id, body):
        return self.json(*actions.run(self.server, plugin_id, action_id, typed=body.get("typed"), quote=body.get("quote"),
                                      look_window=body.get("look_window")))
