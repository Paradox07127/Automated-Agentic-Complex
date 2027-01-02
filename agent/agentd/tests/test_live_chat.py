"""Who serves a collaboration, and the one conversation it is (live/chat.py, live/stream.py)."""
import json
import threading
import time
import unittest
from unittest.mock import patch

import support  # noqa: F401
from character_agent.harness.transport import HarnessError
from live import chat, stream
from live.provider import Config, Preferences, Ended, ProviderError, ReplyEnd
from live.stream import KeyTalk, Picture, Stream
from live_support import until

USAGE = {"input_tokens": 40, "cache_read_input_tokens": 60, "output_tokens": 7}


class Session:
    def __init__(self, engine):
        self.engine, self.running, self.closed, self.prompts, self.images = engine, True, False, [], []
        self.starting, self.session_id = False, "s1"
        self.rechecked = threading.Event()

    def takes_pictures(self, rules, cancelled=None):
        return True

    def stream(self, prompt, *, system_prompt, cancelled, run_id, images, timeout):
        if self.starting:
            raise HarnessError("run_busy")
        if self.engine.restarts:  # its process went away just before
            self.engine.restarts, self.session_id = False, "s2"
        yield {"type": "ready", "session_id": self.session_id, "prompt_images": self.engine.pictures}
        self.prompts.append(prompt)
        self.images.append([i["data"] for i in images])
        yield from self.engine.answers.pop(0)(cancelled)

    def recheck(self):
        self.rechecked.set()

    def close(self):
        self.closed, self.running = True, False


def says(*texts, **result):
    def answer(cancelled):
        for text in texts:
            if cancelled():
                yield {"type": "result", "success": False, "subtype": "cancelled"}
                return
            yield delta(text)
        yield {"type": "result", "success": True, "usage": USAGE, "text": "".join(texts), **result}
    return answer


def delta(text, item="m1"):
    return {"type": "text_delta", "item_id": item, "text": text}


class Engine:
    def __init__(self, *answers, accounts=("claude",), models=("gpt-6.1-terra",)):
        self.answers, self.accounts, self.models, self.sessions, self.metered = list(answers), set(accounts), models, [], []
        self.restarts, self.pictures, self.claude_auth = False, True, "existing_login"

    key = "first"

    def claude_key(self):
        return {"apiKeyHelper": self.key}

    def plan_config(self, backend, wait=False):
        auth = self.claude_auth if backend == "claude" else "existing_login"
        return {"backend": backend, "auth_source": auth, "model": ""} if backend in self.accounts else None

    def plan_models(self, config):
        if self.models is None:
            raise ValueError("models_unavailable")
        return [{"id": m, "name": m} for m in self.models]

    def _model(self, config):
        return config["model"]

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True):
        assert native_tools is False
        self.effort = config["effort"]
        self.sessions.append(Session(self))
        return self.sessions[-1]

    def meter(self, *row):
        self.metered.append(row[3])

    def check_login(self):
        pass


class Conversation(unittest.TestCase):
    def open(self, *answers, preferences=Preferences()):
        self.engine, self.got = Engine(*answers), []
        made = Stream(Config("You help.", preferences=preferences, chat=chat.ChatModel(self.engine, "claude", "sonnet")), "sonnet")
        self.addCleanup(made.close)
        threading.Thread(target=lambda: self.got.extend(made.events()), daemon=True).start()
        return made

    def ended(self, serial):
        return until(lambda: next((e for e in self.got if isinstance(e, ReplyEnd) and e.serial == serial), None))


