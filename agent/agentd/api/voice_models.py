"""GET /voice/models, POST /voice/models/download, /voice/models/cancel, /voice/models/import and
/voice/models/activate, and DELETE /voice/models/<id>: the Breeze model library (voice.breeze_models). Each answers
the library's state, but for import, which answers its started job."""
from api.views import _incomplete
from voice.breeze_models import Busy


def _field(body, key):
    """body[key] when body is an object whose key holds a non-empty string, else None."""
    value = body.get(key) if isinstance(body, dict) else None
    return value if isinstance(value, str) and value else None


class VoiceModelsMixin:
    def _voice_models(self):
        self.json(200, self.server.breeze_models.state())

    def _voice_models_download(self, body):
        model_id = _field(body, "id")
        if model_id is None:
            return self.json(400, {"error": "invalid_payload"})
        try:
            self.server.breeze_models.download(model_id)
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        except Busy:
            return self.json(409, {"error": "busy"})
        self.json(200, self.server.breeze_models.state())

    def _voice_models_cancel(self, body):
        self.server.breeze_models.cancel()
        self.json(200, self.server.breeze_models.state())

    def _voice_models_import(self, body):
        path = _field(body, "path")
        if path is None:
            return self.json(400, {"error": "invalid_payload"})
        try:
            job = self.server.breeze_models.import_file(path)
        except ValueError:
            return self.json(400, {"error": "invalid_payload"})
        except Busy:
            return self.json(409, {"error": "busy"})
        self.json(202, {"job": job.wire()})

    def _voice_models_activate(self, body):
        model_id = _field(body, "id")
        if model_id is None:
            return self.json(400, {"error": "invalid_payload"})
        try:
            self.server.breeze_models.activate(model_id)
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        self.json(200, self.server.breeze_models.state())

    def _voice_models_delete(self, model_id):
        try:
            self.server.breeze_models.delete(model_id)
        except KeyError:
            return self.json(404, {"error": "unknown_model"})
        except OSError as error:  # a file stays, held open or refused; the model stays listed
            return self.json(500, _incomplete(error))
        self.json(200, self.server.breeze_models.state())
