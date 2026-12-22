"""Real TLS transport, certificate validation and reconnect regressions."""
import datetime
import ipaddress
import ssl
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest import mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from test_speech import FakeTTS, SpeechRelay
import test_speech as fixture
from support import serve_in_thread


class SpeechTransportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.cert, cls.key = (Path(cls.tmp.name) / name for name in ('cert.pem', 'key.pem'))
        # A self-signed localhost certificate as `openssl req -x509` makes one; Windows has no openssl command.
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'localhost')])
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(x509.random_serial_number()).not_valid_before(now)
                .not_valid_after(now + datetime.timedelta(days=1))
                .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                .add_extension(x509.SubjectAlternativeName([x509.DNSName('localhost'),
                                                            x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),
                               critical=False)
                .sign(key, hashes.SHA256()))
        cls.key.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                              serialization.NoEncryption()))
        cls.cert.write_bytes(cert.public_bytes(serialization.Encoding.PEM))

    def setUp(self):
        self.tts = FakeTTS()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(self.cert, self.key)
        self.tts.socket = context.wrap_socket(self.tts.socket, server_side=True)
        thread = serve_in_thread(self.tts)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.tts.server_close)
        self.addCleanup(self.tts.shutdown)

    def relay(self, **extra):
        return SpeechRelay(f'https://127.0.0.1:{self.tts.server_port}/tts', 'epoch', 'voice_b', 'zh',
                           token='synthetic-bearer', **extra)

    def test_trusted_https_stream_carries_audio_and_authentication(self):
        relay = self.relay()
        trusted = ssl.create_default_context(cafile=str(self.cert))
        with mock.patch('ssl._create_default_https_context', return_value=trusted):
            relay.speak('line', 'synthetic words')
            lines = fixture.SpeechRelayTest.collect(self, relay, 1)
        self.assertEqual(lines[-1]['event'], 'complete')
        self.assertTrue(any(line['event'] == 'audio' for line in lines))
        self.assertEqual(self.tts.bodies[0][0], '/tts/speech_stream')
        self.assertEqual(self.tts.auth, ['Bearer synthetic-bearer'])

    def test_untrusted_certificate_never_sends_bearer_or_words(self):
        relay = self.relay()
        failed = threading.Event()
        relay.on_event = lambda kind, *_: failed.set() if kind == 'speech.failed' else None
        relay.speak('line', 'must not leave the client')
        self.assertTrue(failed.wait(3))
        self.assertEqual(self.tts.bodies, [])
        self.assertEqual(self.tts.auth, [])

    def test_tls_connection_setup_failure_reaches_a_terminal_state(self):
        relay = self.relay()
        with mock.patch.object(relay, '_connection', side_effect=OSError('synthetic TLS context failure')):
            speech_id = relay.speak('line', 'must not leave the client')
            pending = relay._speeches[speech_id]
            self.assertTrue(pending.done.wait(2))
        self.assertEqual(pending.state, 'failed')
        self.assertEqual(self.tts.bodies, [])

    def test_retry_after_ensure_still_uses_verified_https(self):
        ensure_calls = []
        ensurer = SimpleNamespace(request=lambda: ensure_calls.append('start'), wait_ready=lambda _: True)
        relay = self.relay(ensurer=ensurer)
        trusted = ssl.create_default_context(cafile=str(self.cert))
        real = relay._connection
        first = mock.Mock()
        first.connect.side_effect = ConnectionRefusedError('synthetic cold start')
        with mock.patch('ssl._create_default_https_context', return_value=trusted), \
                mock.patch.object(relay, '_connection', side_effect=[first, real(relay.scheme, relay.host, relay.port)]) as factory:
            relay.speak('line', 'synthetic retry')
            self.assertEqual(fixture.SpeechRelayTest.collect(self, relay, 1)[-1]['event'], 'complete')
        self.assertEqual(factory.call_count, 2)
        self.assertEqual(ensure_calls, ['start'])
        self.assertEqual(self.tts.auth, ['Bearer synthetic-bearer'])


if __name__ == '__main__':
    unittest.main()