class AccountTest(Conversation):
    def test_every_reply_goes_on_in_the_same_session_and_a_picture_is_sent_once(self):
        s = self.open(says('["say","一"]\n'), says('["say","二"]\n'), says('["say","三"]\n'))
        a, b = Picture("A", 1, 800, 450), Picture("B", 2, 800, 450)
        for picture in (a, a, b):
            self.ended(s.ask("go", picture))
        self.assertEqual(len(self.engine.sessions), 1)
        self.assertEqual(self.engine.sessions[0].images, [["A"], [], ["B"]])
        self.assertIn("same as the last one", self.engine.sessions[0].prompts[1])

    def test_a_request_while_the_engine_starts_waits_for_it(self):
        s, starting = self.open(says('["done","ok"]\n')), threading.Event()
        session = self.engine.sessions[0]
        session.starting = True
        talk = s._talk

        def started():
            starting.wait(3)
            session.starting = False
        talk._warming = threading.Thread(target=started, daemon=True)
        talk._warming.start()
        n = s.ask("hi")
        threading.Timer(.15, starting.set).start()
        self.assertEqual(self.ended(n).reason, "completed")

    def test_an_engine_that_starts_for_longer_than_a_reply_may_take_is_not_asked_before_it_is_ready(self):
        s, starting = self.open(says('["done","ok"]\n'), preferences=Preferences(response_seconds=.1)), threading.Event()
        session = self.engine.sessions[0]
        session.starting = True

        def started():
            starting.wait(3)
            session.starting = False
        s._talk._warming = threading.Thread(target=started, daemon=True)
        s._talk._warming.start()
        self.assertEqual(self.ended(s.ask("hi")).reason, "response_timeout")
        starting.set()
        self.assertEqual(self.ended(s.ask("hi")).reason, "completed")

    def test_an_unset_effort_leaves_the_engine_in_charge_and_a_picked_level_reaches_it(self):
        for level in (None, "high"):
            self.open(preferences=Preferences(effort=level))
            self.assertEqual(self.engine.effort, level)

    def test_an_answer_that_begins_anew_is_done_once(self):
        def again(first, then):
            def answer(cancelled):
                yield delta(first)
                yield {"type": "item", "item_id": "m1", "kind": "assistant_text", "status": "started"}
                yield delta(then)
                yield {"type": "result", "success": True, "usage": USAGE}
            return answer

        def under_another_id(first, then):  # Codex, whose broken message never ends
            def answer(cancelled):
                yield delta(first)
                yield {"type": "network", "ok": False}
                yield {"type": "item", "item_id": "m2", "kind": "assistant_text", "status": "started"}
                yield delta(then, "m2")
                yield {"type": "result", "success": True, "usage": USAGE}
            return answer
        picture = Picture("A", 1, 800, 450)
        for how, first, reason, x in ((how, *case) for how in (again, under_another_id) for case in (
                ('["click",10,10]\n["type","a', "response_incomplete", 10), ('["click",10', "completed", 11))):
            with self.subTest(reason, how=how.__name__):
                s = self.open(how(first, '["click",11,10]\n'), says('["done"]\n'))
                self.assertEqual(self.ended(s.ask("go", picture)).reason, reason)
                self.assertEqual([e.args for e in self.got if getattr(e, "op", "")], [(x, 10)])
                self.ended(s.ask("on", picture))
                self.assertEqual('["click",10,10]' in self.engine.sessions[0].prompts[1], x == 10)

    def test_a_comment_before_the_answer_does_not_swallow_its_first_command(self):
        def answer(cancelled):
            yield delta("I click Save.", "comment")
            yield {"type": "item", "item_id": "comment", "kind": "assistant_text", "status": "completed"}
            yield delta('["click",10,10]\n')
            yield {"type": "result", "success": True, "usage": USAGE}
        s = self.open(answer)
        self.ended(s.ask("go", Picture("A", 1, 800, 450)))
        self.assertEqual([e.op for e in self.got if getattr(e, "op", "")], ["click"])

    def test_a_reply_that_fails_while_it_is_cut_does_not_count(self):
        def broken(cancelled):
            yield delta('["say","一"]\n')
            until(cancelled)
            raise HarnessError("sdk_error", failure={"code": "auth_expired"})
        s = self.open(*[broken] * 3, says('["done"]\n'))
        for n in range(3):
            s.ask("go")
            until(lambda: len(self.got) == n + 1)
            s.cut()
        self.assertEqual(self.ended(s.ask("go")).reason, "completed")

    def test_the_request_is_told_again_where_a_long_piece_of_work_starts_anew(self):
        s = self.open(says('["type","x"]\n', usage={**USAGE, "input_tokens": stream.CONTEXT_LIMIT}), says('["done"]\n'))
        for _ in range(8):
            s.note("You: " + "长" * 1000)
        self.ended(s.ask("User: 整理报销单", None, 0, "整理报销单"))
        s._said.clear()
        s.note("You: 别的")
        self.ended(s.ask("This is the screen now.", None, 0, "整理报销单"))
        self.assertIn("What you are at: 整理报销单", self.engine.sessions[-1].prompts[-1])

    def test_a_command_comes_before_the_reply_is_over(self):
        go = threading.Event()

        def slow(cancelled):
            yield delta('["say","一"]\n')
            go.wait(3)
            yield {"type": "result", "success": True, "usage": USAGE}
        s = self.open(slow)
        s.ask("go")
        until(lambda: self.got)
        self.assertEqual(self.got[0].op, "say")
        go.set()

    def test_a_new_request_takes_the_place_of_the_reply_under_way(self):
        def endless(cancelled):
            while not cancelled():
                yield delta('["say","旧"]\n')
                time.sleep(.005)
            yield {"type": "result", "success": False, "subtype": "cancelled"}
        s = self.open(endless, says('["say","新"]\n'))
        s.ask("one")
        until(lambda: self.got)
        n = s.ask("two")
        self.ended(n)
        self.assertEqual([e.args for e in self.got if getattr(e, "op", "") and e.serial == n], [("新",)])
        self.assertEqual(len(self.engine.sessions), 1)

    def test_a_reply_that_says_nothing_yet_hears_at_once_that_it_is_not_wanted(self):
        def silent(cancelled):
            session = self.engine.sessions[0]
            while not cancelled():
                session.rechecked.wait(support.HANG)
                session.rechecked.clear()
            yield {"type": "result", "success": False, "subtype": "cancelled"}
        s = self.open(silent, silent, says('["done"]\n'))
        for n, end in ((1, s.cut), (2, lambda: None)):  # the second is not cut: the next request takes its place
            s.ask("one")
            until(lambda: len(self.engine.sessions[0].prompts) == n)
            end()
        self.assertEqual(self.ended(s.ask("two")).reason, "completed")

    def test_a_session_that_closed_or_grew_too_long_starts_anew_with_what_was_said(self):
        for how in ("closed", "restarted", "long"):
            with self.subTest(how):
                s = self.open(says('["say","记下了"]\n', **({"usage": {**USAGE, "input_tokens": stream.CONTEXT_LIMIT}} if how == "long" else {})), says('["done"]\n'))
                self.ended(s.ask("我叫小雨", Picture("A", 1, 800, 450)))
                if how == "closed":
                    self.engine.sessions[0].running = False
                self.engine.restarts = how == "restarted"
                self.ended(s.ask("我叫什么", Picture("A", 1, 800, 450)))
                last = self.engine.sessions[-1]
                self.assertEqual(len(self.engine.sessions), 2)
                self.assertIn("我叫小雨", last.prompts[-1])
                self.assertIn("记下了", last.prompts[-1])
                self.assertEqual(last.images[-1], ["A"])

    def test_an_account_signed_out_while_the_engine_starts_is_not_asked(self):
        s, starting = self.open(says('["done"]\n')), threading.Event()
        s._talk._warming = threading.Thread(target=starting.wait, args=(3,), daemon=True)
        s._talk._warming.start()
        s.ask("go")
        time.sleep(.05)
        self.engine.accounts.clear()
        starting.set()
        until(lambda: self.got)
        self.assertEqual((self.got, self.engine.sessions[0].prompts), ([Ended("chat_unavailable")], []))

    def test_every_request_is_counted_with_its_answer(self):
        def held(cancelled):
            yield {"type": "limited"}
        with patch.object(chat, "LIMITED", .01):
            s = self.open(says('["say","一"]\n'), held, says('["say","二"]\n'))
            for _ in range(2):
                self.ended(s.ask("go"))
        usage = s._timings.usage()
        self.assertEqual(usage["requests"], usage["responses"])

    def test_a_long_message_is_told_again_with_its_end(self):
        s = self.open(says('["type","' + "长" * 3000 + '"]\n["key","cmd+s"]\n'))
        self.ended(s.ask("go"))
        told = s.history()[1]
        self.assertTrue(len(told) < 1600 and told.startswith('You: ["type","长') and '["key","cmd+s"]' in told)

    def test_an_engine_that_takes_no_pictures_fails_the_connection_test(self):
        s = self.open()
        self.engine.pictures = False
        with self.assertRaisesRegex(ProviderError, "chat_unavailable"):
            s.test()

    def test_a_rate_limit_is_named(self):
        def limited(cancelled):
            raise HarnessError("sdk_error", failure={"code": "rate_limited"})
            yield
        self.assertEqual(self.ended(self.open(limited).ask("go")).reason, "rate_limit")

    def test_a_signed_out_account_ends_the_collaboration(self):
        s = self.open()
        self.engine.accounts.clear()
        s.ask("go")
        until(lambda: self.got)
        self.assertEqual(self.got, [Ended("chat_unavailable")])

    def test_a_reply_the_rate_limit_holds_is_asked_anew(self):
        def held(cancelled):
            yield {"type": "limited"}
        with patch.object(chat, "LIMITED", .01):
            s = self.open(held, says('["done"]\n'))
            self.assertEqual(self.ended(s.ask("go")).reason, "completed")

    def test_three_failed_replies_in_a_row_end_it_and_one_does_not(self):
        def broken(cancelled):
            raise HarnessError("sdk_error")
            yield
        s = self.open(broken, says('["done"]\n'), broken, broken, broken)
        self.assertEqual([self.ended(s.ask("go")).reason for _ in range(4)], ["response_failed", "completed", "response_failed", "response_failed"])
        s.ask("go")
        until(lambda: Ended("response_failed") in self.got)


