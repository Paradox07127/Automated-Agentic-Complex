from api.views import _incomplete
from voice.breeze_models import Busy


class VoiceModelsMixin:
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
        except OSError as error:
            return self.json(500, _incomplete(error))
        self.json(200, self.server.breeze_models.state())
