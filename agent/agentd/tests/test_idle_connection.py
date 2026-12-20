"""IdleConnection: one sqlite connection that agentd's threads share."""
import subprocess
import sys
import textwrap
import unittest
from pathlib import Path

AGENTD = Path(__file__).resolve().parents[1]
# Another thread's statement runs the callback for a second while it holds the connection's sqlite mutex; the main
# thread swaps the callback meanwhile. A swap that waits for the mutex holding the GIL never ends.
SWAP = textwrap.dedent('''
    import sys, tempfile, threading, time
    from pathlib import Path
    sys.path.insert(0, sys.argv[1])
    from infra.store import open_store
    db = open_store(Path(tempfile.mkdtemp()) / 'swap.sqlite')
    setter = getattr(db, sys.argv[2])
    inside = threading.Event()
    def slow(*args):
        inside.set()
        time.sleep(1)
        return 0
    setter(slow)
    reader = threading.Thread(target=lambda: db.execute('SELECT count(*) FROM gate_mute WHERE kind = 1').fetchone())
    reader.start()
    inside.wait()
    setter(None)
    reader.join()
''')


class CallbackSwap(unittest.TestCase):
    def test_a_callback_swapped_while_another_thread_runs_it_waits_for_that_statement(self):
        for setter in ('set_authorizer', 'set_trace_callback'):
            with self.subTest(setter=setter):
                done = subprocess.run([sys.executable, '-I', '-c', SWAP, str(AGENTD), setter], capture_output=True,
                                      encoding='utf-8', timeout=30)
                self.assertEqual(done.returncode, 0, done.stderr)


if __name__ == '__main__':
    unittest.main()