class ServingTest(unittest.TestCase):
    def test_a_model_the_account_no_longer_has_counts_as_no_pick(self):
        for wait, models, picked, served in ((True, ("gpt-6.1-terra",), "gpt-realtime-2.1-mini", ("claude", "sonnet")), (True, ("gpt-6.1-terra",), "gpt-6.1-terra", ("chatgpt", "gpt-6.1-terra")),
                                             (True, ("sonnet",), "claude/old", ("claude", "sonnet")), (False, ("sonnet",), "claude/old", ("claude", "old")),
                                             (True, None, "gpt-new", ("chatgpt", "gpt-new"))):
            with self.subTest(picked):
                engine = Engine(accounts=("claude", "codex"), models=models)
                self.assertEqual(chat.serving(engine, lambda: "", picked, wait), served)

    def test_claude_on_a_key_is_told_apart_from_the_plan(self):
        engine = Engine(accounts=("claude", "codex"), models=("sonnet",))
        engine.claude_auth = "api_key"
        for picked in ("", "claude/sonnet"):
            self.assertEqual(chat.serving(engine, lambda: "", picked), ("claude_key", "sonnet"))
        model = chat.ChatModel(engine, "claude_key", "sonnet")
        self.assertEqual(model.name, "sonnet")
        for change in ({"claude_auth": "existing_login"}, {"key": "another"}):  # what was said goes to no other account or key
            with self.subTest(change), patch.multiple(engine, **change), self.assertRaisesRegex(ProviderError, "chat_unavailable"):
                model.talk("rules")
        engine.claude_auth = "existing_login"  # since `serving` named the key
        with self.assertRaisesRegex(ProviderError, "chat_unavailable"):
            chat.ChatModel(engine, "claude_key", "sonnet").talk("rules")

    def test_a_refused_key_ends_a_collaboration_as_a_lost_sign_in_does(self):
        self.assertEqual(chat.CODES.get("credentials_rejected"), chat.CODES["auth_expired"])

    def test_a_signed_in_account_goes_before_a_key(self):
        self.assertEqual(chat.serving(Engine(), lambda: "sk", "")[0], "claude")
        self.assertEqual(chat.serving(Engine(), lambda: "sk", "key/gpt-6.1-terra")[0], "key")


