import os
from pathlib import Path
import sys
import time
import unittest
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from character.routine import Routine
from observation.facing_decisions import FacingDecisions, validate
from observation.spatial import Spatial
from observation.user_now import UserNow
import c1


class RuleFacingTests(unittest.TestCase):
    def test_saved_manual_facing_mode_skips_production_policy(self):
        import json
        import tempfile
        from daemon.agentd_server import AgentdServer
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as directory:
            path=Path(directory)/'config.json'
            def save(text):
                # As the shell's writeAtomic does: a new file each time; one mtime for all, as a coarse Windows clock gives.
                staged=path.with_suffix('.tmp'); staged.write_text(text, encoding='utf-8'); os.utime(staged, ns=(1, 1)); os.replace(staged, path)
            service=FacingDecisions()
            server=SimpleNamespace(activity=lambda:dict(activity='reading',related_session_ids=[]),attention=None,
                registry=SimpleNamespace(body_focus=lambda:dict(session=None,state='idle',needs_user=False)),
                _turn_trace=None,gate=SimpleNamespace(fullscreen=False,user_speaking=True,meeting=False),
                busy=lambda:False,_live_lines=[],speech=None,facing_decisions=service,thoughts=None,
                character_agent=SimpleNamespace(_permitted=lambda _:True),character='test',turn_generation=0,
                consent=SimpleNamespace(snapshot=lambda:({},0)),closing=False,resetting=False,quiet_until=None,
                privacy_config=path,character_state=lambda:{},user_now=UserNow(),
                spatial=SimpleNamespace(running=lambda:[],
                    facing_status=lambda:{},facing_available=lambda:True))
            for mode in ('front','side','back'):
                save(json.dumps({'render_facing_mode':mode}))
                self.assertIsNone(AgentdServer.spatial_situation(server)['face_user'])
            save(json.dumps({'render_facing_mode':'auto'}))
            self.assertEqual(AgentdServer.spatial_situation(server)['face_user']['yaw'],0)
            for body in ('{', '[]', None):  # unreadable, not an object, missing: the saved mode is unknown
                if body is None:
                    path.unlink()
                else:
                    save(body)
                self.assertIsNone(AgentdServer.spatial_situation(server)['face_user'])
            server.privacy_config=None
            self.assertEqual(AgentdServer.spatial_situation(server)['face_user']['yaw'],0)

    def test_speech_and_attend_face_user_idle_keeps_and_unsafe_scenes_skip(self):
        for extra, yaw in (({'user_speaking':True},0), ({'speaking':True},0), ({'voicing':True},0),
                           ({'state':'awaiting_approval','session':'s'},0), ({'state':'listen'},0),
                           ({},None), ({'presence':'away','speaking':True},None),
                           ({'presence':'locked','speaking':True},None), ({'presence':'asleep','speaking':True},None),
                           ({'doing':'meeting','speaking':True},None), ({'doing':'sharing','speaking':True},None),
                           ({'presence':'present','doing':'idle','speaking':True},0),
                           ({'fullscreen':True,'speaking':True},None)):
            with self.subTest(extra=extra):
                face=FacingDecisions().apply({'activity':'reading','state':'idle',**extra},allowed=True)
                self.assertEqual(face and face['yaw'],yaw)

    def test_foreground_defer_wins_then_rules_resume(self):
        now=[0]
        service=FacingDecisions(clock=lambda:now[0])
        service.defer(60)
        self.assertIsNone(service.apply({'user_speaking':True},allowed=True))
        now[0]=60
        face=service.apply({'user_speaking':True},allowed=True)
        self.assertEqual(face['yaw'],0)
        self.assertIsNotNone(service.apply({'user_speaking':True},allowed=True))  # due until it is acted on
        face['taken']()
        self.assertIsNone(service.apply({'user_speaking':True},allowed=True))

    def test_once_she_faces_the_user_she_does_not_turn_again_until_she_turned_away(self):
        now=[0]
        service=FacingDecisions(clock=lambda:now[0])
        service.apply({'user_speaking':True},allowed=True)['taken']()
        now[0]=600
        self.assertIsNone(service.apply({'user_speaking':True},allowed=True))  # no time brings it back
        service.defer(5)  # the model turned her its own way
        now[0]=605
        self.assertIsNotNone(service.apply({'user_speaking':True},allowed=True))
        service.apply({'user_speaking':True},allowed=True)['taken']()
        self.assertIsNone(service.apply({},allowed=True))  # the run ends
        self.assertIsNotNone(service.apply({'user_speaking':True},allowed=True))

    def test_a_face_is_due_again_after_she_was_kept_from_facing(self):
        for blocked in ({'presence':'away'}, {'doing':'meeting'}, {'fullscreen':True}):
            with self.subTest(blocked=blocked):
                service=FacingDecisions()
                service.apply({'speaking':True},allowed=True)['taken']()
                self.assertIsNone(service.apply({'speaking':True,**blocked},allowed=True))
                self.assertIsNotNone(service.apply({'speaking':True},allowed=True))



