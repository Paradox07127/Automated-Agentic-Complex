"""Deterministic read/ticker barriers: resource cleanup must follow their owners."""
from contextlib import closing
import http.client
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from daemon.agentd_server import AgentdServer
from sessions.logs import SessionLogs
from support import deny_blacklist, serve_in_thread, until


class AttentionCloseTests(unittest.TestCase):
    def test_close_waits_for_inflight_read_under_the_store_lock(self):
        entered,release,close_started,closed=map(lambda _:threading.Event(),range(4))
        order=[]
        class DB:
            in_transaction=False
            def execute(self,*args):
                order.append('read_started');entered.set()
                release.wait(2)
                order.append('read_finished')
                return SimpleNamespace(fetchone=lambda:None)
            def close(self):order.append('closed');closed.set()
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        store=AttentionStore(':memory:',Blacklist(deny_blacklist(Path(tmp.name)/'blacklist.json')))
        self.addCleanup(store.db.close)  # the real connection the fake below stands in for
        store.db=DB()
        reader=threading.Thread(target=store.focus,daemon=True)
        def close():close_started.set();store.close()
        closer=threading.Thread(target=close,daemon=True)
        reader.start()
        try:
            self.assertTrue(entered.wait(1));closer.start();self.assertTrue(close_started.wait(1))
            self.assertFalse(closed.wait(.05),'Database closed while its owner was reading')
        finally:
            release.set();reader.join(1)
            if closer.ident is not None:closer.join(1)
        self.assertEqual(order,['read_started','read_finished','closed'])


class ConcurrentShutdownTests(unittest.TestCase):
    def test_a_second_shutdown_returns_after_the_first_has_finished(self):
        server=AgentdServer(('127.0.0.1',0),'hook','ui')
        self.addCleanup(server.server_close)
        serve_in_thread(server)
        entered,release=threading.Event(),threading.Event()
        def flush():entered.set();release.wait(2)
        server.state=SimpleNamespace(flush=flush)
        first=threading.Thread(target=server.shutdown_cleanly,daemon=True)
        first.start()
        self.assertTrue(entered.wait(2))
        second=threading.Thread(target=server.shutdown_cleanly,daemon=True)
        second.start()
        second.join(.2)
        self.assertTrue(second.is_alive(),'the second caller returned while the first was still flushing')
        release.set();first.join(2);second.join(2)
        self.assertFalse(second.is_alive())


class ServerCloseTests(unittest.TestCase):
    def test_stop_precedes_join_and_owner_close_waits_for_active_tick(self):
        entered,release,closed=threading.Event(),threading.Event(),threading.Event()
        def tick(server,interval):entered.set();release.wait(2)
        with patch.object(AgentdServer,'_tick_loop',tick):
            server=AgentdServer(('127.0.0.1',0),'hook','ui')
        observations=[]
        server.character_agent=SimpleNamespace(close=lambda:observations.append(
            (server._stopped.is_set(),server._ticker.is_alive())))
        def close():
            try:server.server_close()
            finally:closed.set()
        closer=threading.Thread(target=close,daemon=True)
        try:
            self.assertTrue(entered.wait(1));closer.start()
            self.assertTrue(server._stopped.wait(1))
            self.assertFalse(closed.wait(.05),'server_close returned while ticker still used its resources')
            self.assertEqual(observations,[])
        finally:
            release.set();closer.join(2);server._ticker.join(1)
            if server.socket.fileno()!=-1:server.socket.close()
        self.assertFalse(closer.is_alive());self.assertEqual(observations,[(True,False)])

    def test_close_from_ticker_defers_cleanup_without_self_join(self):
        ready,finished,closed=threading.Event(),threading.Event(),threading.Event()
        errors=[]
        def tick(server,interval):
            ready.wait(2)
            try:server.server_close()
            except Exception as error:errors.append(error)
            finally:finished.set()
        with patch.object(AgentdServer,'_tick_loop',tick):
            server=AgentdServer(('127.0.0.1',0),'hook','ui')
        observations=[]
        def owner_close():observations.append(server._ticker.is_alive());closed.set()
        server.character_agent=SimpleNamespace(close=owner_close)
        ready.set()
        try:
            self.assertTrue(finished.wait(1));self.assertTrue(closed.wait(1));server._ticker.join(1)
            self.assertEqual(errors,[]);self.assertEqual(observations,[False])
        finally:
            server._stopped.set()
            if server.socket.fileno()!=-1:server.socket.close()

    def test_bounded_join_timeout_never_silently_releases_live_owner(self):
        server=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=60)
        server._stopped.set();server._ticker.join(1)
        original=server._ticker
        fake=SimpleNamespace(join=Mock(),is_alive=lambda:True)
        owner=Mock();server.character_agent=SimpleNamespace(close=owner)
        server._ticker=fake
        try:
            with self.assertRaisesRegex(RuntimeError,'ticker_not_stopped'):server.server_close()
            fake.join.assert_called_once_with(timeout=2.0);owner.assert_not_called()
            self.assertEqual(server.socket.fileno(),-1)
        finally:
            server._ticker=original
            if server.socket.fileno()!=-1:server.socket.close()


