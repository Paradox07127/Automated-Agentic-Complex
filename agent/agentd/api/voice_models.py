from api.views import _incomplete
from infra.platform import USES_SENSEVOICE
from voice.breeze_models import Busy
from voice.voice_provider import base_wire


class VoiceModelsMixin:
    def _recognizer_model(self):
        wire = base_wire(self.server.recognizer_model, in_use=False)
        self.json(200, {
            **{key: wire[key] for key in ("state", "fraction", "bytes_done", "bytes_total", "reason", "version", "disk_bytes")},
            "used": USES_SENSEVOICE,
        })

    def _recognizer_model_download(self, body):
        self.server.recognizer_model.start()
        self._recognizer_model()

    def _recognizer_model_cancel(self, body):
        self.server.recognizer_model.cancel()
        self._recognizer_model()

    def _recognizer_model_delete(self):
        try:
            if not self.server.recognizer_model.delete(all_versions=True):
                return self.json(409, {"error": "busy"})
        except OSError as error:
            return self.json(500, _incomplete(error))
        self._recognizer_model()

    def _voice_models(self):
        self.json(200, self.server.breeze_models.state())

    def _voice_models_download(self, body):
        try:
            self.server.breeze_models.download(body["id"])
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        except Busy:
            return self.json(409, {"error": "busy"})
        self.json(200, self.server.breeze_models.state())

    def _voice_models_cancel(self, body):
        self.server.breeze_models.cancel()
        self.json(200, self.server.breeze_models.state())

    def _voice_models_import(self, body):
        try:
            job = self.server.breeze_models.import_file(body["path"])
        except ValueError:
            return self.json(400, {"error": "invalid_payload"})
        except Busy:
            return self.json(409, {"error": "busy"})
        self.json(202, {"job": job.wire()})

    def _voice_models_activate(self, body):
        try:
            self.server.breeze_models.activate(body["id"])
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        self.json(200, self.server.breeze_models.state())

    def _voice_models_delete(self, model_id):
        try:
            self.server.breeze_models.delete(model_id)
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        except Busy:
            return self.json(409, {"error": "busy"})
        except OSError as error:
            return self.json(500, _incomplete(error))
        self.json(200, self.server.breeze_models.state())
