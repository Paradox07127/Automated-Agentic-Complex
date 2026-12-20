"""Helpers posix.py and windows.py share; imports nothing from infra.platform."""


def _declare(function, restype, *argtypes):
    function.restype, function.argtypes = restype, argtypes


def _unavailable():
    # Imported here, not at the top: infra.platform loads without the rest of infra (tools/qa/test_artifact_smoke.py:79).
    from infra.secrets import ModelError
    return ModelError("secret_store_unavailable")