class ShutdownPollTests(unittest.TestCase):
    def test_polls_in_flight_during_shutdown_end_before_attention_closes(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        base=Path(tmp.name)
        attention=AttentionStore(base/'attention.sqlite',Blacklist(deny_blacklist(base/'blacklist.json')))
        server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=attention,tick_interval=1000)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        entered={'spatial':threading.Event(),'logs':threading.Event()}
        closed=threading.Event()
        close=attention.close
        def closing():close();closed.set()
        attention.close=closing
        def poll(name):
            entered[name].set()
            until(self,lambda:server.closing)
            closed.wait(.5)  # a read that attention.close overtakes fails
            attention.events('window')
        server.spatial.poll=lambda:poll('spatial')
        with patch.dict(os.environ,CLAUDE_CONFIG_DIR=str(base),CODEX_HOME=str(base)):
            server.session_logs=SessionLogs(lambda *_:None)
            server.session_logs.poll_once=lambda:poll('logs')
            server.session_logs.start(lambda:True)
        server.spatial_thread=threading.Thread(target=server.spatial.run,args=(server._stopped,server.polls_paused),daemon=True)
        server.spatial_thread.start();server.spatial.wake()
        self.assertTrue(entered['spatial'].wait(2));self.assertTrue(entered['logs'].wait(2))
        with self.assertNoLogs(level='ERROR'):
            server.shutdown_cleanly(timeout=1)
            for thread in [server.spatial_thread,*(t for t in threading.enumerate() if t.name=='session-logs')]:
                thread.join(2)
        self.assertTrue(closed.is_set())

    def test_the_character_agent_closes_after_the_closing_turns_end(self):
        server=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=1000)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        line,release,seen=threading.Event(),threading.Event(),[]
        server._live_lines.add(line)
        def turn():  # a cancelled line that still records its row, once own sessions have stopped
            line.wait(2);release.wait(2);server._live_lines.discard(line)
        threading.Thread(target=turn,daemon=True).start()
        server.sessions=SimpleNamespace(close=lambda timeout:release.set())
        server.character_agent=SimpleNamespace(close=lambda:seen.append(set(server._live_lines)))
        server.shutdown_cleanly(timeout=1)
        self.assertEqual(seen,[set()])

    def test_the_summary_thread_ends_before_the_timeline_closes(self):
        from observation.summary import Summarizer
        server=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=1000)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        order,release=[],threading.Event()
        def run():release.wait(.2);order.append('summary_ended')
        summarizer=server.summarizer=Summarizer(server)
        summarizer.thread=threading.Thread(target=run,name='observation-summary',daemon=True)
        summarizer.thread.start()
        server.timeline=SimpleNamespace(close=lambda:order.append('timeline_closed'))
        server.shutdown_cleanly(timeout=1)
        self.assertEqual(order,['summary_ended','timeline_closed'])


class ServerConnectionTests(unittest.TestCase):
    def test_overflow_leaves_the_existing_client_alive_and_idle_close_admits_the_next(self):
        class OneClientServer(AgentdServer):
            max_connections = 1
            request_idle_timeout = 0.5

        server = OneClientServer(('127.0.0.1', 0), 'hook', 'ui', character=None)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def connect():
            connection = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
            self.addCleanup(connection.close)
            return connection

        def health(connection):
            connection.request('GET', '/health')
            with connection.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()

        first = connect()
        health(first)
        with self.assertRaises(ConnectionError):
            health(connect())
        health(first)
        self.assertEqual(first.sock.recv(1), b'')
        first.close()

        def admits_new_connection():
            with closing(connect()) as connection:
                try:
                    health(connection)
                except ConnectionError:
                    return False
                return True

        until(self, admits_new_connection)


if __name__=='__main__':unittest.main()