class PictureLimitTest(unittest.TestCase):
    def test_no_picture_is_made_smaller_on_the_way_to_the_model(self):
        """A smaller one would put each click beside its target."""
        newer, older, openai, unknown = (2576, 4784), (1568, 1568), (2560, None), (1568, None)
        for backend, model, limit in (("claude", "sonnet", newer), ("claude", "claude", newer), ("claude", "claude-opus-4-7", newer), ("claude", "claude-sonnet-5", newer),
                                      ("claude", "claude-opus-4-6", older), ("claude", "claude-haiku-4-5-20251001", older), ("claude", "claude-sonnet-4-20250514", older),
                                      ("claude", "claude-3-5-sonnet-20241022", older), ("codex", "gpt-6.1-terra", openai), ("codex", "default", openai),
                                      ("codex", "gpt-5.2", unknown), ("codex", "qwen3.8-max", unknown),
                                      ("pi", "gpt-6.1-terra", (2000, None)), ("pi", "anthropic/claude-sonnet-4.5", older), ("pi", "claude-haiku-5-5", (2000, 4784)),
                                      ("pi", "gpt-4o", unknown), ("pi", "qwen3.8-max", unknown), ("acp", "anthropic/claude-sonnet-5.5", (1568, 4784))):
            with self.subTest(backend=backend, model=model):
                self.assertEqual(chat.picture_limit(backend, model), limit)
        self.assertEqual([chat.ChatModel(Engine(accounts=("claude", "codex")), payer, model).picture_limit
                          for payer, model in (("claude", "claude-opus-4-6"), ("chatgpt", "gpt-6.1-terra"))], [older, openai])