class FacingOutsideObserveTest(unittest.TestCase):
    def test_observe_sends_nothing_and_her_poll_faces_her_to_the_user(self):
        from daemon.agentd_server import AgentdServer
        from sessions.registry import Registry
        events=[]
        def publish(kind,value):events.append(dict(event=kind,**value));return len(events)
        server=SimpleNamespace(activity=lambda:dict(activity='reading',related_session_ids=[]),attention=None,
            registry=Registry(epoch=1),_turn_trace=None,gate=SimpleNamespace(fullscreen=False,user_speaking=True,meeting=False),
            busy=lambda:False,_live_lines=[],speech=None,thoughts=None,
            character_agent=SimpleNamespace(_permitted=lambda _:True),character='test',turn_generation=0,
            consent=SimpleNamespace(snapshot=lambda:({},0)),closing=False,resetting=False,quiet_until=None,
            privacy_config=None,character_state=lambda:{},user_now=UserNow())
        sp=server.spatial=Spatial(lambda:AgentdServer.spatial_situation(server),publish,lambda:0,1,routine=Routine())
        sp.capabilities={'face':None}
        server.facing_decisions=FacingDecisions()
        sp.observe()
        self.assertEqual(events,[])
        sp.poll()
        faces=[e for e in events if e['event']=='behavior' and e['type']=='face']
        self.assertEqual([(e['facing_yaw'],e['decision_reason']) for e in faces],[(0,'speech_or_attend')])


class FacingDecisionTests(unittest.TestCase):
    def test_invalid_model_values_are_rejected(self):
        for yaw in (True,181,float('nan'),'180'):
            with self.assertRaises(ValueError):validate(dict(yaw_degrees=yaw,reason='bad',hold_seconds=60))



class FacingExecutionRequestTests(unittest.TestCase):
    def setUp(self):
        self.events=[]
        self.context=dict(fullscreen=False,user_speaking=False,speaking=False,voicing=False,line_id=None,
            typing=False,session=None,state='idle',related=[],window_id=7)
        def publish(kind,value):self.events.append(dict(event=kind,seq=len(self.events)+1,**value));return len(self.events)
        self.spatial=Spatial(lambda:self.context,publish,lambda:3,1,routine=Routine())
        self.spatial.capabilities={'face':None}
    def test_request_goes_through_c1_without_claiming_execution_and_stale_cannot_emit(self):
        result=self.spatial.request_facing(73,'一起查看文档',42)
        self.assertEqual(result['phase'],'requested');self.assertTrue(result['accepted'])
        behavior=self.events[-1]
        self.assertEqual(behavior['type'],'face');self.assertEqual(behavior['facing_yaw'],73)
        self.assertEqual(c1.check_message(behavior),[])
        self.assertEqual(self.spatial.request_facing(-25,'旧决定',valid=lambda:False)['reason'],'decision_stale')
        self.assertEqual(len(self.events),1)
        self.assertEqual(self.spatial.facing_status()['phase'],'requested')
        for phase in ('prepared','running','completed'):
            self.spatial.receipt({'behavior_id':result['behavior_id'],'phase':phase,'reason':None,
                'turn_generation':3,'at_ms':int(time.time()*1000)})
            self.assertEqual(self.spatial.facing_status()['phase'],phase)
        self.assertEqual(self.spatial.facing_status()['requested_yaw'],73)
        self.spatial.capability_character='another-role'
        self.assertFalse(self.spatial.facing_status()['available'])
    def test_bust_framing_allows_turning_at_the_anchor(self):
        self.spatial.set_switches({'stay_in_place':True,'sit_window_top':True,'hold_window_edge':True,
                                   'bust_framing':True})
        self.assertTrue(self.spatial.request_facing(30,'侧身')['accepted'])
        self.assertEqual([(e['type'],e['facing_yaw']) for e in self.events],[('face',30)])
        self.assertEqual(c1.check_message(self.events[0]),[])
    def test_missing_capability_or_occupied_body_refuses_instead_of_cancelling(self):
        self.spatial.capabilities={}
        self.assertFalse(self.spatial.request_facing(180,'陪看')['accepted'])
        self.spatial.capabilities={'face':None}
        self.spatial.active['seat']={'behavior':{'type':'sit','channels':['full_body','contact']}}
        self.assertEqual(self.spatial.request_facing(30,'侧身')['reason'],'body_busy')
        self.assertEqual(self.events,[])
