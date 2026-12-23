"""Qwen3-8B GGUF text encoder for ARDY on llama.cpp's llama-server (Vulkan on Windows, Metal on macOS).

The embedding is Qwen3's last hidden state after its final norm, mean-pooled over the prompt's tokens and put through the
kimodo-qwen3-projection linear layer. One llama-server with `--embeddings --pooling none` answers both: /embedding returns
that hidden state per token, and /v1/chat/completions translates a Chinese prompt first.
"""
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.request

import numpy as np
from safetensors.numpy import load_file

from text_encoder_mlx import MAX_TOKENS, translate_messages, translation

CTX = 2048  # tokens: the translation turn or one embedded prompt of at most MAX_TOKENS
READY_S = 300.0  # seconds llama-server may take to load the model
REQUEST_S = 60.0


class LlamaQwen3Encoder:
    def __init__(self, server, model, projection):
        """Over a llama-server (the executable server) started now on model, a Qwen3-8B GGUF; llama.cpp fits the layers into
        free GPU memory."""
        sd = load_file(str(projection))
        self.proj_w, self.proj_b = sd['weight'].astype(np.float32), sd['bias'].astype(np.float32)
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        self.url, self.key = f'http://127.0.0.1:{port}', secrets.token_hex(16)
        self.proc = subprocess.Popen(
            [str(server), '-m', str(model), '--host', '127.0.0.1', '--port', str(port), '--embeddings', '--pooling', 'none',
             '-c', str(CTX), '-np', '1', '-b', str(MAX_TOKENS), '-ub', str(MAX_TOKENS), '--no-webui'],
            stdin=subprocess.DEVNULL, stdout=sys.stderr, env={**os.environ, 'LLAMA_API_KEY': self.key})
        try:
            if sys.platform == 'win32':
                kill_with_this_process(self.proc.pid)
            self._wait_ready()
        except BaseException:
            self.close()
            raise

    def _wait_ready(self):
        t0 = time.monotonic()
        while True:
            if self.proc.poll() is not None:
                raise RuntimeError(f'llama-server exited with {self.proc.returncode} while loading its model')
            try:
                with urllib.request.urlopen(self.url + '/health', timeout=2):
                    break
            except OSError:  # not listening yet, or 503 while it loads
                pass
            if time.monotonic() - t0 > READY_S:
                raise RuntimeError(f'llama-server not ready within {READY_S:.0f} s')
            time.sleep(0.2)
        print(f'llama-server ready in {time.monotonic() - t0:.1f} s', file=sys.stderr, flush=True)

    def _post(self, path, doc):
        req = urllib.request.Request(self.url + path, data=json.dumps(doc).encode(),
                                     headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {self.key}'})
        with urllib.request.urlopen(req, timeout=REQUEST_S) as resp:
            return json.loads(resp.read())

    def embed(self, text):
        """The float32 [4096] embedding of text."""
        ids = self._post('/tokenize', {'content': text, 'add_special': True})['tokens'][:MAX_TOKENS]
        rows = self._post('/embedding', {'content': ids})[0]['embedding']  # [T, hidden]
        return np.asarray(rows, dtype=np.float32).mean(axis=0) @ self.proj_w.T + self.proj_b

    def translate(self, text):
        """English for a Chinese motion description, by a greedy, non-thinking turn of the same Qwen3."""
        t0 = time.perf_counter()
        doc = self._post('/v1/chat/completions', {'messages': translate_messages(text), 'max_tokens': 60, 'temperature': 0,
                                                  'top_k': 1, 'chat_template_kwargs': {'enable_thinking': False}})
        return translation(text, doc['choices'][0]['message']['content'] or '', t0)

    def close(self):
        self.proc.kill()
        self.proc.wait()


def kill_with_this_process(pid):
    """Windows: puts process pid in a Job object that ends it when this process ends, however that happens; an orphaned
    llama-server would keep its GPU memory."""
    import ctypes
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    for name, restype, *argtypes in (
            ('CreateJobObjectW', wintypes.HANDLE, ctypes.c_void_p, wintypes.LPCWSTR),
            ('SetInformationJobObject', wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD),
            ('OpenProcess', wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD),
            ('AssignProcessToJobObject', wintypes.BOOL, wintypes.HANDLE, wintypes.HANDLE),
            ('CloseHandle', wintypes.BOOL, wintypes.HANDLE)):
        function = getattr(kernel32, name)
        function.restype, function.argtypes = restype, argtypes

    class BasicLimit(ctypes.Structure):
        _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),
                    ('LimitFlags', wintypes.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t),
                    ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', wintypes.DWORD),
                    ('Affinity', ctypes.c_size_t), ('PriorityClass', wintypes.DWORD), ('SchedulingClass', wintypes.DWORD)]

    class ExtendedLimit(ctypes.Structure):
        _fields_ = [('BasicLimitInformation', BasicLimit), ('IoInfo', ctypes.c_uint64 * 6),
                    ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t),
                    ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]

    job = kernel32.CreateJobObjectW(None, None)  # never closed: closing it would end pid
    info = ExtendedLimit()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    # 9: JobObjectExtendedLimitInformation
    if not job or not kernel32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    process = kernel32.OpenProcess(0x0001 | 0x0100, False, pid)  # PROCESS_TERMINATE | PROCESS_SET_QUOTA
    if not process:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not kernel32.AssignProcessToJobObject(job, process):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel32.CloseHandle(process)