class Socket:
    def __init__(self, *events):
        self.events, self.sent = [json.dumps(e) for e in events], []

    def send(self, text):
        self.sent.append(json.loads(text))

    def recv(self, timeout):
        if not self.events:
            raise TimeoutError
        return self.events.pop(0)

    def close(self):
        pass


class KeyTest(unittest.TestCase):
    def talk(self, *events, preferences=Preferences()):
        self.socket = Socket(*events)
        with patch.object(stream, "connect", lambda key: self.socket):
            return KeyTalk("sk", "gpt-6.1-terra", "rules", preferences)

    @staticmethod
    def answer(lane, ident, text, status="completed", **fields):
        return ({"type": "response.output_text.delta", "stream_id": lane, "delta": text},
                {"type": "response." + status, "stream_id": lane, "response": {"id": ident, "usage": {"input_tokens": 9}, **fields}})

    def test_a_reply_continues_the_last_whole_one_and_a_dropped_one_is_only_billed(self):
        talk, billed = self.talk(*self.answer("live-0", "r1", "one")), []
        self.assertEqual("".join(talk.reply("a", "JPEG", lambda: False, billed.append)), "one")
        self.assertEqual(list(talk.reply("b", None, lambda: True, billed.append)), [])
        self.socket.events += [json.dumps(e) for e in (*self.answer("live-0", "r2", "late"), *self.answer("live-1", "r3", "three"))]
        self.assertEqual("".join(talk.reply("c", None, lambda: False, billed.append)), "three")
        self.assertEqual([r.get("previous_response_id") for r in self.socket.sent], [None, "r1", "r1"])
        self.assertEqual(billed, [{"input_tokens": 9}] * 3)

    def test_direct_replies_use_only_the_reasoning_level_the_user_picked(self):
        for level in (None, "none"):
            talk = self.talk(*self.answer("live-0", "r", "ok"), preferences=Preferences(effort=level))
            list(talk.reply("a", None, lambda: False, lambda _: None))
            self.assertEqual(self.socket.sent[0].get("reasoning"), {"effort": level} if level else None)

    def test_the_bill_of_a_dropped_reply_goes_to_its_own_request(self):
        talk, bills = self.talk(), []
        self.assertEqual(list(talk.reply("a", None, lambda: True, lambda usage: bills.append("a"))), [])
        self.socket.events += [json.dumps(e) for e in (*self.answer("live-0", "r1", "late"), *self.answer("live-1", "r2", "new"))]
        list(talk.reply("b", None, lambda: False, lambda usage: bills.append("b")))
        self.assertEqual(bills, ["a", "b"])

    def test_a_reply_cut_as_it_ends_is_not_gone_on_from(self):
        talk, bill, cut = self.talk(*self.answer("live-0", "r1", "one"), *self.answer("live-0", "r2", "two")), lambda *_: None, []
        for _ in talk.reply("a", None, lambda: bool(cut), lambda *_: cut.append(1)):
            pass
        list(talk.reply("b", None, lambda: False, bill))
        self.assertNotIn("previous_response_id", self.socket.sent[1])

    def test_a_late_event_that_names_only_its_reply_is_not_taken_for_the_one_under_way(self):
        talk, bill = self.talk({"type": "response.created", "stream_id": "live-0", "response": {"id": "r1"}}), lambda *_: None
        turns = iter((False, False, True))
        self.assertEqual(list(talk.reply("a", None, lambda: next(turns, True), bill)), [])
        self.socket.events += [json.dumps(e) for e in ({"type": "response.output_text.delta", "response_id": "r1", "delta": "late"}, *self.answer("live-1", "r2", "new"))]
        self.assertEqual("".join(talk.reply("b", None, lambda: False, bill)), "new")

    def test_a_reply_cut_before_its_first_event_does_not_run_in_the_next_one(self):
        talk, bill = self.talk(), lambda *_: None
        self.assertEqual(list(talk.reply("a", None, lambda: True, bill)), [])
        self.socket.events += [json.dumps(e) for e in (
            {"type": "response.created", "response": {"id": "r1"}}, {"type": "response.output_text.delta", "response_id": "r1", "delta": "late"},
            {"type": "response.created", "response": {"id": "r2"}}, {"type": "response.output_text.delta", "response_id": "r2", "delta": "new"},
            {"type": "response.completed", "response": {"id": "r1"}}, {"type": "response.completed", "response": {"id": "r2"}})]
        self.assertEqual("".join(talk.reply("b", None, lambda: False, bill)), "new")

    def test_an_error_that_names_no_reply_ends_the_dropped_ones_once_none_of_them_can_still_come(self):
        talk, bills, error = self.talk(), [], {"type": "error", "error": {"code": "rate_limit_exceeded"}}
        def drop(*names):
            for name in names:
                self.assertEqual(list(talk.reply(name, None, lambda: True, lambda usage, name=name: bills.append((name, usage)))), [])
        def settle(*events):
            self.socket.events += [json.dumps(e) for e in events]
            return [talk.settle() for _ in events]
        drop("a")
        self.assertEqual((settle(error), bills), ([False], [("a", {})]))
        bills.clear()
        drop("a", "b")
        self.assertEqual((settle(error), bills), ([True], []))
        self.assertEqual(settle(*self.answer("live-0", "r1", "late")), [True, False])
        self.assertEqual(bills, [("a", {"input_tokens": 9}), ("b", {})])

    def test_a_refused_key_is_named(self):
        talk = self.talk({"type": "response.failed", "stream_id": "live-0", "response": {"error": {"code": "invalid_api_key"}}})
        with self.assertRaisesRegex(ProviderError, "invalid_key"):
            list(talk.reply("a", None, lambda: False, lambda *_: None))


if __name__ == "__main__":
    unittest.main()
