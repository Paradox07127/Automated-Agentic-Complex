"""Replays the C12 fixtures against ac-helper.exe on Windows and checks every answer.

Usage: python -I app/helpers/windows/tests/replay.py [--exe PATH]   (after build.bat)

- ok-*.ndjson: sends each file's requests to a fresh helper, one at a time; the whole session must pass
  protocol/C12-platform-helper/validate.py's check(); the ops this helper implements must succeed, the others must
  answer unsupported; the helper must exit 0 when stdin closes or after shutdown.
- bad-*.ndjson the helper can trigger (request before hello, unknown op, missing param, one-of, wrong v): the
  helper's error code or exit code; plus an overlong line, a line of exactly max_line_bytes, a non-JSON line and a
  protocol mismatch, which have no fixture.
- session rules with no fixture: a repeated or lower request id and a final line without a newline exit 2; an enum
  value joined from two choices is bad_request; a request cancelled in the same write as itself never runs its handler
  (the helper's CPU time stays flat).
- permissions.request of the four kinds without a Windows switch answers notApplicable.
- a crash (AC_HELPER_FAULT faults a request on its thread or on the UIA thread, or ends it through an invalid CRT
  parameter, a pure virtual call or an exception nobody catches) leaves one line on stderr naming it, the faulting
  module's offset, the thread and the op, and a minidump in stderr's folder, of which the newest three stay; the exit
  code is the exception's, and with the error mode the shell's job sets the line says wer=off.
- ocr.recognize answers ocr_unavailable only when Windows PowerShell's OcrEngine lists no recognizer language; its
  answers are checked for shape (text is its lines joined, bounds within 0..1, languages among PowerShell's); by
  window_id without a desktop it may fail with one of its op's codes.
- control.listen on a pipe of this run: already_running from the same and from a second helper,
  endpoint_unavailable for a name that is no pipe name; a client gets its request out and control.respond's answer
  back; answering it again is conn_gone. In ok-control.ndjson no client connects, so its control.respond answers
  conn_gone.
- cancel on each side of a request's commit point: a mic.start cancelled while a fresh helper loads the recognizer
  leaves no session, so the next one records. With a
  desktop: a control.act press cancelled while the test window's thread sleeps never presses, nor, with PUMPING_APP in
  front, brings the test window to the front; a set_value cancelled
  while the edit's text change sleeps (after the action went out) answers its effect and cancel answers false; an
  ax.watch replacement cancelled while its focus read waits leaves the old watch sending; ax.focused, which commits as
  it starts, is not stopped by a cancel.
- control.observe of the fixtures is aimed at the test window: without a desktop it answers window_gone. Their
  control.act and control.read name snapshot ids no helper gave, which are stale_snapshot, and a press without
  element_id element_required before that.
- voice: ptt.register registers the combos the helper knows and answers
  bad_hotkey for the Windows key and unknown keys, and hotkey_taken for a combo the replay holds with RegisterHotKey
  for that one request;
  mic.start answers locale_unsupported, mic_busy and not_recording where
  due, and records with mic.level for level_events, from a WAV as the microphone and from the default input (left out
  where the machine has no usable microphone). With an empty models directory speech.model says missing with the
  model's bytes and every host, github.com alone with only Silero's file missing (unsupported for a language SenseVoice
  lacks), mic.start answers model_missing and speech.fetch locale_unsupported for such a language. A Chinese and an
  English sentence spoken to 16 kHz WAVs by Windows' SAPI voices (System.Speech) go through the recognizer (ac-helper.exe --transcribe) and must come back with their words; the Chinese one played
  as the microphone (AC_HELPER_MIC_WAV) must give mic.level, speech.partial and mic.stop's text, and with
  end_silence_ms one mic.silence heard true after it; a silent WAV with no_speech_ms one heard false, also when no
  samples come after it (AC_HELPER_MIC_STALL). A damaged SenseVoice model makes mic.start answer model_missing, speech.model
  missing with that file's bytes, and is gone, the others not. With a first origin that takes no connection
  (AC_HELPER_MODEL_HOSTS) speech.fetch gets a missing file from the second, a server of the replay's. With
  AC_HELPER_RECOGNIZER_IDLE_MS a recording longer than it keeps the recognizer, whose memory is given back after it.
  While ptt.register holds a combo the replay cannot register it (RegisterHotKey), and can once it is unregistered;
  control.act key of a function key alone that the replay holds is own_shortcut. Every helper of the
  replay keeps the model in MODELS (AC_HELPER_MODELS_DIR), under the checkout, so the first run downloads it.
- input.watch with AC_HELPER_INPUT_PROBE: the helper feeds its Raw Input path control.act's click, wheel turn and key
  tagged INPUT_MARKER, then the same untagged; only the untagged ones give input.activity and count in input_counters.
  Turned on again with own_pids, each input.activity has own: false for pid 4, true for the focus's and the cursor's
  window owners when there is a desktop. With a desktop also its keyboard steps, a list of presses, releases and session
  locks, with the test window in front (see desktop_held_keys).
Requests that would act on or read other programs' windows are aimed at a window this script opens itself. A
microphone permissions.request is never sent (not_sent): it opens the microphone, which may show a system prompt.
capture.window is aimed at
the test window; its images must decode to the size they claim; without a desktop it may fail with one of its op's codes.
stream.start is aimed at the test window too (bad_request out of range, window_gone for a destroyed window or another
process's pid, stream.stop without a stream stopped false); with a desktop its frames follow the answer, a change
gives another, a start on the second window moves it there, nothing follows stream.stop and a closing window gives
stream.ended; with AC_HELPER_NO_ENCODER a video start answers no_encoder and leaves no stream, one without video
sends frames. The attention ops are checked for shape and for
the fields Windows always answers the same way: from ssh the helper runs in session 0, with no desktop and no input.
The ax.* requests are aimed at the replay's pid and the test window; each must succeed or fail with one of its op's
codes, ax.watch answers watching, pid, watch_id, element and window (no doc) and manual_accessibility false when asked
for, ax.window_tree is a tree of its line count or no window, and ax.focused has no app_pid. control.observe with a
lifetime_ms outside ops.json's bounds answers bad_request.
attention.sample's focus roles come in pairs, a window's being AXWindow. browser.front_tab of the fixtures names an app id
that is no browser (null fields); browser_tab checks the replay's own app id and an absent chrome.exe (process_gone).
With a desktop (winhost.py test helper-win --interactive) one more session checks real readings, and one helper
whose models directory is empty must download the model with speech.fetch, sending speech.download before it answers: the test window has
a solid COLOUR, capture.window's PNG and JPEG decode (GDI+, in memory) to it at their centre, max_long_side and
max_bytes hold, a window of random pixels too big for one line answers a short too_large without max_bytes and, with
a max_bytes above it, a short internal error (an answer over max_line_bytes), after which the session goes on, a closed
window answers window_gone; a second test window taking the foreground gives workspace.changed;
attention.sample's front is that window; with one English and one Chinese line painted in the test window,
ocr.recognize by its window_id and by its capture.window PNG as image reads both lines, in that order. presence.edge and
input.activity need a session lock or real input, which the replay never makes: only their watches are checked. With the
test window in front and its edit focused, ax.focused is
an AXTextField with a caret inside the window, ax.selected_text is the edit's selection, ax.window_text holds its text,
ax.hit_chain at its centre starts with it, ax.dialog_buttons is empty, attention.sample's focus roles are the edit's
and its window's and its secure_input (also with signals_only) false, true with the password edit focused, and its guard_focus
focus_clear true for the edit, false for the password edit; ax.focused with check_selection has selection_empty false
and no caret_offset on the edit's selection, and with the caret put after the text before SELECTED selection_empty
true and caret_offset that text's UTF-16 length; ax.watch answers the edit with its value and selection and sends a focus ax.notification when the
focus moves to the password edit (no value, label or selection) and back; a watch moved to apps opened after it sends
all kinds of the app it is on, none once stopped, and all again when started again; ax.window_tree holds the window and the
edit, not the password edit, and is secure, gives no_change against its own version and one ~ line after the edit's text changes (WM_SETTEXT); with
the test window's thread asleep ax.overlays leaves it out and answers at once, ax.focused answers ax_timeout at
once and control.observe ax_timeout with no picture, and once it wakes ax.focused reads the edit again; while its focus cannot be
read attention.sample's secure_input is null and guard_focus's focus_clear false, and control.observe answers
secure_input while the app is backed off after that read; no
line of that session holds the password edit's text. control.observe pins the test window and answers its tree of
numbered lines from the window's: the edit's line with its text and the button's, both with elements (line numbers,
no title or value) inside the window, the button's and the check box's with AXPress, no line for the password edit
or the empty pane (its check box and button go under the window's line) or for the static text of the button's own
name in that button, which ax.window_tree leaves out too; the focused edit with its selection, the pointer a line only while
the cursor is over the window, and for include_image, as the window holds a password edit, image_sensitive and no
image; against its own snapshot an empty diff; without
include_text the same lines without names, values or selection, also against a snapshot with them (full); a snapshot
taken with the shortest lifetime_ms reads within it, and after it is stale_snapshot and no base for previous; with the
password edit focused secure_input. control.read reads the edit; a click outside the window is invalid_point and voids nothing; with the edit made a
password edit (ES_PASSWORD) after the snapshot set_value and read are secure_element; set_value is confirmed, a second
act right after it waits out the 250 ms and finds its snapshot stale, as does a read, a new snapshot reads the new
text back and, against the snapshot the action ended, is one ~ line with it; press on the button with PUMPING_APP in
front brings the test window to the front, is confirmed or unverifiable and the window gets its WM_COMMAND, press on
the check box checks it, and control.read reads the check box as 0 before and 1 after; select by text and by start and
length is confirmed and is the edit's selection, after a surrogate pair too (or refused, the selection as it was), of a
text the edit lacks or past its end invalid_range, on the button unsupported_action; insert_text by element_id and at the focus replaces the edit's selection by its value, confirmed;
a second helper finds a live snapshot id stale; no line holds the password edit's text. set_value on the combo
window's editable combo box, with the focus on the window's button, is confirmed and reaches the box's owner, which
takes the text only on CBN_EDITCHANGE; while the box hands the focus on as it takes it, set_value is action_refused
with the Mac helper's sentence and changes nothing. control.observe of the crowd window, its buttons' lines
together over max_scalars, with the focus on a button in the middle and the window moved so that the cursor is over
another there: not truncated, the middle of the run left out as unnumbered … N more lines but for those two, whose
lines focused and pointer name; with the second window over the cursor pointer is null; without include_text, within
the budget, nothing left out. Every helper that is asked for a click or scroll there
runs with AC_HELPER_INPUT_RECORD, under which it writes the SendInput records it would send to stderr and sends none:
a click or scroll without x and y, a scroll without delta_y, a point outside the window and a stale snapshot are
refused; one on the password edit is occluded_target, one under the second window made always on top over the first
occluded_target after waiting a second for it, and one with LOCKED_APP in front foreground_required; after those
refusals the same snapshot's click in the window's middle is
unverifiable and records an absolute move there (virtual desktop, normalized) and the primary button's down and up, and
ends the snapshot; a scroll records the move and a wheel turn of delta_y pixels, clamped to 600, at 100/3 px a line
and the user's wheel-scroll lines a notch of 120; a click under the second window moved over the first raises the test
window over it and records, and a scroll with PUMPING_APP in front brings the test window to the front and records; a
drag ending outside the window, alt+f4, the Windows key (cmd), a
modifier twice and an empty insert_text are refused, key and insert_text with the password edit focused are
secure_element, a key with LOCKED_APP in front foreground_required and a key on the Send button while it hands the
focus on to the edit action_refused, to a password edit inside it secure_element, and one whose focus the
window's thread takes 2 s to answer timeout, all recording nothing (that one also after the thread wakes); a key on the
edit with no control focused records the key; a key with PUMPING_APP in front brings the test window to
the front and records; right_click records the
move and the secondary button, double_click the primary twice, drag the primary down, drag_steps moves to its end
and the up there over drag_ms, key ctrl+shift+a the modifiers down, the key down and up and the modifiers up, key
right an extended key, and insert_text into the button, which has no text value, KEYEVENTF_UNICODE units; every
record carries INPUT_MARKER. insert_text of lines (CR LF, LF) into that button is action_refused and types no Enter
key; a key of TAKEN_COMBO while the replay holds it with RegisterHotKey, and of the push-to-talk combo while
ptt.register holds it, is own_shortcut and is sent once free; a scroll over the check box with the edit focused, where
SPI_GETMOUSEWHEELROUTING routes the wheel to the focus, gives the check box the focus first (else leaves it on the edit),
and one over the Send button while it hands the focus on is wheel_route there (else sent); a click and a key while a
desktop of the replay's own takes input (SwitchDesktop, back to the default one after) are desktop_unavailable; a
helper started at the Low integrity level (LOW_IL), below the replay's, answers elevated_window to a click and a key;
with two keyboard layouts or more, typed text recorded 60 ms a group (AC_HELPER_INPUT_RECORD=60) stops at
layout_changed once the test window's thread activates another layout. capture.window asks Windows for borderless
capture once (GraphicsCaptureAccess, its answer on stderr), which is not denied there. The second test window's plain
edit (no ES_PASSWORD), which UIA names
after the NAMED_LABEL label before it, is a password control by ops.json's secure_keywords: ax.window_tree, which is
secure, ax.window_text and control.observe leave it out, and no line of that
session holds its text; a window titled RESET_TITLE and its button RESET_TEXT have their lines. Of the words window's
plain edits ax.window_text leaves out the one labelled PIN, a whole secure word, and reads those labelled Spin code and
Shipping with their values. A plain edit and a static text inside password edits (the inner window) give
ax.focused, ax.selected_text, ax.window_text, ax.watch and a click's input.action none of their text, label or length,
as a password control's inner text field holds the password. control.observe of a Chromium-class window answers secure_input when the password edit
takes the focus while it waits for the tree, and with AC_HELPER_UNREAD_PASSWORD (IsPassword of the focus unread)
attention.sample's secure_input is null and control.observe answers secure_input. ax.dialog_buttons of a
Yes/No message box are its Yes and No. While ax.window_tree waits for the hung test window, ax.dialog_buttons of that box
is ax_timeout and ax.overlays still answers, and right after it the box's buttons are read again. The document window's
RichEdit (a UIA Document) with a text longer than ax.window_text's
value_scalars: ax.window_text holds its text cut to value_scalars, truncated with char_budget, and ax.window_tree holds
it cut to its own line, which the timeline's tree does not count as truncated; with a password edit inside the
RichEdit neither holds any of its text, ax.window_text gives ax_unreadable_nodes_or_text and ax.window_tree is
truncated; at the focused level, with all of it selected, the focused node's selection is no longer than the text
leaves room for. windows.list, as the shell's desktop surfaces read it, gives both test windows front to back
whichever was raised last and leaves the second one out while it is cloaked (DWMWA_CLOAK) and while it is click-through
(layered with WS_EX_TRANSPARENT). input.actions turns on and off, and the click on the test
window's edit that AC_HELPER_INPUT_PROBE stands for gives an input.action with the edit's length; no synthetic input is
sent to the host. Edge and Chrome windows the replay opens in
profiles of their own (see browser_tab) give browser.front_tab's private state and host and name the window read
(window_id; null for an app that is no browser), and a fullscreen Edge
window on a <video> page ax.video_rect's rect: its display's; the test window, which is not fullscreen, has none.
attention.sample's screen_mode is windowed with the second test window in front, also maximized, and
fullscreen under that Edge window once the replay has handed it the foreground;
an Edge window playing a local WAV is in video_pids until the media has ended (left out where Edge never plays it, as
its page's title says).
console.focus of a process in a Windows Terminal tab behind another tab, and of one in a classic console window, each
with PUMPING_APP in front, brings that terminal window with its tab selected, and that console window, to the front.
With the replay's own desktop taking input, set_value is desktop_unavailable and the edit keeps its text; typed text
recorded 60 ms a group stops at target_changed, with the count of keys that went out, once the second window comes
to the front; a scroll under the second window made always on top after the snapshot is occluded_target and leaves the
focus on the edit; a scroll cancelled while the Send button is slow to take the focus either went out (cancel false)
or left the focus on the edit. control.observe of a window of Chromium's class moved during its first observation's
wait answers its new bounds; of the combo window with include_image a whole PNG, not image_sensitive; of the document
window with a password edit inside the RichEdit image_sensitive and no image; with that RichEdit focused and all
selected ax.window_text at both levels, ax.selected_text, ax.focused's check_selection, control.observe and ax.watch
give nothing of the selection, and the first five give it once the password edit is gone. A window of the class Store
apps' frames have is listed, and is attention.sample's front, under its own AUMID and title, with the replay's pid.
insert_text of more keys than act's time takes stops with timeout and the count of keys that went out, and none follows.
With PUMPING_APP in front apps.activate of the replay brings its window to the front. windows.at_point looks through a
window of alpha 0. A window with a display affinity is capture_failed to capture.window, stream.start and ocr.recognize,
and control.observe gives its tree without an image. Every stream.frame of a window that keeps changing its size has the
size of its bounds, and changes too small to send are looked at max_fps times a second (the helper's CPU time).
Events the helper sends between answers go into the session that validate.check reads.
Prints a FAIL line for each failed check and a SKIP line for what this machine cannot show, and ends with
`HELPER-WIN: <n> checks, <k> skipped, <m> failed`; exits 1 when one failed.
"""
import argparse
import base64
import contextlib
import ctypes
import http.server
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import wave
import zlib

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
C12 = REPO / 'protocol/C12-platform-helper'
EXE = REPO / '.local/build/helper-windows/ac-helper.exe'
SESSION = {'hello', 'cancel', 'shutdown'}
CONTROL = {'control.observe', 'control.act', 'control.read'}
AX = {'ax.focused', 'ax.dialog_buttons', 'ax.overlays', 'ax.hit_chain', 'ax.window_text', 'ax.window_tree',
      'ax.selected_text', 'ax.video_rect', 'ax.watch'}
# Without a desktop (session 0) these may fail, with one of their op's own codes.
CAPTURES = {'capture.window'}
STREAM = {'stream.start', 'stream.stop'}
WATCHES = {'workspace.watch', 'presence.watch', 'input.watch', 'input.actions'}
# attention.sample fields the Windows helper always answers null.
NULL_ON_WINDOWS = ('capture_indicator',)
SCREEN_MODES = ('windowed', 'fullscreen', 'exclusive', 'presentation')
FOCUS_FIELDS = ('focus_role', 'focus_native_role', 'focus_window_role', 'focus_window_native_role',
                'focus_window_subrole')
VOICE = {'speech.model', 'speech.fetch', 'mic.devices', 'mic.start', 'mic.stop', 'ptt.register', 'ptt.unregister'}
MODELS = REPO / '.local/cache/helper-models'
MODEL_FILES = {'model.int8.onnx': 239233841, 'tokens.txt': 315894, 'silero_vad.onnx': 643854}  # ops_voice.cpp's kModel
MODEL_DIR = 'sensevoice-c71f0ce0'  # under AC_HELPER_MODELS_DIR, named by the start of model.int8.onnx's sha256
ALL_SOURCES = 'huggingface.co, hf-mirror.com, github.com'  # speech.model's source when every file, or none, is missing
# (SAPI culture, sentence, words the recognizer must return) for the TTS check.
SPEECH = (('zh-CN', '今天天气很好，我们去公园散步。', ('天气', '公园')),
          ('en-US', 'Please open the settings window and check the microphone.', ('settings', 'microphone')))
NOT_APPLICABLE = ('accessibility', 'screenRecording', 'automation', 'inputMonitoring')
# bad-* fixtures whose rule the helper enforces: the error code of the last request, or the exit code.
BAD_CODES = {'bad-before-hello.ndjson': 'not_ready', 'bad-unknown-op.ndjson': 'unknown_op',
             'bad-missing-param.ndjson': 'bad_request', 'bad-one-of.ndjson': 'bad_request'}
BAD_EXITS = {'bad-v.ndjson': 2}
WINDOW_TITLE = 'C12 replay window'
WINDOW_RECT = {'x': 160, 'y': 160, 'width': 480, 'height': 320}  # where the test window is created
COLOUR = (208, 48, 144)  # the test windows' background, R G B
SECOND_TITLE = 'C12 replay second window'
SECOND_RECT = {'x': 700, 'y': 160, 'width': 320, 'height': 240}  # shown only to take the foreground
GONE_WINDOW_ID = 999  # ok-capture-ocr.ndjson's window that is not on screen
# The noise window's physical size: about 3 bytes a pixel as PNG, over 16 MiB once base64 encoded.
NOISE_SIZE = (2600, 1900)
ABSENT_APP = 'c12-replay-absent.exe'
UNRESOLVED_URL = 'http://c12-replay.invalid/tab?q=1'  # .invalid never resolves (RFC 6761)
OCR_LINES = ('Replay text', '屏幕文字测试')  # painted top to bottom in the test window for ocr.recognize
# The test window's two edits, along its top edge, clear of the middle the capture checks read.
EDIT_TEXT = 'C12 replay edit: milk and eggs'
SELECTED = 'milk'
PASSWORD_TEXT = 'c12-replay-secret-7Qx'
BUTTON_TEXT = 'Press'
# In an empty pane along the first window's bottom edge: a check box, and a button with a static text of its own name
# inside it.
CHECK_TEXT, SEND_TEXT = 'Remember', 'Send'
EDIT_ID, PASSWORD_ID, BUTTON_ID = 101, 102, 103
PANE_ID, CHECK_ID, SEND_ID, SEND_LABEL_ID = 106, 107, 108, 109
# The crowd window, whose buttons (CROWD, after SPEC) are one run of siblings over control.observe's max_scalars; the
# focus and the pointer go to two in the middle of the run.
CROWD_TITLE = 'C12 replay crowd window'
CROWD_RECT = {'x': 160, 'y': 520, 'width': 640, 'height': 260}
CROWD_FOCUS, CROWD_POINTER = 30, 40
# The combo window: an editable combo box (CBS_DROPDOWN) whose owner takes its text only from CBN_EDITCHANGE, and a
# button that holds the focus meanwhile.
COMBO_TITLE = 'C12 replay combo window'
COMBO_RECT = {'x': 1060, 'y': 160, 'width': 320, 'height': 140}
COMBO_TEXT, COMBO_NEW = 'Courier New', 'Arial'
COMBO_ID, COMBO_BUTTON_ID = 110, 111
# The document window: a RichEdit (Msftedit's RICHEDIT50W, a UIA Document) whose text is longer than ax.window_text's
# value_scalars.
DOC_TITLE = 'C12 replay document window'
DOC_RECT = {'x': 1060, 'y': 340, 'width': 360, 'height': 200}
DOC_HEAD = 'C12 replay document: '
DOC_TEXT = DOC_HEAD + 'tea ' * 1800
DOC_ID = 113
# A plain window registered under Chromium's window class, which control.observe's first look waits on.
CHROMIUM_TITLE = 'C12 replay Chromium-class window'
CHROMIUM_RECT = {'x': 1060, 'y': 580, 'width': 320, 'height': 200}
# A plain window registered under the class of the frame Store apps' windows have, with an AUMID of its own.
FRAME_CLASS, FRAME_TITLE, FRAME_APP = 'ApplicationFrameWindow', 'C12 replay frame window', 'C12.Replay_0123456789abc!App'
# The second window's label and the plain edit after it, which UIA names after the label.
NAMED_LABEL = '密码'
NAMED_TEXT = 'c12-replay-named-4Kp'
NAMED_LABEL_ID, NAMED_ID = 104, 105
# The words window's labels and the texts of the plain edits after them: a whole secure word, and two that hold one
# inside another word.
WORD_FIELDS = [('PIN', 'c12-replay-pin-7Qx'), ('Spin code', 'c12-replay-spin-3Fd'), ('Shipping', 'c12-replay-ship-9Lm')]
# The inner window: a plain edit and a static text, each inside a password edit, both with INNER_TEXT.
INNER_TITLE, INNER_TEXT = 'C12 replay inner window', 'c12-replay-inner-5Wz'
INNER_EDIT_ID, INNER_STATIC_ID, INNER_BUTTON_ID = 301, 302, 303
# In the second window too: a button whose name holds a keyword, which leaves out neither it nor a window of such a title.
RESET_TEXT, RESET_TITLE, RESET_ID = 'Forgot password?', 'Reset password', 115
WM_FOCUS_CONTROL = 0x8000  # WM_APP; wParam is EDIT_ID or PASSWORD_ID, or 0 for no control
WM_HANG = 0x8001  # wParam: milliseconds the window's thread sleeps, answering no message meanwhile
WM_SECRET = 0x8002  # wParam 1 makes the password edit inside send (secret), 0 destroys it
WM_DOC_SECRET = 0x8004  # wParam 1 makes the password edit inside the RichEdit (doc_secret), 0 destroys it
WM_DOC_LABEL = 0x8005  # wParam 1 makes a NAMED_LABEL label before the RichEdit, 0 destroys it
WM_LAYOUT = 0x8003  # wParam: the keyboard layout (HKL) the windows' thread activates
SECRET_ID = 112
DOC_SECRET_ID = 114
# A combo the replay holds with RegisterHotKey for one ptt.register, and its hot key id.
TAKEN_COMBO, TAKEN_ID = 'control+option+shift+f9', 0x4321
INPUT_MARKER = 0x44464355  # win32.h's kInputMarker, the dwExtraInfo of control.act's input
VIDEO_TITLE = 'C12 replay video'  # the page of the fullscreen Edge window ax.video_rect reads
MEDIA_TITLE = 'C12 replay media'  # the page of the Edge window whose media video_pids lists
MEDIA_SECONDS = 15  # its WAV's length
# A child process's window beside the test windows (WS_OVERLAPPEDWINDOW | WS_VISIBLE), which takes the foreground; it
# prints its pid and lives until its stdin closes.
OTHER_APP = '''
import ctypes, os, sys
user = ctypes.WinDLL('user32')
user.CreateWindowExW.restype = ctypes.c_void_p
user.CreateWindowExW.argtypes = [ctypes.c_uint32, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32] + [ctypes.c_int] * 4 \\
    + [ctypes.c_void_p] * 4
user.SetForegroundWindow.argtypes = [ctypes.c_void_p]
user.SetForegroundWindow(user.CreateWindowExW(0, 'STATIC', 'C12 replay other app', 0x10CF0000, 700, 440, 240, 120, None,
                                              None, None, None))
print(os.getpid(), flush=True)
sys.stdin.read()
'''
# OTHER_APP whose thread answers its window's messages, as an app in front does, until its stdin closes.
PUMPING_APP = OTHER_APP.replace('sys.stdin.read()\n', '''import threading
from ctypes import wintypes
thread = ctypes.WinDLL('kernel32').GetCurrentThreadId()
threading.Thread(target=lambda: (sys.stdin.read(), user.PostThreadMessageW(thread, 0x12, 0, 0)), daemon=True).start()
message = wintypes.MSG()
while user.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
    user.DispatchMessageW(ctypes.byref(message))
''')
# A Yes/No message box beside the test windows, whose Yes and No have the control ids IDYES and IDNO; prints its window's
# id and its pid and lives until its stdin closes.
YES_NO_APP = '''
import ctypes, os, sys, threading, time
user = ctypes.WinDLL('user32')
user.FindWindowW.restype = ctypes.c_void_p
def report():
    box = None
    while not box:
        box = user.FindWindowW('#32770', 'C12 replay question')
        time.sleep(0.05)
    print(box, os.getpid(), flush=True)
    sys.stdin.read()
    os._exit(0)
threading.Thread(target=report).start()
user.MessageBoxW(None, 'C12 replay', 'C12 replay question', 4)
'''
# A window with two edits; prints its id and its pid and lives until its stdin closes. Each WM_APP gives the edit wparam
# names the focus, with a new text, all of it selected, and the window a new title, opens another window in place of the
# last one it opened, and lets the replay give the foreground away.
EDITS_APP = '''
import ctypes, os, sys, threading
from ctypes import wintypes
user = ctypes.WinDLL('user32')
kernel = ctypes.WinDLL('kernel32')
handle, number, word = ctypes.c_void_p, ctypes.c_ssize_t, ctypes.c_size_t
PROC = ctypes.WINFUNCTYPE(number, handle, ctypes.c_uint, word, number)
user.CreateWindowExW.restype = handle
user.CreateWindowExW.argtypes = [ctypes.c_uint32, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32] + [ctypes.c_int] * 4 \\
    + [handle] * 4
user.DefWindowProcW.restype = number
user.DefWindowProcW.argtypes = user.SendMessageW.argtypes = [handle, ctypes.c_uint, word, number]
user.SetFocus.argtypes = user.DestroyWindow.argtypes = [handle]
user.SetWindowTextW.argtypes = [handle, ctypes.c_wchar_p]
kernel.GetModuleHandleW.restype = handle
class Class(ctypes.Structure):
    _fields_ = [('style', ctypes.c_uint), ('proc', PROC), ('extra', ctypes.c_int * 2), ('instance', handle), ('icon', handle),
                ('cursor', handle), ('brush', handle), ('menu', ctypes.c_wchar_p), ('name', ctypes.c_wchar_p)]
edits, turns, opened = [], [0], [None]
def proc(window, message, wparam, lparam):
    if message == 0x8000:
        turns[0] += 1
        user.SetFocus(edits[wparam])
        user.SetWindowTextW(edits[wparam], f'text {turns[0]}')
        user.SendMessageW(edits[wparam], 0x00B1, 0, -1)
        user.SetWindowTextW(window, f'C12 replay edits {turns[0]}')
        if opened[0]:
            user.DestroyWindow(opened[0])
        opened[0] = user.CreateWindowExW(0x08000000, 'C12ReplayEdits', 'C12 replay opened', 0x10CF0000, 980, 440, 200, 100, None,
                                         None, instance, None)
        user.AllowSetForegroundWindow(-1)
        return 0
    return user.DefWindowProcW(window, message, wparam, lparam)
instance, kept = kernel.GetModuleHandleW(None), PROC(proc)
user.RegisterClassW(ctypes.byref(Class(proc=kept, instance=instance, brush=6, name='C12ReplayEdits')))
window = user.CreateWindowExW(0, 'C12ReplayEdits', 'C12 replay edits', 0x10CF0000, 700, 440, 260, 160, None, None, instance, None)
for k in range(2):
    edits.append(user.CreateWindowExW(0, 'EDIT', 'text', 0x50810080, 8, 8 + 40 * k, 200, 24, window, None, instance, None))
print(window, os.getpid(), flush=True)
threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()
message = wintypes.MSG()
while user.GetMessageW(ctypes.byref(message), None, 0, 0) > 0:
    user.DispatchMessageW(ctypes.byref(message))
'''
# OTHER_APP that, in front, locks the foreground (LockSetForegroundWindow) until its stdin closes: no other process's
# SetForegroundWindow takes it, and its thread answers no message to join.
LOCKED_APP = OTHER_APP.replace('print(os.getpid(), flush=True)\nsys.stdin.read()\n', '''user.LockSetForegroundWindow(1)
print(os.getpid(), flush=True)
sys.stdin.read()
user.LockSetForegroundWindow(2)
''')
# Lowers its own token to the Low integrity level, which a process may always do, and runs argv[1] (the helper) under
# it on its own standard handles: the test window's process is then above the helper's, as an elevated one is above it.
LOW_IL = '''
import ctypes, subprocess, sys
from ctypes import wintypes
advapi, kernel = ctypes.WinDLL('advapi32', use_last_error=True), ctypes.WinDLL('kernel32')
kernel.GetCurrentProcess.restype = wintypes.HANDLE
advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
advapi.ConvertStringSidToSidW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p)]
advapi.GetLengthSid.argtypes = [ctypes.c_void_p]
advapi.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]

class Label(ctypes.Structure):
    _fields_ = [('sid', ctypes.c_void_p), ('attributes', wintypes.DWORD)]

token, sid = wintypes.HANDLE(), ctypes.c_void_p()
# TOKEN_ADJUST_DEFAULT | TOKEN_QUERY; S-1-16-4096 is the Low Mandatory Level.
if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x0088, ctypes.byref(token)) \\
        or not advapi.ConvertStringSidToSidW('S-1-16-4096', ctypes.byref(sid)):
    sys.exit(3)
label = Label(sid.value, 0x20)  # SE_GROUP_INTEGRITY
if not advapi.SetTokenInformation(token, 25, ctypes.byref(label), ctypes.sizeof(label) + advapi.GetLengthSid(sid)):
    sys.exit(4)  # 25: TokenIntegrityLevel
sys.exit(subprocess.run([sys.argv[1]], stdin=0, stdout=1, stderr=2).returncode)
'''


def load_validate():
    spec = importlib.util.spec_from_file_location('c12_validate', C12 / 'validate.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


validate = load_validate()
SPEC = validate.load_spec()
IMPLEMENTED = {name for name, op in SPEC['ops'].items() if 'windows' in op['platforms']} - SESSION
EVENTS = {name for name, event in SPEC['events'].items() if 'windows' in event['platforms']}
PROTOCOL = SPEC['protocol']
HELLO = {'v': PROTOCOL, 'id': 1, 'op': 'hello', 'params': {'protocol': PROTOCOL, 'client': 'replay'}}
OBSERVE_LIMITS = SPEC['ops']['control.observe']['limits']
LIFETIME_MS = 60000  # the lifetime_ms the replay's observations give their snapshots
TITLE_SCALARS = OBSERVE_LIMITS['title_scalars']
# Each line about TITLE_SCALARS + 10 scalars: together well over max_scalars, the run's first 20, last 5 and two more
# well under it.
CROWD = [f'Crowd {k:03d} ' + 'w' * TITLE_SCALARS for k in range(OBSERVE_LIMITS['max_scalars'] // TITLE_SCALARS + 20)]


class Checks:
    def __init__(self):
        self.total = self.skipped = self.failed = 0

    def expect(self, ok, name, detail=''):
        self.total += 1
        if not ok:
            self.failed += 1
            # ASCII: the console session's stdout is cp1252.
            print(ascii(f'FAIL {name}: {detail}')[1:-1], flush=True)
        return ok

    def skip(self, why):
        """Checks this machine cannot run now, named with the reason."""
        self.skipped += 1
        print(ascii(f'SKIP {why}')[1:-1], flush=True)


class Helper:
    """One ac-helper.exe process (or args, which start it); transcript holds both directions in order, as
    validate.check wants them."""

    running = []  # until their exit_code

    def __init__(self, exe, env=None, args=None):
        self.proc = subprocess.Popen(args or [str(exe)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env=env)
        self.lines = queue.Queue()
        self.stderr = []
        self.transcript = []
        self.events = []
        threading.Thread(target=self._read, daemon=True).start()
        self._errors = threading.Thread(target=lambda: self.stderr.extend(self.proc.stderr), daemon=True)
        self._errors.start()
        Helper.running.append(self)

    def _read(self):
        for raw in self.proc.stdout:
            self.lines.put(raw.decode('utf-8'))
        self.lines.put(None)

    def send(self, data):
        try:
            self.proc.stdin.write(data)
            self.proc.stdin.flush()
        except OSError:
            pass  # it exited; the caller checks the exit code

    def next_line(self, timeout):
        try:
            line = self.lines.get(timeout=timeout)
        except queue.Empty:
            return None
        if line is not None:
            self.transcript.append(line)
        return line

    def request(self, message, timeout=None):
        """The helper's answer as a dict, or None when it sent nothing in time; events before it stay in transcript."""
        line = json.dumps(message, ensure_ascii=False, separators=(',', ':'))
        self.transcript.append(line + '\n')
        self.send(line.encode('utf-8') + b'\n')
        op = SPEC['ops'].get(message.get('op'), {})
        while True:
            got = self.next_line(timeout or op.get('timeout_ms', 5000) / 1000 + 2)
            answer = json.loads(got) if got else None
            if not answer or 'event' not in answer:
                return answer
            self.events.append(answer)

    def send_request(self, message):
        """Sends message without waiting for its answer."""
        line = json.dumps(message, ensure_ascii=False, separators=(',', ':'))
        self.transcript.append(line + '\n')
        self.send(line.encode('utf-8') + b'\n')

    def answers(self, ids, timeout):
        """{id: answer} of the requests ids, reading for up to timeout seconds; events go to events."""
        deadline, got = time.monotonic() + timeout, {}
        while set(ids) - set(got) and time.monotonic() < deadline:
            line = self.next_line(deadline - time.monotonic())
            message = json.loads(line) if line else {}
            if 'event' in message:
                self.events.append(message)
            elif message.get('id') in ids:
                got[message['id']] = message
        return got

    def wait_event(self, match, timeout):
        """The first event match accepts, reading for up to timeout seconds; None when none came."""
        deadline = time.monotonic() + timeout
        while True:
            found = next((e for e in self.events if match(e)), None)
            left = deadline - time.monotonic()
            if found or left <= 0:
                return found
            got = self.next_line(left)
            message = json.loads(got) if got else {}
            if 'event' in message:
                self.events.append(message)

    def exit_code(self, timeout=10):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            code = self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            code = None
        self._errors.join(5)
        if self in Helper.running:
            Helper.running.remove(self)
        return code


def finish(helper, checks, label):
    """Ends helper: it exits with 0 and validate.check accepts its session."""
    checks.expect(helper.exit_code() == 0, f'{label} exit', '')
    problem = validate.check(helper.transcript, SPEC)
    checks.expect(problem is None, f'{label} validate.check', problem)


def end_helpers():
    """Ends the helpers a raise left running: they hold their models directory's files open."""
    for helper in list(Helper.running):
        helper.exit_code()


def user32():
    """user32 with the argument types of the calls the replay makes on its own windows."""
    from ctypes import wintypes
    user = ctypes.WinDLL('user32')
    user.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                  ctypes.c_int, wintypes.UINT]
    user.SetForegroundWindow.argtypes = [wintypes.HWND]
    user.GetForegroundWindow.restype = wintypes.HWND
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.IsWindow.argtypes = user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.LONG]
    user.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
    user.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
    return user


def physical_rect(hwnd):
    """hwnd's rect in physical pixels, the helper's coordinates, read per-monitor aware: the replay itself is not."""
    from ctypes import wintypes
    user, r = user32(), wintypes.RECT()
    old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    try:
        user.GetWindowRect(hwnd, ctypes.byref(r))
    finally:
        user.SetThreadDpiAwarenessContext(old)
    return {'x': r.left, 'y': r.top, 'width': r.right - r.left, 'height': r.bottom - r.top}


def under_cursor():
    """The cursor's point and the top-level window under it (GA_ROOT of WindowFromPoint), in physical pixels as the helper
    reads them; (None, None) where there is no cursor."""
    from ctypes import wintypes
    user, point = user32(), wintypes.POINT()
    user.WindowFromPoint.argtypes = [wintypes.POINT]
    user.WindowFromPoint.restype = wintypes.HWND
    user.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetAncestor.restype = wintypes.HWND
    old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    try:
        if not user.GetCursorPos(ctypes.byref(point)):
            return None, None
        under = user.WindowFromPoint(point)
        return (point.x, point.y), (user.GetAncestor(under, 2) if under else None)
    finally:
        user.SetThreadDpiAwarenessContext(old)


def input_targets():
    """The processes input.watch's own reads, sorted: the keyboard focus's (else the foreground window's) and the root
    owner's of the window under the cursor; empty without a desktop."""
    from ctypes import wintypes

    class GuiThreadInfo(ctypes.Structure):
        _fields_ = [('cbSize', wintypes.DWORD), ('flags', wintypes.DWORD), ('hwndActive', wintypes.HWND),
                    ('hwndFocus', wintypes.HWND), ('hwndCapture', wintypes.HWND), ('hwndMenuOwner', wintypes.HWND),
                    ('hwndMoveSize', wintypes.HWND), ('hwndCaret', wintypes.HWND), ('rcCaret', wintypes.RECT)]

    user, info = user32(), GuiThreadInfo(cbSize=ctypes.sizeof(GuiThreadInfo))
    user.GetGUIThreadInfo.argtypes = [wintypes.DWORD, ctypes.POINTER(GuiThreadInfo)]
    user.WindowFromPoint.argtypes = [wintypes.POINT]
    user.WindowFromPoint.restype = wintypes.HWND
    user.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetAncestor.restype = wintypes.HWND
    focus = (info.hwndFocus if user.GetGUIThreadInfo(0, ctypes.byref(info)) else None) or user.GetForegroundWindow()
    point = wintypes.POINT()
    under = user.WindowFromPoint(point) if user.GetCursorPos(ctypes.byref(point)) else None
    pids = set()
    for hwnd in (focus, user.GetAncestor(under, 3) if under else None):  # GA_ROOTOWNER
        pid = wintypes.DWORD()
        if hwnd and user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid)) and pid.value:
            pids.add(pid.value)
    return sorted(pids)


def window_at(point):
    """The top-level window (GA_ROOT of WindowFromPoint) at point, in physical pixels as the helper reads them."""
    from ctypes import wintypes
    user = user32()
    user.WindowFromPoint.argtypes = [wintypes.POINT]
    user.WindowFromPoint.restype = wintypes.HWND
    user.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetAncestor.restype = wintypes.HWND
    old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    try:
        under = user.WindowFromPoint(wintypes.POINT(*point))
        return user.GetAncestor(under, 2) if under else None
    finally:
        user.SetThreadDpiAwarenessContext(old)


def place(hwnd, x, y):
    """Moves hwnd's top left to (x, y) in physical pixels, shown, on top and not activated."""
    user = user32()
    old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    try:
        user.SetWindowPos(hwnd, None, x, y, 0, 0, 0x0040 | 0x0010 | 0x0001)  # SWP_SHOWWINDOW | NOACTIVATE | NOSIZE
    finally:
        user.SetThreadDpiAwarenessContext(old)


def foreground_pid():
    from ctypes import wintypes
    user, pid = user32(), wintypes.DWORD()
    front = user.GetForegroundWindow()
    if front:
        user.GetWindowThreadProcessId(front, ctypes.byref(pid))
    return pid.value


class OwnWindow:
    """A top-level window of this process with a thread of its own, which a subclass's make creates and shows; close ends
    it."""

    def __init__(self):
        self.hwnd = None
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        self.ready.wait(10)

    def _run(self):
        from ctypes import wintypes
        user32 = ctypes.WinDLL('user32', use_last_error=True)
        self.make(user32)
        self.ready.set()
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    def register(self, user32, name, proc, brush=None):
        """Registers the window class name with the window procedure proc and gives the calls make needs their types; the
        module that owns the class."""
        from ctypes import wintypes
        lresult = ctypes.c_ssize_t
        wndproc = ctypes.WINFUNCTYPE(lresult, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
        user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.DefWindowProcW.restype = lresult
        user32.CreateWindowExW.restype = wintypes.HWND
        user32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                           ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND,
                                           wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID]
        user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                        ctypes.c_int, wintypes.UINT]

        class WNDCLASSW(ctypes.Structure):
            _fields_ = [('style', wintypes.UINT), ('lpfnWndProc', wndproc), ('cbClsExtra', ctypes.c_int),
                        ('cbWndExtra', ctypes.c_int), ('hInstance', wintypes.HINSTANCE), ('hIcon', wintypes.HICON),
                        ('hCursor', wintypes.HANDLE), ('hbrBackground', wintypes.HBRUSH),
                        ('lpszMenuName', wintypes.LPCWSTR), ('lpszClassName', wintypes.LPCWSTR)]

        kernel32 = ctypes.WinDLL('kernel32')
        kernel32.GetModuleHandleW.restype = wintypes.HMODULE
        instance = kernel32.GetModuleHandleW(None)
        self._proc = wndproc(proc)  # kept while the window lives
        user32.RegisterClassW(ctypes.byref(WNDCLASSW(lpfnWndProc=self._proc, hInstance=instance, hbrBackground=brush,
                                                     lpszClassName=name)))
        return instance

    def close(self):
        if self.hwnd:
            from ctypes import wintypes
            post = ctypes.WinDLL('user32').PostMessageW
            post.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            post(self.hwnd, 0x0010, 0, 0)  # WM_CLOSE
        self.thread.join(5)


class TestWindow(OwnWindow):
    """Plain top-level windows of this process, painted COLOUR: the only windows the replay lets the helper read,
    capture or activate. second stays hidden until focus_second, crowd until show_crowd. The first holds two edits: edit
    with EDIT_TEXT and SELECTED selected, and password (ES_PASSWORD) with PASSWORD_TEXT; button, whose clicks
    (WM_COMMAND BN_CLICKED) clicks counts; and pane, a child window with no text holding check (an auto check box) and
    send, a button with a SEND_TEXT static text in it. The second holds named, a plain edit with NAMED_TEXT after a
    NAMED_LABEL label. crowd holds crowd_buttons, one button for each name of CROWD. combo_window, hidden until
    show_combo, holds combo, an editable combo box with COMBO_TEXT whose text its owner takes (adopted) only on
    CBN_EDITCHANGE, and combo_button. doc_window, hidden until show_document, holds doc, a RichEdit with DOC_TEXT, and
    inside it doc_secret, a password edit, while secret_in_document has made it."""

    def __init__(self):
        self.second = self.edit = self.password = self.button = self.named = None
        self.pane = self.check = self.send = self.crowd = None
        self.combo_window = self.combo = self.combo_button = None
        self.doc_window = self.doc = self.doc_secret = None
        self.crowd_buttons = []
        self.clicks = 0
        self.slow_change = 0  # seconds the window's thread sleeps on each change of the edit's text
        self.asleep = False  # while the window's thread sleeps in a change of the edit's text (slow_change)
        self.bounce = None  # the control send hands the keyboard focus on to as it takes it
        self.slow_focus = 0  # seconds the window's thread sleeps as send takes the keyboard focus
        self.secret = None  # a password edit inside send, while WM_SECRET has made it
        self.adopted = COMBO_TEXT  # the combo box's text as its owner last took it
        self.combo_codes = []  # the combo box's notification codes since reset_combo
        self.combo_bounce = False  # combo hands the keyboard focus on to combo_button as it takes it
        self.gone = None  # the id of a window created and destroyed at once
        self.text = None  # lines label paints over the first window, black on white
        super().__init__()

    def make(self, user32):
        from ctypes import wintypes
        user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.SetFocus.argtypes = [wintypes.HWND]
        user32.ActivateKeyboardLayout.argtypes = [ctypes.c_void_p, wintypes.UINT]
        user32.ActivateKeyboardLayout.restype = ctypes.c_void_p

        class PAINTSTRUCT(ctypes.Structure):
            _fields_ = [('hdc', wintypes.HDC), ('fErase', wintypes.BOOL), ('rcPaint', wintypes.RECT),
                        ('fRestore', wintypes.BOOL), ('fIncUpdate', wintypes.BOOL), ('rgbReserved', ctypes.c_byte * 32)]

        user32.BeginPaint.argtypes = user32.EndPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
        user32.BeginPaint.restype = wintypes.HDC
        user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        user32.FillRect.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT), ctypes.c_void_p]

        def proc(hwnd, msg, wparam, lparam):
            if msg == 0x0002 and hwnd == self.hwnd:  # WM_DESTROY
                user32.PostQuitMessage(0)
                return 0
            if msg == 0x000F and hwnd == self.hwnd and self.text:  # WM_PAINT
                paint, client = PAINTSTRUCT(), wintypes.RECT()
                dc = user32.BeginPaint(hwnd, ctypes.byref(paint))
                user32.GetClientRect(hwnd, ctypes.byref(client))
                user32.FillRect(dc, ctypes.byref(client), gdi32.GetStockObject(0))  # WHITE_BRUSH
                previous = gdi32.SelectObject(dc, font)
                gdi32.SetBkMode(dc, 1)  # TRANSPARENT
                for n, line in enumerate(self.text):
                    gdi32.TextOutW(dc, 24, 32 + n * 96, line, len(line))
                gdi32.SelectObject(dc, previous)
                user32.EndPaint(hwnd, ctypes.byref(paint))
                return 0
            if msg == 0x0111 and hwnd == self.hwnd and wparam == BUTTON_ID:  # WM_COMMAND, BN_CLICKED (0) << 16
                self.clicks += 1
            if msg == 0x0111 and hwnd == self.pane and wparam == 6 << 16 | SEND_ID and (self.bounce or self.slow_focus):
                time.sleep(self.slow_focus)  # BN_SETFOCUS
                if self.bounce:
                    user32.SetFocus(self.bounce)
                return 0
            if msg == WM_SECRET and hwnd == self.hwnd:
                if wparam:
                    self.secret = user32.CreateWindowExW(0, 'EDIT', PASSWORD_TEXT, style | 0x0020, 60, 4, 32, 16,
                                                         self.send, SECRET_ID, instance, None)
                else:
                    user32.DestroyWindow(self.secret)
                    self.secret = None
                return 0
            if msg == 0x0111 and hwnd == self.hwnd and wparam == 0x0300 << 16 | EDIT_ID and self.slow_change:
                self.asleep = True
                time.sleep(self.slow_change)  # EN_CHANGE: the edit's WM_SETTEXT returns after this
                self.asleep = False
            if msg == WM_DOC_SECRET and hwnd == self.doc_window:
                if wparam:
                    self.doc_secret = user32.CreateWindowExW(0, 'EDIT', PASSWORD_TEXT, style | 0x0020, 8, 8, 120, 24,
                                                             self.doc, DOC_SECRET_ID, instance, None)
                else:
                    user32.DestroyWindow(self.doc_secret)
                    self.doc_secret = None
                return 0
            if msg == WM_DOC_LABEL and hwnd == self.doc_window:
                if wparam:
                    self.doc_label = user32.CreateWindowExW(0, 'STATIC', NAMED_LABEL, 0x40000000 | 0x10000000, 8, 150, 48, 20,
                                                            self.doc_window, None, instance, None)
                    user32.SetWindowPos(self.doc_label, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010)  # first, before doc
                else:
                    user32.DestroyWindow(self.doc_label)
                return 0
            if msg == WM_HANG and hwnd == self.hwnd:
                time.sleep(wparam / 1000)
                return 0
            if msg == WM_LAYOUT and hwnd == self.hwnd:
                user32.ActivateKeyboardLayout(wparam, 0)
                return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.crowd:  # wParam: the index of a crowd button
                user32.SetFocus(self.crowd_buttons[wparam])
                return 0
            if msg == 0x0111 and hwnd == self.combo_window and wparam & 0xFFFF == COMBO_ID:
                self.combo_codes.append(wparam >> 16)
                if wparam >> 16 == 5:  # CBN_EDITCHANGE
                    buffer = ctypes.create_unicode_buffer(256)
                    user32.SendMessageW(self.combo, 0x000D, 256, ctypes.addressof(buffer))  # WM_GETTEXT
                    self.adopted = buffer.value
                if wparam >> 16 == 3 and self.combo_bounce:  # CBN_SETFOCUS
                    user32.SetFocus(self.combo_button)
                    return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.combo_window:
                user32.SetFocus(self.combo_button)
                return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.doc_window:
                user32.SetFocus(self.doc)
                user32.SendMessageW(self.doc, 0x00B1, 0, -1)  # EM_SETSEL: all of it
                return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.hwnd and not wparam:
                user32.SetFocus(None)
                return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.hwnd:
                # SetFocus works on this thread's windows only. EM_SETSEL: SELECTED in the edit, all of the password.
                target = self.edit if wparam == EDIT_ID else self.password
                user32.SetFocus(target)
                start = EDIT_TEXT.index(SELECTED)
                user32.SendMessageW(target, 0x00B1, *((start, start + len(SELECTED)) if wparam == EDIT_ID else (0, -1)))
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        gdi32 = ctypes.WinDLL('gdi32')
        gdi32.CreateSolidBrush.restype = wintypes.HBRUSH
        gdi32.GetStockObject.restype = gdi32.SelectObject.restype = gdi32.CreateFontW.restype = ctypes.c_void_p
        gdi32.SelectObject.argtypes = [wintypes.HDC, ctypes.c_void_p]
        gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
        gdi32.TextOutW.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.LPCWSTR, ctypes.c_int]
        gdi32.CreateFontW.argtypes = [ctypes.c_int] * 5 + [wintypes.DWORD] * 8 + [wintypes.LPCWSTR]
        # 44 px bold Microsoft YaHei, which has Latin and CJK glyphs; DEFAULT_CHARSET, ANTIALIASED_QUALITY
        font = gdi32.CreateFontW(-44, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 4, 0, 'Microsoft YaHei')
        red, green, blue = COLOUR
        brush = gdi32.CreateSolidBrush(red | green << 8 | blue << 16)
        instance = self.register(user32, 'C12ReplayWindow', proc, brush)
        user32.DestroyWindow.argtypes = [wintypes.HWND]
        self.gone = user32.CreateWindowExW(0, 'C12ReplayWindow', 'C12 gone window', 0x00CF0000, 0, 0, 100, 100,
                                           None, None, instance, None)
        user32.DestroyWindow(self.gone)
        r = WINDOW_RECT
        self.hwnd = user32.CreateWindowExW(0, 'C12ReplayWindow', WINDOW_TITLE, 0x00CF0000, r['x'], r['y'], r['width'],
                                           r['height'], None, None, instance, None)  # WS_OVERLAPPEDWINDOW
        # WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL, and ES_PASSWORD for the second.
        style = 0x40000000 | 0x10000000 | 0x00800000 | 0x00010000 | 0x0080
        self.edit = user32.CreateWindowExW(0, 'EDIT', EDIT_TEXT, style, 8, 8, 220, 24, self.hwnd, EDIT_ID, instance,
                                           None)
        self.password = user32.CreateWindowExW(0, 'EDIT', PASSWORD_TEXT, style | 0x0020, 236, 8, 160, 24, self.hwnd,
                                               PASSWORD_ID, instance, None)
        # WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON
        self.button = user32.CreateWindowExW(0, 'BUTTON', BUTTON_TEXT, 0x40000000 | 0x10000000 | 0x00010000, 400, 8,
                                             56, 24, self.hwnd, BUTTON_ID, instance, None)
        # Along the bottom edge, clear of the lines label paints. WS_CHILD | WS_VISIBLE, and BS_AUTOCHECKBOX.
        self.pane = user32.CreateWindowExW(0, 'C12ReplayWindow', None, 0x40000000 | 0x10000000, 8, 216, 240, 32,
                                           self.hwnd, PANE_ID, instance, None)
        self.check = user32.CreateWindowExW(0, 'BUTTON', CHECK_TEXT, 0x40000000 | 0x10000000 | 0x00010000 | 0x0003, 4,
                                            4, 120, 24, self.pane, CHECK_ID, instance, None)
        # BS_NOTIFY: its BN_SETFOCUS lets bounce move the focus on.
        self.send = user32.CreateWindowExW(0, 'BUTTON', SEND_TEXT, 0x40000000 | 0x10000000 | 0x00010000 | 0x4000, 132,
                                           4, 96, 24, self.pane, SEND_ID, instance, None)
        user32.CreateWindowExW(0, 'STATIC', SEND_TEXT, 0x40000000 | 0x10000000, 8, 4, 48, 16, self.send,
                               SEND_LABEL_ID, instance, None)
        # Not ShowWindow: its first call in a process takes the launcher's STARTUPINFO, which ssh sets to hidden.
        # SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE: shown, foreground untouched.
        user32.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0040 | 0x0010 | 0x0004 | 0x0001 | 0x0002)
        r = SECOND_RECT
        self.second = user32.CreateWindowExW(0, 'C12ReplayWindow', SECOND_TITLE, 0x00CF0000, r['x'], r['y'],
                                             r['width'], r['height'], None, None, instance, None)
        # WS_CHILD | WS_VISIBLE STATIC, then the plain edit: created after it, it follows it in z-order.
        user32.CreateWindowExW(0, 'STATIC', NAMED_LABEL, 0x40000000 | 0x10000000, 8, 8, 48, 24, self.second,
                               NAMED_LABEL_ID, instance, None)
        self.named = user32.CreateWindowExW(0, 'EDIT', NAMED_TEXT, style, 60, 8, 200, 24, self.second, NAMED_ID,
                                            instance, None)
        user32.CreateWindowExW(0, 'BUTTON', RESET_TEXT, 0x40000000 | 0x10000000 | 0x00010000, 8, 40, 200, 24, self.second,
                               RESET_ID, instance, None)
        r = CROWD_RECT
        self.crowd = user32.CreateWindowExW(0, 'C12ReplayWindow', CROWD_TITLE, 0x00CF0000, r['x'], r['y'], r['width'],
                                            r['height'], None, None, instance, None)
        for k, name in enumerate(CROWD):  # 12 a row, 48 x 16 each
            self.crowd_buttons.append(user32.CreateWindowExW(0, 'BUTTON', name, 0x40000000 | 0x10000000 | 0x00010000,
                                                             4 + k % 12 * 50, 4 + k // 12 * 18, 48, 16, self.crowd,
                                                             200 + k, instance, None))
        r = COMBO_RECT
        self.combo_window = user32.CreateWindowExW(0, 'C12ReplayWindow', COMBO_TITLE, 0x00CF0000, r['x'], r['y'],
                                                   r['width'], r['height'], None, None, instance, None)
        # WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_VSCROLL, CBS_DROPDOWN | CBS_AUTOHSCROLL
        self.combo = user32.CreateWindowExW(0, 'COMBOBOX', None, 0x40000000 | 0x10000000 | 0x00010000 | 0x00200000
                                            | 0x0002 | 0x0040, 8, 8, 200, 160, self.combo_window, COMBO_ID, instance,
                                            None)
        self.combo_button = user32.CreateWindowExW(0, 'BUTTON', 'Other', 0x40000000 | 0x10000000 | 0x00010000, 216, 8,
                                                   80, 24, self.combo_window, COMBO_BUTTON_ID, instance, None)
        self.reset_combo()
        ctypes.WinDLL('Msftedit.dll')  # registers RICHEDIT50W
        r = DOC_RECT
        self.doc_window = user32.CreateWindowExW(0, 'C12ReplayWindow', DOC_TITLE, 0x00CF0000, r['x'], r['y'],
                                                 r['width'], r['height'], None, None, instance, None)
        # WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | WS_VSCROLL, ES_MULTILINE | ES_AUTOVSCROLL
        self.doc = user32.CreateWindowExW(0, 'RICHEDIT50W', DOC_TEXT, 0x40000000 | 0x10000000 | 0x00800000
                                          | 0x00010000 | 0x00200000 | 0x0004 | 0x0040, 8, 8, 320, 140,
                                          self.doc_window, DOC_ID, instance, None)

    def focus_second(self):
        """Shows the second window and gives it the foreground; whether it has it within 2 s."""
        user = user32()
        # SWP_SHOWWINDOW | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE
        user.SetWindowPos(self.second, None, 0, 0, 0, 0, 0x0040 | 0x0004 | 0x0001 | 0x0002)
        user.SetForegroundWindow(self.second)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != self.second and time.monotonic() < deadline:
            time.sleep(0.05)
        return user.GetForegroundWindow() == self.second

    def focus_first(self):
        """Gives the first window the foreground; whether it has it within 2 s."""
        user = user32()
        user.SetForegroundWindow(self.hwnd)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != self.hwnd and time.monotonic() < deadline:
            time.sleep(0.05)
        return user.GetForegroundWindow() == self.hwnd

    def focus_control(self, control):
        """Moves the keyboard focus to the edit (EDIT_ID) or the password edit (PASSWORD_ID) and sets its selection, or
        off every control (0)."""
        user32().SendMessageW(self.hwnd, WM_FOCUS_CONTROL, control, 0)

    def secret_in_send(self, on):
        """Makes a password edit with PASSWORD_TEXT inside send (secret), or destroys it."""
        user32().SendMessageW(self.hwnd, WM_SECRET, 1 if on else 0, 0)

    def secret_in_document(self, on):
        """Makes a password edit with PASSWORD_TEXT inside doc (doc_secret), or destroys it."""
        user32().SendMessageW(self.doc_window, WM_DOC_SECRET, 1 if on else 0, 0)

    def label_document(self, on):
        """Puts a NAMED_LABEL label before doc, after which UIA names it, or takes it away."""
        user32().SendMessageW(self.doc_window, WM_DOC_LABEL, 1 if on else 0, 0)

    def fix_document(self, on):
        """Makes doc read-only (EM_SETREADONLY), or writable again."""
        user32().SendMessageW(self.doc, 0x00CF, 1 if on else 0, 0)

    def caret_in_edit(self, at):
        """Moves the keyboard focus to the edit with an empty selection at UTF-16 offset at (EM_SETSEL)."""
        self.focus_control(EDIT_ID)
        user32().SendMessageW(self.edit, 0x00B1, at, at)

    def edit_selection(self):
        """The start and end of the edit's selection, in UTF-16 units (EM_GETSEL)."""
        got = user32().SendMessageW(self.edit, 0x00B0, 0, 0)
        return got & 0xFFFF, got >> 16 & 0xFFFF

    def hang(self, seconds):
        """The windows' thread sleeps for seconds from now: UIA's calls into the test window wait meanwhile."""
        user32().PostMessageW(self.hwnd, WM_HANG, int(seconds * 1000), 0)

    def switch_layout(self, layout):
        """The windows' thread activates the keyboard layout layout (an HKL)."""
        user32().SendMessageW(self.hwnd, WM_LAYOUT, layout, 0)

    def layout(self):
        """The keyboard layout (an HKL) of the windows' thread."""
        user = ctypes.WinDLL('user32')
        user.GetKeyboardLayout.restype = ctypes.c_void_p
        return user.GetKeyboardLayout(user32().GetWindowThreadProcessId(self.hwnd, None))

    def keyboard_focus(self):
        """The window that holds the keyboard focus on the windows' thread, or None."""
        from ctypes import wintypes

        class GuiThreadInfo(ctypes.Structure):
            _fields_ = [('cbSize', wintypes.DWORD), ('flags', wintypes.DWORD), ('hwndActive', wintypes.HWND),
                        ('hwndFocus', wintypes.HWND), ('hwndCapture', wintypes.HWND), ('hwndMenuOwner', wintypes.HWND),
                        ('hwndMoveSize', wintypes.HWND), ('hwndCaret', wintypes.HWND), ('rcCaret', wintypes.RECT)]

        user, info = user32(), GuiThreadInfo(cbSize=ctypes.sizeof(GuiThreadInfo))
        user.GetGUIThreadInfo.argtypes = [wintypes.DWORD, ctypes.POINTER(GuiThreadInfo)]
        thread = user.GetWindowThreadProcessId(self.hwnd, None)
        return info.hwndFocus if user.GetGUIThreadInfo(thread, ctypes.byref(info)) else None

    def edit_text(self):
        """The edit's text (WM_GETTEXT, answered on the window's thread)."""
        buffer = ctypes.create_unicode_buffer(1024)
        user32().SendMessageW(self.edit, 0x000D, 1024, ctypes.addressof(buffer))
        return buffer.value

    def set_edit_text(self, text):
        """Replaces the edit's text (WM_SETTEXT, handled on the window's thread)."""
        buffer = ctypes.create_unicode_buffer(text)
        user32().SendMessageW(self.edit, 0x000C, 0, ctypes.addressof(buffer))

    def secure_edit(self, on):
        """Makes the edit a password edit (EM_SETPASSWORDCHAR '*', and the ES_PASSWORD style UIA's IsPassword reads)
        or a plain one again."""
        user = user32()
        user.SendMessageW(self.edit, 0x00CC, ord('*') if on else 0, 0)
        style = user.GetWindowLongW(self.edit, -16)  # GWL_STYLE
        user.SetWindowLongW(self.edit, -16, style | 0x0020 if on else style & ~0x0020)

    def close_second(self):
        """Closes the second window; whether it is gone within 5 s."""
        user = user32()
        user.PostMessageW(self.second, 0x0010, 0, 0)  # WM_CLOSE
        deadline = time.monotonic() + 5
        while user.IsWindow(self.second) and time.monotonic() < deadline:
            time.sleep(0.05)
        return not user.IsWindow(self.second)

    def label(self, lines):
        """Paints lines over the first window, black on white, or its plain COLOUR again for None."""
        from ctypes import wintypes
        self.text = lines
        invalidate = ctypes.WinDLL('user32').InvalidateRect
        invalidate.argtypes = [wintypes.HWND, ctypes.c_void_p, wintypes.BOOL]
        invalidate(self.hwnd, None, True)

    def cover(self, on, topmost=False):
        """Puts the second window over the middle of the first, above it (topmost: above every window that is not
        always on top) and not activated, or back at SECOND_RECT, no longer always on top."""
        r = WINDOW_RECT if on else SECOND_RECT
        x, y = (r['x'] + r['width'] // 2 - 60, r['y'] + r['height'] // 2 - 40) if on else (r['x'], r['y'])
        # HWND_TOP or HWND_TOPMOST and SWP_SHOWWINDOW | SWP_NOACTIVATE, or HWND_NOTOPMOST and SWP_NOACTIVATE
        after = (-1 if topmost else None) if on else -2
        user32().SetWindowPos(self.second, ctypes.c_void_p(after) if after else None, x, y, 120 if on else r['width'],
                              80 if on else r['height'], 0x0040 | 0x0010 if on else 0x0010)

    @contextlib.contextmanager
    def second_behind_first(self):
        """Shows the second window on the first's exact rect, right behind it and not activated, for the block; back
        at SECOND_RECT after it, and hidden if it was."""
        user, r, back = user32(), WINDOW_RECT, SECOND_RECT
        shown = user.IsWindowVisible(self.second)
        # SWP_SHOWWINDOW | SWP_NOACTIVATE
        user.SetWindowPos(self.second, self.hwnd, r['x'], r['y'], r['width'], r['height'], 0x0040 | 0x0010)
        try:
            yield
        finally:
            # SWP_NOACTIVATE | SWP_NOZORDER, and SWP_HIDEWINDOW
            user.SetWindowPos(self.second, None, back['x'], back['y'], back['width'], back['height'],
                              0x0010 | 0x0004 | (0 if shown else 0x0080))

    def show_crowd(self, on):
        """Shows the crowd window at CROWD_RECT, on top and not activated, or hides it."""
        r = CROWD_RECT
        # SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOSIZE, or SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE
        user32().SetWindowPos(self.crowd, None, r['x'], r['y'], 0, 0,
                              0x0040 | 0x0010 | 0x0001 if on else 0x0080 | 0x0010 | 0x0004 | 0x0001)

    def focus_crowd(self, k):
        """Gives the crowd window the foreground and the keyboard focus to its button k; whether it has the foreground
        within 2 s."""
        user = user32()
        user.SetForegroundWindow(self.crowd)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != self.crowd and time.monotonic() < deadline:
            time.sleep(0.05)
        user.SendMessageW(self.crowd, WM_FOCUS_CONTROL, k, 0)
        return user.GetForegroundWindow() == self.crowd

    def show_combo(self, on):
        """Shows the combo window at COMBO_RECT, on top and not activated, or hides it."""
        r = COMBO_RECT
        user32().SetWindowPos(self.combo_window, None, r['x'], r['y'], 0, 0,
                              0x0040 | 0x0010 | 0x0001 if on else 0x0080 | 0x0010 | 0x0004 | 0x0001)

    def focus_combo_button(self):
        """Gives the combo window the foreground and the keyboard focus to combo_button; whether it has the foreground
        within 2 s."""
        user = user32()
        user.SetForegroundWindow(self.combo_window)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != self.combo_window and time.monotonic() < deadline:
            time.sleep(0.05)
        user.SendMessageW(self.combo_window, WM_FOCUS_CONTROL, 0, 0)
        return user.GetForegroundWindow() == self.combo_window

    def combo_text(self):
        """The combo box's text (WM_GETTEXT, answered on the window's thread)."""
        buffer = ctypes.create_unicode_buffer(256)
        user32().SendMessageW(self.combo, 0x000D, 256, ctypes.addressof(buffer))
        return buffer.value

    def reset_combo(self):
        """COMBO_TEXT in the combo box again (WM_SETTEXT), taken by its owner, and no notification noted."""
        buffer = ctypes.create_unicode_buffer(COMBO_TEXT)
        user32().SendMessageW(self.combo, 0x000C, 0, ctypes.addressof(buffer))
        self.adopted = COMBO_TEXT
        self.combo_codes.clear()

    def checked(self):
        """The check box's state (BM_GETCHECK)."""
        return user32().SendMessageW(self.check, 0x00F0, 0, 0)

    def uncheck(self):
        user32().SendMessageW(self.check, 0x00F1, 0, 0)  # BM_SETCHECK BST_UNCHECKED

    def show_document(self, on):
        """Shows the document window at DOC_RECT, on top and not activated, or hides it."""
        r = DOC_RECT
        user32().SetWindowPos(self.doc_window, None, r['x'], r['y'], 0, 0,
                              0x0040 | 0x0010 | 0x0001 if on else 0x0080 | 0x0010 | 0x0004 | 0x0001)

    def focus_document(self):
        """Gives the document window the foreground and the keyboard focus to doc with all of its text selected;
        whether it has the foreground within 2 s."""
        user = user32()
        user.SetForegroundWindow(self.doc_window)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != self.doc_window and time.monotonic() < deadline:
            time.sleep(0.05)
        user.SendMessageW(self.doc_window, WM_FOCUS_CONTROL, 0, 0)
        return user.GetForegroundWindow() == self.doc_window

    def close(self):
        if self.second:
            self.close_second()
        if self.hwnd:
            from ctypes import wintypes
            post = ctypes.WinDLL('user32').PostMessageW
            post.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            post(self.hwnd, 0x0010, 0, 0)  # WM_CLOSE
        self.thread.join(5)


class NoiseWindow(OwnWindow):
    """A borderless per-monitor-aware window of this process, NOISE_SIZE physical pixels of random colour: its PNG is
    too big for one answer line once base64 encoded. Shown without activation until close."""

    def make(self, user32):
        from ctypes import wintypes
        gdi32 = ctypes.WinDLL('gdi32')
        user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        width, height = NOISE_SIZE
        pixels = os.urandom(width * height * 4)

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [('biSize', wintypes.DWORD), ('biWidth', ctypes.c_long), ('biHeight', ctypes.c_long),
                        ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
                        ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', ctypes.c_long),
                        ('biYPelsPerMeter', ctypes.c_long), ('biClrUsed', wintypes.DWORD),
                        ('biClrImportant', wintypes.DWORD)]

        class PAINTSTRUCT(ctypes.Structure):
            _fields_ = [('hdc', wintypes.HDC), ('fErase', wintypes.BOOL), ('rcPaint', wintypes.RECT),
                        ('fRestore', wintypes.BOOL), ('fIncUpdate', wintypes.BOOL), ('rgbReserved', ctypes.c_byte * 32)]

        class MINMAXINFO(ctypes.Structure):
            _fields_ = [('ptReserved', wintypes.POINT), ('ptMaxSize', wintypes.POINT),
                        ('ptMaxPosition', wintypes.POINT), ('ptMinTrackSize', wintypes.POINT),
                        ('ptMaxTrackSize', wintypes.POINT)]

        header = BITMAPINFOHEADER(biSize=ctypes.sizeof(BITMAPINFOHEADER), biWidth=width, biHeight=-height, biPlanes=1,
                                  biBitCount=32)  # top-down BI_RGB
        user32.BeginPaint.argtypes = user32.EndPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
        user32.BeginPaint.restype = wintypes.HDC
        gdi32.SetDIBitsToDevice.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD, wintypes.DWORD,
                                            ctypes.c_int, ctypes.c_int, wintypes.UINT, wintypes.UINT, ctypes.c_char_p,
                                            ctypes.c_void_p, wintypes.UINT]

        def proc(hwnd, msg, wparam, lparam):
            if msg == 0x0024:  # WM_GETMINMAXINFO: no clamp to the screen's size
                info = ctypes.cast(lparam, ctypes.POINTER(MINMAXINFO)).contents
                info.ptMaxSize.x = info.ptMaxTrackSize.x = width
                info.ptMaxSize.y = info.ptMaxTrackSize.y = height
                return 0
            if msg == 0x000F:  # WM_PAINT
                paint = PAINTSTRUCT()
                dc = user32.BeginPaint(hwnd, ctypes.byref(paint))
                gdi32.SetDIBitsToDevice(dc, 0, 0, width, height, 0, 0, 0, height, pixels, ctypes.byref(header), 0)
                user32.EndPaint(hwnd, ctypes.byref(paint))
                return 0
            if msg == 0x0002:  # WM_DESTROY
                user32.PostQuitMessage(0)
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        instance = self.register(user32, 'C12ReplayNoise', proc)
        # WS_EX_NOACTIVATE; WS_POPUP
        self.hwnd = user32.CreateWindowExW(0x08000000, 'C12ReplayNoise', 'C12 replay noise window',
                                           0x80000000, 0, 0, width, height, None, None, instance, None)
        # SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE, as TestWindow shows its window.
        user32.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0040 | 0x0010 | 0x0004 | 0x0001 | 0x0002)


def requests_of(path):
    return [m for m in (json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip())
            if 'op' in m]


def not_sent(request):
    """A microphone request: it opens the microphone, which may show the system's first-use prompt."""
    return request['op'] == 'permissions.request' and request['params'].get('kind') == 'microphone'


def desktop_visible():
    """False in session 0 (ssh): its desktop window lacks WS_VISIBLE, so no top-level window counts as visible."""
    from ctypes import wintypes
    user32 = ctypes.WinDLL('user32')
    user32.GetDesktopWindow.restype = wintypes.HWND
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    return bool(user32.IsWindowVisible(user32.GetDesktopWindow()))


def find_test_window(exe, window, checks):
    """The test window's entry in windows.list, or None when no window can be visible here."""
    if not desktop_visible():
        checks.skip('no visible desktop (session 0): no reading of a real window; windows.list, windows.at_point, '
                    'apps.activate and apps.running regular are checked for shape only')
        return None
    helper = Helper(exe)
    helper.request(HELLO)
    got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'windows.list',
                          'params': {'pid': os.getpid(), 'include_titles': True}})
    bare = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'windows.list', 'params': {'pid': os.getpid()}})
    point = physical_rect(window.hwnd)
    hit = helper.request({'v': PROTOCOL, 'id': 4, 'op': 'windows.at_point',
                          'params': {'point': {'x': point['x'] + 20, 'y': point['y'] + 60}}})
    helper.exit_code()
    listed = (got or {}).get('result', {}).get('windows', [])
    found = next((w for w in listed if w['window_id'] == window.hwnd), None)
    checks.expect(found is not None and found.get('title') == WINDOW_TITLE, 'windows.list finds the test window',
                  f'answer {got!r:.300}')
    plain = next((w for w in (bare or {}).get('result', {}).get('windows', []) if w['window_id'] == window.hwnd), {})
    at = (hit or {}).get('result', {}).get('window') or {}
    checks.expect(found is not None and plain.get('app_id') == found.get('app_id') is not None
                  and 'title' not in plain and 'app_name' not in plain
                  and (at.get('window_id') != window.hwnd or (at.get('app_id') == found['app_id'] and 'title' not in at)),
                  'windows.list and windows.at_point without include_titles give the app_id and no title',
                  f'list entry {plain!a:.300}, at_point {hit!a:.300}')
    return found


def aim(request, helper, target, window):
    """The request with every pid, point, window, rect, display and app id that could reach another program's window
    pointed at ours; capture.window's id that no window has stays gone (a destroyed window of ours)."""
    op, params = request['op'], dict(request['params'])
    if op == 'capture.window':
        params['window_id'] = (window.gone if params['window_id'] == GONE_WINDOW_ID
                               else (target or {}).get('window_id', window.hwnd))
    elif op == 'ocr.recognize' and 'window_id' in params:
        params['window_id'] = (target or {}).get('window_id', window.hwnd)
    elif op == 'stream.start':
        params['pid'] = os.getpid()
        params['window_id'] = (window.gone if params['window_id'] == GONE_WINDOW_ID
                               else (target or {}).get('window_id', window.hwnd))
    elif op == 'apps.activate':
        if 'pid' in params:
            params['pid'] = os.getpid()
        else:
            params['app_id'] = ABSENT_APP
    elif op == 'console.focus':
        params['pid'] = helper.proc.pid  # in the replay's console, under the replay
    elif op == 'windows.nudge':
        params.update(pid=helper.proc.pid, window_id=2147483647)
    elif op == 'windows.at_point' and params.get('include_titles'):
        bounds = (target or {}).get('bounds')
        params['point'] = ({'x': bounds['x'] + bounds['width'] // 2, 'y': bounds['y'] + bounds['height'] // 2}
                           if bounds else {'x': -100000, 'y': -100000})
    elif op == 'process.usage':
        params['pids'] = [helper.proc.pid, os.getpid()]
    elif op == 'system.usage':
        params['pids'] = [helper.proc.pid, 2147483647]
    elif op == 'browser.front_tab':
        params['app_id'] = ABSENT_APP
    elif op == 'control.observe':
        params['pid'] = os.getpid()
        params['window_id'] = (target or {}).get('window_id', window.hwnd)
    elif op in AX:
        if params.get('pid') is not None:
            params['pid'] = os.getpid()
        if 'window_bounds' in params:
            params['window_bounds'] = (target or {}).get('bounds', WINDOW_RECT)
        if op == 'ax.hit_chain':
            bounds = (target or {}).get('bounds')
            params['point'] = ({'x': bounds['x'] + bounds['width'] // 2, 'y': bounds['y'] + bounds['height'] // 2}
                               if bounds else {'x': -100000, 'y': -100000})
            params['exclude_pids'] = [helper.proc.pid]
    elif op == 'control.listen':
        params['endpoint'] = rf'\\.\pipe\c12-replay-{helper.proc.pid}-control'
    return dict(request, params=params)


def image_size(data, kind):
    """(width, height) of a whole PNG (signature, IHDR, IEND) or JPEG (SOI, SOF, EOI); None when data is not one."""
    if kind == 'png':
        if data[:8] != b'\x89PNG\r\n\x1a\n' or data[12:16] != b'IHDR' or data[-8:-4] != b'IEND':
            return None
        return struct.unpack('>II', data[16:24])
    if data[:2] != b'\xff\xd8' or data[-2:] != b'\xff\xd9':
        return None
    at = 2
    while at + 9 <= len(data) and data[at] == 0xFF:
        marker, length = data[at + 1], int.from_bytes(data[at + 2:at + 4], 'big')
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack('>HH', data[at + 5:at + 9])
            return width, height
        at += 2 + length
    return None


def check_capture(checks, name, request, got, target, window):
    """The image's shape and that it decodes; without a desktop (session 0) a failure with one of the op's codes."""
    op, params = request['op'], request['params']
    code = got.get('error', {}).get('code')
    if op == 'capture.window' and params['window_id'] == window.gone:
        checks.expect(code == 'window_gone', f'{name} of a destroyed window answers window_gone', f'answer {got!r:.300}')
        return
    if not got.get('ok'):
        if target is None:
            print(f'note: {name} answers {code} ({got.get("error", {}).get("message")}) without a desktop', flush=True)
        checks.expect(target is None and code in SPEC['ops'][op]['errors'],
                      f'{name} succeeds, or without a desktop fails with a code of its op', f'answer {got!r:.300}')
        return
    result = got['result']
    if op == 'capture.window':
        image = result['image']
        size = image_size(base64.b64decode(image['data']), image['format'])
        longest = params.get('max_long_side')
        checks.expect(image['format'] == params.get('format', 'png') and size == (image['width'], image['height'])
                      and (not longest or max(size) <= longest), f'{name} is a whole image of its size',
                      f'format {image["format"]}, {image["width"]}x{image["height"]}, decoded size {size}')
    else:
        side = params['side']
        rgba = base64.b64decode(result['rgba'])
        checks.expect(result['width'] == result['height'] == side and len(rgba) == side * side * 4,
                      f'{name} is side x side RGBA', f'{result["width"]}x{result["height"]}, {len(rgba)} bytes')


def check_stream(checks, name, request, got, helper, target, window):
    """stream.start's answer names the window and the helper as the capturer; params out of range are bad_request, a
    destroyed window window_gone, and without a desktop it may fail with one of its op's codes."""
    op, params = request['op'], request['params']
    code = got.get('error', {}).get('code')
    if op == 'stream.stop':
        checks.expect(isinstance(got.get('result', {}).get('stopped'), bool), f'{name} answers stopped', f'answer {got!r:.300}')
        return
    if params.get('max_fps', 1) > 60:
        checks.expect(code == 'bad_request', f'{name} with max_fps over 60 answers bad_request', f'answer {got!r:.300}')
        return
    if params['window_id'] == window.gone:
        checks.expect(code == 'window_gone', f'{name} of a destroyed window answers window_gone', f'answer {got!r:.300}')
        return
    if not got.get('ok'):
        if target is None:
            print(f'note: {name} answers {code} ({got.get("error", {}).get("message")}) without a desktop', flush=True)
        checks.expect(target is None and code in SPEC['ops'][op]['errors'] + ['timeout'],
                      f'{name} succeeds, or without a desktop fails with a code of its op', f'answer {got!r:.300}')
        return
    result = got['result']
    checks.expect(set(result) == {'window_id', 'capturer_pid', 'replaced'} and result['window_id'] == params['window_id']
                  and result['capturer_pid'] == helper.proc.pid and isinstance(result['replaced'], bool),
                  f'{name} answers the window and the helper as the capturer', f'result {result}')


_host_ocr = []


def host_ocr_languages():
    """The tags of OcrEngine.AvailableRecognizerLanguages as Windows PowerShell reads them, apart from the helper."""
    if not _host_ocr:
        script = ('[void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]; '
                  '[Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }')
        run = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                             capture_output=True, text=True, timeout=120, encoding='utf-8', errors='replace')
        _host_ocr.append([line.strip() for line in run.stdout.splitlines() if line.strip()])
        print(f'note: Windows has OCR recognizer languages {_host_ocr[0]}', flush=True)
    return _host_ocr[0]


def check_ocr(checks, name, request, got, target):
    """ocr.recognize's shape and languages against PowerShell's list; ocr_unavailable only without a language."""
    op, params = request['op'], request['params']
    host = host_ocr_languages()
    code = got.get('error', {}).get('code')
    if code == 'ocr_unavailable':
        checks.expect(not host, f'{name} is ocr_unavailable only without a recognizer language', f'Windows has {host}')
        return
    if not got.get('ok'):
        print(f'note: {name} answers {code} ({got.get("error", {}).get("message")})', flush=True)
        checks.expect(target is None and 'window_id' in params and code in SPEC['ops'][op]['errors'],
                      f'{name} succeeds, or by window_id without a desktop fails with a code of its op',
                      f'answer {got!a:.300}')
        return
    result = got['result']
    lines = result['lines']
    inside = all(0 <= b['x'] and 0 <= b['y'] and b['x'] + b['width'] <= 1.001 and b['y'] + b['height'] <= 1.001
                 for b in (line['bounds'] for line in lines))
    checks.expect(result['text'] == '\n'.join(line['text'] for line in lines) and inside
                  and set(result['languages']) <= set(host) and result['languages'],
                  f'{name} text is its lines, bounds within 0..1, languages Windows has', f'result {result!a:.300}')


def check_answer(checks, name, request, got, hello, helper, target, window):
    op, params = request['op'], request['params']
    if op == 'windows.nudge':
        checks.expect(got.get('error', {}).get('code') == 'window_gone', f'{name} refuses a stale window')
        return
    if op in CAPTURES:
        return check_capture(checks, name, request, got, target, window)
    if op in STREAM:
        return check_stream(checks, name, request, got, helper, target, window)
    if op == 'ocr.recognize':
        return check_ocr(checks, name, request, got, target)
    if op in AX:
        return check_ax(checks, name, request, got, target)
    if op in CONTROL:
        return check_control(checks, name, request, got, target)
    if op == 'control.respond':
        checks.expect(got.get('error', {}).get('code') == 'conn_gone', f'{name} with no client answers conn_gone',
                      f'answer {got!r:.300}')
        return
    if op in VOICE:
        return check_voice(checks, name, request, got)
    if op in SESSION or op in IMPLEMENTED:
        if not checks.expect(got.get('ok') is True, f'{name} succeeds', f'answer {got!r:.300}'):
            return
    elif hello and op not in hello['ops']:
        checks.expect(got.get('error', {}).get('code') == 'unsupported', f'{name} is unsupported',
                      f'answer {got!r:.300}')
        return
    result = got.get('result', {})
    if op == 'hello':
        checks.expect(set(result.get('ops', [])) == SESSION | IMPLEMENTED, f'{name} lists the implemented ops',
                      f'ops {result.get("ops")}')
        checks.expect(set(result.get('events', [])) == EVENTS, f'{name} lists the watches\' events',
                      f'events {result.get("events")}')
    elif op == 'workspace.watch' and params['enabled']:
        checks.expect(set(result) == {'watching', 'front_pid'} and result['watching'] is True
                      and (result['front_pid'] is None or type(result['front_pid']) is int),
                      f'{name} answers watching and the front app\'s pid or null', f'result {result}')
    elif op in WATCHES:
        checks.expect(result == {'watching': params['enabled']}, f'{name} answers watching only', f'result {result}')
    elif op == 'attention.sample':
        check_sample(checks, name, params, result)
    elif op == 'control.listen':
        checks.expect(result == {'endpoint': params['endpoint']}, f'{name} answers its endpoint', f'result {result}')
    elif op == 'process.usage':
        pids = {u['pid'] for u in result.get('usage', [])}
        checks.expect(pids == set(params['pids']), f'{name} reads the helper and the replay', f'pids {sorted(pids)}')
    elif op == 'system.usage':
        usage = result.get('usage', [])
        gpu = result.get('gpu') or {}
        print(f'system.usage sample: {json.dumps(result)}')
        checks.expect({u['pid'] for u in usage} == {helper.proc.pid}
                      and all(u['cpu_time_ns'] > 0 and u['memory_bytes'] > 0 for u in usage)
                      and 0 < result['memory_used_bytes'] < result['memory_total_bytes']
                      and 0 < result['cpu_busy_ns'] < result['cpu_total_ns']
                      and (gpu.get('memory_used_bytes') is None or gpu['memory_used_bytes'] <= gpu['memory_total_bytes']),
                      f'{name} reads the machine and the helper\'s tree, the replay above it left out',
                      f'result {result!a:.300}')
    elif op == 'apps.activate' and 'pid' in params and target:
        checks.expect(result.get('pid') == os.getpid(), f'{name} finds the test window', f'result {result}')
    elif op == 'apps.activate':
        checks.expect(result == {'activated': False, 'pid': None}, f'{name} of an app that is not running',
                      f'result {result}')
    elif op == 'console.focus' and target:
        checks.expect(result.get('window') is not None, f'{name} finds a window of the replay\'s console or the replay',
                      f'result {result}')
    elif op == 'browser.front_tab':
        checks.expect(result == {'url_host': None, 'incognito': None, 'window_id': None},
                      f'{name} of an app that is no browser names no window',
                      f'result {result}')
    elif op == 'windows.at_point' and params.get('include_titles') and target:
        window = result.get('window') or {}
        checks.expect(window.get('window_id') == target['window_id'] and window.get('title') == WINDOW_TITLE,
                      f'{name} hits the test window', f'window id {window.get("window_id")}')
    elif op == 'apps.running' and target:
        mine = [a for a in result.get('apps', []) if a['pid'] == os.getpid()]
        checks.expect(len(mine) == 1 and mine[0].get('regular') is True, f'{name} lists the replay as regular',
                      f'entries {mine}')
    elif op == 'permissions.status':
        others = {k: v for k, v in result.items() if k not in ('microphone', 'notifications')}
        checks.expect(set(others.values()) == {'notApplicable'}, f'{name} on Windows', f'result {result}')
        checks.expect(result.get('notifications') in ('granted', 'denied', 'notDetermined', 'notApplicable'),
                      f'{name} notifications is a protocol state', f'result {result}')


def check_ax(checks, name, request, got, target):
    """Success, or without a desktop one of the op's own codes (validate.check has checked the types); and what Windows
    leaves out."""
    op, params = request['op'], request['params']
    code = got.get('error', {}).get('code')
    if not got.get('ok'):
        print(f'note: {name} answers {code} ({got.get("error", {}).get("message")})', flush=True)
        checks.expect(target is None and code in SPEC['ops'][op]['errors'],
                      f'{name} succeeds, or without a desktop fails with a code of its op', f'answer {got!r:.300}')
        return
    result = got['result']
    if op == 'ax.watch':
        pid, watch_id = params['pid'], params.get('watch_id')
        want = dict({'watching': pid is not None, 'pid': pid}, **({'watch_id': watch_id} if watch_id else {}))
        if pid is not None:
            # Windows registers no geometry notification, so it is not subscribed.
            want.update(element=result.get('element'), window=result.get('window'),
                        subscribed=sorted(set(params['notifications']) - {'geometry'}))
        if pid is not None and params.get('manual_accessibility'):
            want['manual_accessibility'] = False
        window = result.get('window') or {}
        checks.expect(result == want and window.get('doc', None) is None and 'doc' not in (result.get('element') or {}),
                      f'{name} answers watching, pid, watch_id, element and window, no doc, manual_accessibility false',
                      f'keys {sorted(result)}')
    elif op == 'ax.window_tree':
        lines = result['text'].split('\n') if result['text'] else []
        checks.expect(result['mode'] in ('full', 'diff', 'no_change') and re.fullmatch(r't-\d+', result['tree_id'])
                      and (result['mode'] != 'full' or len(lines) == result['lines'])
                      and (result['matched'] or (lines, result['lines']) == ([], 0)),
                      f'{name} is a tree of its line count, or no window', f'result {result!r:.300}')
    elif op == 'ax.focused':
        checks.expect('app_pid' not in result, f'{name} has no app_pid on Windows', f'result {result!r:.300}')


def check_control(checks, name, request, got, target):
    """The fixtures' control requests: observe of the test window, which needs a desktop; act and read of the
    fixtures' snapshot ids, which no helper gave."""
    op, params = request['op'], request['params']
    code = got.get('error', {}).get('code')
    if op == 'control.observe' and target is None:
        checks.expect(code == 'window_gone', f'{name} without a desktop answers window_gone', f'answer {got!r:.300}')
        return
    if op == 'control.observe':
        pinned = (got.get('result') or {}).get('target') or {}
        checks.expect(got.get('ok') is True and (pinned.get('pid'), pinned.get('window_id'), pinned.get('bounds'))
                      == (os.getpid(), target['window_id'], target['bounds']), f'{name} observes the test window',
                      f'answer {got!a:.300}')
        return
    want = 'stale_snapshot'
    if op == 'control.act' and params['action'] in ('press', 'set_value', 'type') and 'element_id' not in params:
        want = 'element_required'
    if op == 'control.act' and params['action'] == 'key' and refused_key(params, 'windows'):
        want = 'action_refused'
    checks.expect(code == want, f'{name} answers {want}', f'answer {got!r:.300}')


def refused_key(params, platform):
    """Whether ops.json's refused_keys of platform refuse the key action's key and modifiers."""
    modifiers = set(params.get('modifiers', []))
    return any(all(part in modifiers if part in ('cmd', 'ctrl', 'alt', 'shift') else part == params['key']
                   for part in entry.split('+')) for entry in SPEC['refused_keys'][platform])


def check_sample(checks, name, params, result):
    """The fields that do not depend on the desktop; validate.check has checked the types."""
    fixed = {key: result.get(key, 'absent') for key in NULL_ON_WINDOWS}
    checks.expect(set(fixed.values()) == {None} and type(result.get('secure_input')) is bool,
                  f'{name} answers the Windows constants and a bool secure_input',
                  f'fields {fixed}, secure_input {result.get("secure_input", "absent")!r}')
    role, native, window, window_native, subrole = (result.get(key) for key in FOCUS_FIELDS)
    checks.expect((role is None) == (native is None) and (window is None) == (window_native is None)
                  and (role is not None or window is None) and (window is not None or subrole is None)
                  and (window is None or (window, window_native) == ('AXWindow', 'Window'))
                  and subrole in (None, 'AXDialog'),
                  f'{name} focus roles come in pairs, the window\'s of a Window',
                  f'fields {[result.get(key) for key in FOCUS_FIELDS]}')
    pids = result.get('video_pids', 'absent')
    checks.expect((pids is None or isinstance(pids, list) and pids == sorted(set(pids)))
                  and (pids is None or params.get('include_media', True)) and result.get('screen_mode', 'absent')
                  in (*SCREEN_MODES, None), f'{name} video_pids, only with include_media, and screen_mode',
                  f'video_pids {pids!r:.200}, screen_mode {result.get("screen_mode", "absent")!r}')
    for key, asked in (('audio_clients', 'include_audio'), ('input_counters', 'include_input'),
                       ('input_idles', 'include_input')):
        if not params.get(asked):
            checks.expect(result.get(key, 'absent') is None, f'{name} {key} is null without {asked}',
                          f'{key} {result.get(key, "absent")!r:.200}')
    front = result.get('front')
    if front is not None:
        checks.expect(front.get('category', 'absent') is None and 'focused_window_title' not in front,
                      f'{name} front has a null category and no focused_window_title', f'front keys {sorted(front)}')
    windows = [w for w in ((front or {}).get('window'), result.get('mouse_window')) if w]
    if not params.get('include_titles'):
        checks.expect(all('title' not in w and 'app_name' not in w for w in windows),
                      f'{name} reads no titles without include_titles', f'{len(windows)} windows')


def check_voice(checks, name, request, got):
    """A fixture's voice op (voice() and taken() check given combos); a microphone may be missing or denied here."""
    op, params = request['op'], request['params']
    error, result = got.get('error', {}), got.get('result')
    if op == 'ptt.register':
        checks.expect(result == {'registered': True} or error.get('code') == 'bad_hotkey',
                      f'{name} registers or is bad_hotkey', f'answer {got!r:.300}')
    elif op == 'ptt.unregister':
        checks.expect(isinstance((result or {}).get('unregistered'), bool), f'{name} succeeds', f'answer {got!r:.300}')
    elif op == 'speech.model':
        result = result or {}
        checks.expect(result.get('source') in (ALL_SOURCES, 'huggingface.co, hf-mirror.com', 'github.com')
                      and (result.get('state'), result.get('bytes') is None) in (('ready', True), ('missing', False)),
                      f'{name} is ready, or missing with its bytes', f'answer {got!r:.300}')
    elif op == 'speech.fetch':
        checks.expect(result == {'session': params['session']}, f'{name} has the model in MODELS', f'answer {got!r:.300}')
    elif op == 'mic.devices':
        devices = (result or {}).get('devices', [])
        print(f'note: {name} lists {len(devices)} inputs', flush=True)
        checks.expect(result is not None and all(d['id'] for d in devices) and sum(d['default'] for d in devices) <= 1,
                      f'{name} lists the inputs, at most one default', f'answer {got!a:.300}')
    elif op == 'mic.start':
        if error:
            print(f'note: {name} answers {error.get("code")} ({error.get("message")})', flush=True)
        checks.expect((result or {}).get('session') == params['session'] and result.get('sample_rate') == 16000
                      and isinstance(result.get('device'), str)
                      or error.get('code') in ('no_audio_device', 'permission_denied'),
                      f'{name} records an input, or this machine has no usable microphone', f'answer {got!r:.300}')
    elif op == 'mic.stop':
        checks.expect(error.get('code') == 'not_recording' or (result or {}).get('session') == params['session'],
                      f'{name} stops its session, or there is none', f'answer {got!r:.300}')


RECORDING = dict(session='v-1', locale='en-US', transcribe=False, level_events=True, device='c12-replay-absent')


def recording(helper, ask, checks, label, got, device):
    """The session that got, the answer of mic.start with RECORDING, started on device: a second mic.start is mic_busy,
    mic.level comes at most 20 a second, and mic.stop ends it once."""
    checks.expect(got.get('result') == {'session': 'v-1', 'locale': 'en-US', 'sample_rate': 16000, 'device': device},
                  f'{label} mic.start en-US of an absent input records the default one', f'answer {got!a:.300}')
    busy = ask('mic.start', session='v-2', locale='zh-CN', transcribe=False)
    checks.expect(busy.get('error', {}).get('code') == 'mic_busy', f'{label} a second mic.start is mic_busy',
                  f'answer {busy!r:.300}')
    helper.wait_event(lambda e: False, 1.5)
    stop = ask('mic.stop', session='v-1')
    levels = [e['data'] for e in helper.events if e['event'] == 'mic.level']
    print(f'note: {label} recorded {stop.get("result", {}).get("duration_ms")} ms with {len(levels)} mic.level, rms '
          f'{[round(d["rms"], 4) for d in levels[:5]]}...', flush=True)
    checks.expect(stop.get('result', {}).get('text') == '' and stop['result'].get('duration_ms', 0) >= 1000,
                  f'{label} mic.stop without transcribe answers no text and the time recorded', f'answer {stop!r:.300}')
    checks.expect(10 <= len(levels) <= 40 and all(d['session'] == 'v-1' and 0 <= d['rms'] <= 1 for d in levels),
                  f'{label} mic.level comes for level_events, at most 20 a second, 0..1', f'levels {levels!r:.300}')
    got = ask('mic.stop', session='v-1')
    checks.expect(got.get('error', {}).get('code') == 'not_recording', f'{label} a second mic.stop is not_recording',
                  f'answer {got!r:.300}')


def voice(exe, checks):
    """The voice ops' own answers in one session that validate.check accepts, with a recording from the default input
    where the machine has a usable one."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    helper.request(HELLO)
    for combo, want in (('command+space', 'bad_hotkey'), ('control+f99', 'bad_hotkey'), ('right_option', None),
                        ('right_control', None), ('control+option+space', None)):
        got = ask('ptt.register', combo=combo)
        checks.expect(code(got) == want if want else got.get('result') == {'registered': True},
                      f'voice ptt.register {combo}', f'answer {got!r:.300}')
    for had in (True, False):
        got = ask('ptt.unregister')
        checks.expect(got.get('result') == {'unregistered': had}, f'voice ptt.unregister with a hot key: {had}',
                      f'answer {got!r:.300}')
    taken(ask, checks)
    got = ask('mic.start', session='v-fr', locale='fr-FR')
    checks.expect(code(got) == 'locale_unsupported', 'voice mic.start fr-FR is locale_unsupported', f'answer {got!r:.300}')
    got = ask('mic.stop', session='v-none')
    checks.expect(code(got) == 'not_recording', 'voice mic.stop of no session', f'answer {got!r:.300}')
    inputs = ask('mic.devices').get('result', {}).get('devices', [])
    default = next((d['id'] for d in inputs if d['default']), None)
    checks.expect(all(d['id'] and isinstance(d['name'], str) for d in inputs) and (not inputs or default is not None),
                  'voice mic.devices lists the active inputs, one the default', f'inputs {inputs!a:.300}')
    got = ask('mic.start', **RECORDING)
    if code(got) == 'permission_denied' or code(got) == 'no_audio_device' and not inputs:
        checks.skip(f'no usable microphone: mic.start answers {code(got)} ({got["error"].get("message")}); a recording '
                    'from the default input is unchecked')
    else:
        recording(helper, ask, checks, 'voice', got, default)
    finish(helper, checks, 'voice session')


def voice_wav(exe, checks, scratch):
    """The recording of voice() from a WAV as the microphone (AC_HELPER_MIC_WAV), which needs no input."""
    tone(scratch / 'tone.wav', 3)
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_MIC_WAV=str(scratch / 'tone.wav')))
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    recording(helper, ask, checks, 'voice of a WAV', ask('mic.start', **RECORDING), None)
    finish(helper, checks, 'voice of a WAV session')


def voice_model(exe, checks):
    """With an empty models directory: speech.model says missing with the model's bytes and every host, and unsupported
    for a language SenseVoice lacks; mic.start answers model_missing, speech.fetch locale_unsupported for that language.
    Downloads nothing. With SenseVoice's files there and Silero's not, speech.model names github.com alone."""
    empty = REPO / '.local/cache' / f'helper-models-none-{os.getpid()}'
    shutil.rmtree(empty, ignore_errors=True)
    empty.mkdir(parents=True)
    try:
        helper = Helper(exe, env=dict(os.environ, AC_HELPER_MODELS_DIR=str(empty)))
        ids = iter(range(2, 1000))

        def ask(op, **params):
            return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

        helper.request(HELLO)
        got = ask('speech.model', locale='zh-CN')
        checks.expect(got.get('result') == {'state': 'missing', 'bytes': sum(MODEL_FILES.values()), 'source': ALL_SOURCES},
                      'voice speech.model without the model is missing with its bytes and every host',
                      f'answer {got!r:.300}')
        got = ask('speech.model', locale='fr-FR')
        checks.expect(got.get('result') == {'state': 'unsupported', 'bytes': None, 'source': ALL_SOURCES},
                      'voice speech.model fr-FR is unsupported', f'answer {got!r:.300}')
        got = ask('mic.start', session='m-1', locale='zh-CN')
        checks.expect(got.get('error', {}).get('code') == 'model_missing', 'voice mic.start without the model is model_missing',
                      f'answer {got!r:.300}')
        got = ask('speech.fetch', session='m-2', locale='fr-FR')
        checks.expect(got.get('error', {}).get('code') == 'locale_unsupported', 'voice speech.fetch fr-FR is locale_unsupported',
                      f'answer {got!r:.300}')
        checks.expect(not any(empty.iterdir()), 'voice model session downloads nothing', f'files {list(empty.iterdir())}')
        # SenseVoice's files there (speech.model checks only that they exist): only Silero is missing.
        (empty / MODEL_DIR).mkdir()
        for name in ('model.int8.onnx', 'tokens.txt'):
            with open(empty / MODEL_DIR / name, 'wb') as out:
                out.truncate(MODEL_FILES[name])
        got = ask('speech.model', locale='zh-CN')
        checks.expect(got.get('result') == {'state': 'missing', 'bytes': MODEL_FILES['silero_vad.onnx'],
                                            'source': 'github.com'},
                      'voice speech.model with only Silero missing names github.com', f'answer {got!r:.300}')
        finish(helper, checks, 'voice model session')
    finally:
        end_helpers()
        shutil.rmtree(empty, ignore_errors=True)


def taken(ask, checks):
    """ptt.register of TAKEN_COMBO while the replay holds it with RegisterHotKey, as another program would: hotkey_taken;
    once the replay gives it back, registered. The replay holds it for that one request."""
    from ctypes import wintypes
    user = ctypes.WinDLL('user32', use_last_error=True)
    user.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
    user.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
    # MOD_ALT | MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_F9
    if not user.RegisterHotKey(None, TAKEN_ID, 0x4007, 0x78):
        checks.skip(f'the replay cannot hold {TAKEN_COMBO} (error {ctypes.get_last_error()}); hotkey_taken is '
                    'unchecked')
        return
    try:
        got = ask('ptt.register', combo=TAKEN_COMBO)
    finally:
        user.UnregisterHotKey(None, TAKEN_ID)
    checks.expect(got.get('error', {}).get('code') == 'hotkey_taken',
                  f'voice ptt.register {TAKEN_COMBO} held by another program is hotkey_taken', f'answer {got!r:.300}')
    got = ask('ptt.register', combo=TAKEN_COMBO)
    checks.expect(got.get('result') == {'registered': True}, f'voice ptt.register {TAKEN_COMBO} once it is free',
                  f'answer {got!r:.300}')
    kept = not user.RegisterHotKey(None, TAKEN_ID, 0x4007, 0x78) and ctypes.get_last_error() == 1409  # already registered
    got = ask('ptt.unregister')
    checks.expect(got.get('result') == {'unregistered': True}, f'voice ptt.unregister of {TAKEN_COMBO}',
                  f'answer {got!r:.300}')
    freed = bool(user.RegisterHotKey(None, TAKEN_ID, 0x4007, 0x78))
    user.UnregisterHotKey(None, TAKEN_ID)
    checks.expect(kept and freed, f'voice ptt.register keeps {TAKEN_COMBO} from other programs until ptt.unregister',
                  f'kept {kept}, free after it {freed}')
    if not user.RegisterHotKey(None, TAKEN_ID, 0x4000, 0x7A):  # MOD_NOREPEAT, VK_F11
        checks.skip(f'the replay cannot hold f11 (error {ctypes.get_last_error()}); own_shortcut of it is unchecked')
        return
    try:
        got = ask('control.act', snapshot_id='o-missing', action='key', key='f11')
    finally:
        user.UnregisterHotKey(None, TAKEN_ID)
    free = ask('control.act', snapshot_id='o-missing', action='key', key='f11')
    checks.expect(got.get('error', {}).get('code') == 'own_shortcut'
                  and free.get('error', {}).get('code') == 'stale_snapshot',
                  'control.act key f11 while another program holds it as a hot key is own_shortcut',
                  f'answers {got!r:.300}, {free!r:.200}')


def input_probe(exe, checks):
    """input.watch with AC_HELPER_INPUT_PROBE, whose helper feeds its Raw Input path a move, a left click, a wheel
    turn and a key tagged INPUT_MARKER, as control.act sends them, then the same untagged, as another program's SendInput
    comes (no input is sent to this host): only the untagged ones are input.activity and count in input_counters."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_PROBE='1'))
    ids = iter(range(2, 400))

    def counters():
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'attention.sample',
                              'params': {'signals_only': True, 'include_media': False, 'include_input': True}}) or {}
        return (got.get('result') or {}).get('input_counters') or {}

    helper.request(HELLO)
    before = counters()
    got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': True}}) or {}
    checks.expect(got.get('result') == {'watching': True}, 'input probe input.watch', f'answer {got!r:.300}')
    helper.wait_event(lambda e: len([x for x in helper.events if x['event'] == 'input.activity']) >= 8, 3)
    after = counters()
    events = [e['data'] for e in helper.events if e['event'] == 'input.activity']
    moves = [e for e in events if e['kind'] == 'move']
    checks.expect(moves == [dict(kind='move', motion=m) for m in ('nudge', 'continuous', 'drag', 'continuous')],
                  'input probe: relative burst escalates inside the throttle, drag and absolute are distinct', moves)
    kinds = sorted(e['kind'] for e in events if e['kind'] != 'move')
    counted = {k: after.get(k, 0) - before.get(k, 0) for k in ('left_clicks', 'scrolls', 'moves', 'keys')} if before else {}
    checks.expect(kinds == ['key', 'mouse_down', 'mouse_up', 'scroll']
                  and counted == {'left_clicks': 1, 'scrolls': 1, 'moves': 5, 'keys': 1},
                  'input probe: input tagged INPUT_MARKER is no input.activity and no count, untagged input is both',
                  f'input.activity kinds {kinds}, counted {counted}, counters before {before}, after {after}')
    # own: pid 4 (System) has no window; the targets the helper reads are in own_pids only with a desktop.
    targets = input_targets()
    for own_pids, expected in [([4], False)] + ([(targets, True)] if targets else []):
        helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': False}})
        seen = len(helper.events)
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch',
                              'params': {'enabled': True, 'own_pids': own_pids}}) or {}
        helper.wait_event(lambda e: len([x for x in helper.events[seen:] if x['event'] == 'input.activity']) >= 8, 3)
        owns = [e['data'].get('own') for e in helper.events[seen:] if e['event'] == 'input.activity']
        checks.expect(got.get('result') == {'watching': True} and owns == [expected] * 8,
                      f'input probe: with own_pids {own_pids} each input.activity has own {expected}',
                      f'answer {got!r:.200}, own {owns}')
    # escape: the probe adds an Escape press, its auto-repeat and its release, tagged and untagged; only the untagged
    # press is a key with key escape and its time, and an enable without escape keeps it on.
    for params in ({'enabled': True, 'escape': True}, {'enabled': True}):
        if 'escape' in params:
            helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': False}})
        seen = len(helper.events)
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': params}) or {}
        helper.wait_event(lambda e: len([x for x in helper.events[seen:] if x['event'] == 'input.activity']) >= 9, 3)
        escapes = [e['data'] for e in helper.events[seen:] if e['event'] == 'input.activity' and 'key' in e['data']]
        checks.expect(got.get('result') == {'watching': True} and len(escapes) == 1 and escapes[0]['kind'] == 'key'
                      and escapes[0]['key'] == 'escape' and isinstance(escapes[0].get('at'), (int, float)),
                      f'input probe: with {params} one real Escape press is reported with its time', escapes)
    helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': False}})
    seen = len(helper.events)
    helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': True}})
    helper.wait_event(lambda e: len([x for x in helper.events[seen:] if x['event'] == 'input.activity']) >= 8, 3)
    escapes = [e for e in helper.events[seen:] if e['event'] == 'input.activity' and 'key' in e['data']]
    checks.expect(escapes == [], 'input probe: after a stop an enable without escape reports no Escape', escapes)
    # An enable from idle must keep the Escape request of another simultaneous enable.
    def probe_escapes(start):
        return [x['data'] for x in helper.events[start:] if x['event'] == 'input.activity' and 'key' in x['data']]

    lost = []
    for round in range(30):
        helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': False}})
        together = [next(ids) for _ in range(8)]
        lines = [json.dumps({'v': PROTOCOL, 'id': request, 'op': 'input.watch', 'params': params}, separators=(',', ':'))
                 + '\n' for request, params in zip(together, [{'enabled': True, 'escape': True}] + [{'enabled': True}] * 7)]
        seen = len(helper.events)
        helper.transcript.extend(lines)
        helper.send(''.join(lines).encode('utf-8'))  # one write: the helper reads them back to back
        answered = helper.answers(together, 5)
        # Each probe ends in at most one Escape. If all eight arrived, the burst has drained.
        # Some may precede the Escape request, so keep the original grace period otherwise.
        helper.wait_event(lambda e: e is helper.events[-1] and len(probe_escapes(seen)) >= len(together), 0.5)
        seen = len(helper.events)
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': True}}) or {}
        helper.wait_event(lambda e: e is helper.events[-1] and probe_escapes(seen), 2)
        escapes = probe_escapes(seen)
        if (len(escapes) != 1 or got.get('result') != {'watching': True}
                or any(a.get('result') != {'watching': True} for a in answered.values()) or len(answered) != 8):
            lost.append((round, escapes, answered))
    checks.expect(not lost, 'input probe: enables at once from idle, one asking for Escape, keep Escape reported',
                  f'{len(lost)} of 30 rounds lost it: {lost!r:.600}')
    got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'input.watch', 'params': {'enabled': False}}) or {}
    checks.expect(got.get('result') == {'watching': False}, 'input probe input.watch off', f'answer {got!r:.300}')
    finish(helper, checks, 'input probe session')


TTS = r'''
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($s.GetInstalledVoices() | Where-Object { $_.Enabled })
[Console]::Error.WriteLine('voices: ' + (($voices | ForEach-Object { $_.VoiceInfo.Culture.Name + ' ' + $_.VoiceInfo.Name }) -join '; '))
$voice = $voices | Where-Object { $_.VoiceInfo.Culture.Name -eq $env:C12_TTS_CULTURE } | Select-Object -First 1
if (-not $voice) { exit 3 }
$s.SelectVoice($voice.VoiceInfo.Name)
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($env:C12_TTS_WAV, $format)
$s.Speak($env:C12_TTS_TEXT)
$s.Dispose()
'''


def speak(checks, scratch):
    """{culture: WAV} of each SPEECH sentence spoken by a SAPI voice of its culture, 16 kHz mono; a culture without
    a voice fails and is left out."""
    wavs = {}
    for culture, sentence, _ in SPEECH:
        wav = scratch / f'{culture}.wav'
        spoken = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', TTS], timeout=120,
                                capture_output=True, text=True, encoding='utf-8', errors='replace',
                                env=dict(os.environ, C12_TTS_CULTURE=culture, C12_TTS_WAV=str(wav), C12_TTS_TEXT=sentence))
        if checks.expect(spoken.returncode == 0 and wav.is_file(), f'a SAPI voice speaks {culture}',
                         f'exit {spoken.returncode}, {spoken.stderr.strip()[:300]}'):
            wavs[culture] = wav
    return wavs


def recognizer(exe, checks, wavs):
    """Each spoken sentence through ac-helper.exe --transcribe, which decodes it as mic.stop does; the text must hold
    the sentence's words."""
    for culture, _, words in SPEECH:
        if culture not in wavs:
            continue
        started = time.monotonic()
        run = subprocess.run([str(exe), '--transcribe', str(wavs[culture])], capture_output=True, timeout=1500)
        try:
            text = json.loads(run.stdout.decode('utf-8'))['text']
        except (ValueError, KeyError):
            text = None
        print(f'note: recognizer {culture} took {time.monotonic() - started:.1f} s: {text!a} '
              f'{run.stderr.decode("utf-8", "replace").strip()[-300:]!a}', flush=True)
        checks.expect(run.returncode == 0 and text is not None and all(w.lower() in text.lower() for w in words),
                      f'recognizer: the {culture} sentence comes back with {words}', f'text {text!a}')


def spoken_session(exe, checks, wav, words, env, label):
    """One helper whose microphone is wav (AC_HELPER_MIC_WAV): mic.start zh-CN with level_events; then mic.level and
    speech.partial while it plays, and mic.stop's text with words."""
    helper = Helper(exe, env=dict(env, AC_HELPER_MIC_WAV=str(wav)))
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    started = time.monotonic()
    got = ask('mic.start', session=f'{label}-0', locale='zh-CN', level_events=True)
    answered = time.monotonic()
    print(f'note: {label} mic.start took {answered - started:.1f} s: {got!r:.200}', flush=True)
    session = got.get('result', {}).get('session')
    if checks.expect(got.get('result', {}).get('sample_rate') == 16000 and got['result'].get('locale') == 'zh-CN',
                     f'{label} mic.start records the WAV', f'answer {got!r:.300}'):
        helper.wait_event(lambda e: False, 4)
        # mic.level comes every 50 ms of the clock, each wait up to a timer tick longer, from mic.start to mic.stop: the
        # WAV, then silence. At most 20 a second and one in flight at each end; at least 10 a second.
        recorded = time.monotonic() - answered
        fewest, most = int(10 * recorded), int(20 * recorded) + 2
        stop = ask('mic.stop', session=session)
        text = stop.get('result', {}).get('text')
        mine = [e for e in helper.events if e['data'].get('session') == session]
        levels = [e['data']['rms'] for e in mine if e['event'] == 'mic.level']
        partials = [e['data']['text'] for e in mine if e['event'] == 'speech.partial']
        print(f'note: {label} heard {text!a} after {len(levels)} mic.level (loudest {max(levels, default=None)}) and '
              f'partials {partials!a:.300}', flush=True)
        checks.expect(text is not None and all(w in text for w in words), f'{label} mic.stop answers the words',
                      f'answer {stop!a:.300}')
        checks.expect(fewest <= len(levels) <= most and all(0 <= rms <= 1 for rms in levels) and max(levels) > 0.01,
                      f'{label} mic.level while recording, at most 20 a second, 0..1',
                      f'{len(levels)} levels in {recorded:.2f} s, wanted {fewest}..{most}: {levels!r:.300}')
        checks.expect(bool(partials) and all(a != b for a, b in zip(partials, partials[1:]))
                      and any(w in partials[-1] for w in words), f'{label} speech.partial when the text changes', f'partials {partials!a:.300}')
    finish(helper, checks, f'{label} session')


def voice_spoken(exe, checks, wavs):
    """The Chinese sentence as the microphone: what push-to-talk sees from mic.start to mic.stop."""
    culture, _, words = SPEECH[0]
    if culture in wavs:
        spoken_session(exe, checks, wavs[culture], words, os.environ, 'spoken')


def voice_silence(exe, checks, wavs, scratch):
    """mic.start's end_silence_ms and no_speech_ms: the Chinese sentence as the microphone, silence after it, gives one
    mic.silence heard true once end_silence_ms of that silence has gone by, and mic.stop the words; a silent WAV gives
    one heard false after no_speech_ms, and mic.stop no text; so does one after which the microphone sends nothing more
    (AC_HELPER_MIC_STALL). The sessions record on after it until mic.stop."""
    culture, _, words = SPEECH[0]
    if culture not in wavs:
        return
    quiet = scratch / 'silence.wav'
    with wave.open(str(quiet), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes(b'\0\0' * 16000)
    with wave.open(str(wavs[culture]), 'rb') as spoken:
        said = spoken.getnframes() / spoken.getframerate()
    for wav, params, heard, earliest, stall in (
            (wavs[culture], {'end_silence_ms': 800, 'no_speech_ms': 8000}, True, said + 0.5, {}),
            (quiet, {'end_silence_ms': 800, 'no_speech_ms': 2000}, False, 1.9, {}),
            (quiet, {'end_silence_ms': 800, 'no_speech_ms': 2000}, False, 1.9, {'AC_HELPER_MIC_STALL': '1'})):
        helper = Helper(exe, env=dict(os.environ, AC_HELPER_MIC_WAV=str(wav), **stall))
        helper.request(HELLO)
        session = f'silence-{heard}{"-stall" if stall else ""}'.lower()
        started = time.monotonic()
        got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'mic.start',
                              'params': dict(params, session=session, locale='zh-CN')}) or {}
        answered = time.monotonic()
        if checks.expect((got.get('result') or {}).get('session') == session, f'voice silence mic.start {session}',
                         f'answer {got!a:.300}'):
            # The WAV plays in 50 ms waits, each up to a timer tick longer.
            found = helper.wait_event(lambda e: e['event'] == 'mic.silence', earliest * 1.3 + 6)
            at = time.monotonic() - started
            helper.wait_event(lambda e: False, 1)
            silences = [e['data'] for e in helper.events if e['event'] == 'mic.silence']
            print(f'note: {session} mic.start took {answered - started:.1f} s, mic.silence at {at:.1f} s '
                  f'(the WAV speaks {said if heard else 0:.1f} s)', flush=True)
            checks.expect(found is not None and silences == [{'session': session, 'heard': heard}] and at >= earliest,
                          f'voice {session}: one mic.silence, heard {heard}, after {earliest:.1f} s', f'events {silences} at {at:.1f} s')
            stop = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'mic.stop', 'params': {'session': session}}) or {}
            text = (stop.get('result') or {}).get('text')
            checks.expect(text is not None and (all(w in text for w in words) if heard else text == ''),
                          f'voice {session}: mic.stop after mic.silence answers {"the words" if heard else "no text"}',
                          f'answer {stop!a:.300}')
        finish(helper, checks, f'voice {session} session')


def voice_cancel(exe, checks, wavs):
    """A mic.start cancelled while a fresh helper loads the recognizer (the Chinese WAV as the microphone): the cancel
    answers true and, once the helper's CPU time goes flat (the load is over), the session it opened is gone: a new
    mic.start records at once instead of mic_busy."""
    culture = SPEECH[0][0]
    if culture not in wavs:
        return
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_MIC_WAV=str(wavs[culture])))
    ids = iter(range(4, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def cpu_ns():
        got = ask('process.usage', pids=[helper.proc.pid])
        return next((u['cpu_time_ns'] for u in got.get('result', {}).get('usage', [])), 0)

    helper.request(HELLO)
    helper.send_request({'v': PROTOCOL, 'id': 2, 'op': 'mic.start', 'params': {'session': 'c-1', 'locale': 'zh-CN'}})
    time.sleep(0.1)
    helper.send_request({'v': PROTOCOL, 'id': 3, 'op': 'cancel', 'params': {'target': 2}})
    got = helper.answers({2, 3}, 10)
    checks.expect((got.get(3) or {}).get('result') == {'cancelled': True}
                  and (got.get(2) or {}).get('error', {}).get('code') == 'cancelled',
                  'voice mic.start cancelled while the recognizer loads answers cancelled', f'answers {got!a:.300}')
    started, before = time.monotonic(), cpu_ns()
    while time.monotonic() - started < 60:
        time.sleep(0.3)
        now = cpu_ns()
        if now - before < 30_000_000:
            break
        before = now
    print(f'note: the cancelled mic.start\'s helper went flat after {time.monotonic() - started:.1f} s', flush=True)
    again = ask('mic.start', session='c-2', locale='zh-CN', transcribe=False)
    checks.expect((again.get('result') or {}).get('session') == 'c-2',
                  'voice: a cancelled mic.start leaves no session recording, and the next one records',
                  f'answer {again!a:.300}')
    stop = ask('mic.stop', session='c-2')
    checks.expect((stop.get('result') or {}).get('session') == 'c-2', 'voice cancel: mic.stop of the next session',
                  f'answer {stop!a:.300}')
    finish(helper, checks, 'voice cancel session')


@contextlib.contextmanager
def models_with(name, missing=False):
    """An own models directory with the replay's model files, but name damaged at its start, or missing."""
    own = REPO / '.local/cache' / f'helper-models-own-{os.getpid()}'
    shutil.rmtree(own, ignore_errors=True)
    (own / MODEL_DIR).mkdir(parents=True)
    try:
        for file in MODEL_FILES:
            if file != name:
                os.link(MODELS / MODEL_DIR / file, own / MODEL_DIR / file)
        if not missing:
            with open(own / MODEL_DIR / name, 'wb') as out:
                out.write(b'damaged\n')
                out.truncate(MODEL_FILES[name])
        yield own
    finally:
        end_helpers()
        shutil.rmtree(own, ignore_errors=True)


def voice_damaged(exe, checks, scratch):
    """A damaged SenseVoice model, which sherpa-onnx does not load: mic.start answers model_missing, that file alone is
    gone and speech.model asks for it."""
    quiet = scratch / 'damaged.wav'
    with wave.open(str(quiet), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        out.writeframes(b'\0\0' * 16000)
    name = 'model.int8.onnx'
    with models_with(name) as own:
        helper = Helper(exe, env=dict(os.environ, AC_HELPER_MODELS_DIR=str(own), AC_HELPER_MIC_WAV=str(quiet)))
        helper.request(HELLO)
        got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'mic.start',
                              'params': {'session': 'd-1', 'locale': 'zh-CN'}}) or {}
        model = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'speech.model', 'params': {'locale': 'zh-CN'}}) or {}
        left = {p.name for p in (own / MODEL_DIR).iterdir()}
        ended = helper.exit_code()
    checks.expect(got.get('error', {}).get('code') == 'model_missing'
                  and (model.get('result') or {}).get('state') == 'missing'
                  and model['result'].get('bytes') == MODEL_FILES[name] and left == set(MODEL_FILES) - {name}
                  and ended == 0,
                  f'voice mic.start with a damaged {name} is model_missing and speech.model asks for that file again',
                  f'answers {got!r:.300}, {model!r:.200}, files {sorted(left)}, exit {ended}')


def voice_mirror(exe, checks):
    """speech.fetch of tokens.txt when Hugging Face takes no connection: it comes from the mirror, here a server of the
    replay's, under the same path."""
    asked = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            self.send_response(200)
            self.send_header('Content-Length', str(MODEL_FILES['tokens.txt']))
            self.end_headers()
            self.wfile.write((MODELS / MODEL_DIR / 'tokens.txt').read_bytes())

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Mirror)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    closed = socket.socket()
    closed.bind(('127.0.0.1', 0))  # never listens
    try:
        with models_with('tokens.txt', missing=True) as own:
            hosts = ' '.join(f'http://127.0.0.1:{port}' for port in (closed.getsockname()[1], server.server_port))
            helper = Helper(exe, env=dict(os.environ, AC_HELPER_MODELS_DIR=str(own), AC_HELPER_MODEL_HOSTS=hosts))
            helper.request(HELLO)
            got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'speech.fetch',
                                  'params': {'session': 'h-1', 'locale': 'zh-CN'}}) or {}
            left = {p.name: p.stat().st_size for p in (own / MODEL_DIR).iterdir()}
            helper.exit_code()
    finally:
        server.shutdown()
        server.server_close()
        closed.close()
    checks.expect(got.get('result') == {'session': 'h-1'} and left == MODEL_FILES and len(asked) == 1
                  and re.fullmatch(r'/csukuangfj/[^/]+/resolve/[0-9a-f]{40}/tokens\.txt', asked[0]),
                  'voice speech.fetch takes a file from the mirror when Hugging Face does not answer',
                  f'answer {got!r:.300}, asked {asked}, files {left}')


def voice_idle(exe, checks, wavs):
    """With AC_HELPER_RECOGNIZER_IDLE_MS below the recording's length: the words still come, and once the recording is
    over and that time has gone by, the helper's memory is back near what it was."""
    culture, _, words = SPEECH[0]
    if culture not in wavs:
        return
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_MIC_WAV=str(wavs[culture]), AC_HELPER_RECOGNIZER_IDLE_MS='1000'))
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def megabytes():
        usage = (ask('system.usage', pids=[helper.proc.pid]).get('result') or {}).get('usage') or []
        return next((u['memory_bytes'] >> 20 for u in usage if u['pid'] == helper.proc.pid), 0)

    helper.request(HELLO)
    fresh = megabytes()
    ask('mic.start', session='i-1', locale='zh-CN')
    helper.wait_event(lambda e: False, 4)
    loaded = megabytes()
    text = (ask('mic.stop', session='i-1').get('result') or {}).get('text') or ''
    deadline, after = time.monotonic() + 5, loaded
    while after > fresh + 100 and time.monotonic() < deadline:
        time.sleep(0.2)
        after = megabytes()
    print(f'note: the helper uses {fresh} MB, {loaded} MB while it recognizes and {after} MB after', flush=True)
    checks.expect(all(w in text for w in words) and loaded > fresh + 100 and after <= fresh + 100,
                  'voice: the recognizer stays while a recording uses it and its memory is given back once it is idle',
                  f'text {text!a}, {fresh} MB, {loaded} MB, {after} MB')
    checks.expect(helper.exit_code() == 0, 'voice idle session exit', '')


def voice_download(exe, checks, wavs):
    """From an empty models directory speech.fetch downloads the model: speech.download for its session only before
    its answer, then speech.model says ready, the files are there under their names and nothing else, and the Chinese
    sentence as the microphone comes back with its words."""
    culture, _, words = SPEECH[0]
    if culture not in wavs:
        return
    empty = REPO / '.local/cache' / f'helper-models-empty-{os.getpid()}'
    shutil.rmtree(empty, ignore_errors=True)
    empty.mkdir(parents=True)
    env = dict(os.environ, AC_HELPER_MODELS_DIR=str(empty))
    try:
        helper = Helper(exe, env=env)
        ids = iter(range(2, 1000))

        def ask(op, **params):
            return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

        helper.request(HELLO)
        started = time.monotonic()
        got = ask('speech.fetch', session='download-fetch', locale='zh-CN')
        print(f'note: download speech.fetch took {time.monotonic() - started:.1f} s: {got!r:.200}', flush=True)
        checks.expect(got.get('result') == {'session': 'download-fetch'}, 'download speech.fetch downloads the model',
                      f'answer {got!r:.300}')
        downloads = [e['data'] for e in helper.events if e['event'] == 'speech.download']
        completed = [d['completed'] for d in downloads]
        print(f'note: download sent {len(downloads)} speech.download, last {downloads[-1:]}', flush=True)
        checks.expect(bool(downloads) and completed == sorted(completed) and
                      all(d['session'] == 'download-fetch' and d['total'] == sum(MODEL_FILES.values())
                          and 0 <= d['fraction'] <= 1 for d in downloads),
                      'download speech.download counts the model\'s bytes', f'events {downloads[-3:]!r}')
        got = ask('speech.model', locale='zh-CN')
        checks.expect(got.get('result') == {'state': 'ready', 'bytes': None, 'source': ALL_SOURCES},
                      'download speech.model says ready', f'answer {got!r:.300}')
        finish(helper, checks, 'download session')
        present = {p.relative_to(empty).name: p.stat().st_size for p in empty.rglob('*') if p.is_file()}
        checks.expect(present == MODEL_FILES, 'download leaves the model files and nothing else', f'files {present}')
        spoken_session(exe, checks, wavs[culture], words, env, 'download')
    finally:
        end_helpers()
        shutil.rmtree(empty, ignore_errors=True)


def decode(data):
    """(width, height, (r, g, b) of the centre pixel) of a PNG or JPEG, decoded by GDI+ from a memory stream; None
    when it does not decode."""
    from ctypes import wintypes
    gdiplus, shlwapi = ctypes.WinDLL('gdiplus'), ctypes.WinDLL('shlwapi')

    class StartupInput(ctypes.Structure):
        _fields_ = [('version', ctypes.c_uint32), ('callback', ctypes.c_void_p), ('no_thread', wintypes.BOOL),
                    ('no_codecs', wintypes.BOOL)]

    shlwapi.SHCreateMemStream.argtypes = [ctypes.c_char_p, wintypes.UINT]
    shlwapi.SHCreateMemStream.restype = ctypes.c_void_p
    gdiplus.GdipCreateBitmapFromStream.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    gdiplus.GdipGetImageWidth.argtypes = gdiplus.GdipGetImageHeight.argtypes = [ctypes.c_void_p,
                                                                                ctypes.POINTER(wintypes.UINT)]
    gdiplus.GdipBitmapGetPixel.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(wintypes.DWORD)]
    gdiplus.GdipDisposeImage.argtypes = [ctypes.c_void_p]
    gdiplus.GdiplusShutdown.argtypes = [ctypes.c_size_t]
    token = ctypes.c_size_t()
    if gdiplus.GdiplusStartup(ctypes.byref(token), ctypes.byref(StartupInput(1)), None):
        return None
    stream = shlwapi.SHCreateMemStream(data, len(data))
    bitmap, width, height, argb = ctypes.c_void_p(), wintypes.UINT(), wintypes.UINT(), wintypes.DWORD()
    try:
        if not stream or gdiplus.GdipCreateBitmapFromStream(stream, ctypes.byref(bitmap)) or \
                gdiplus.GdipGetImageWidth(bitmap, ctypes.byref(width)) or \
                gdiplus.GdipGetImageHeight(bitmap, ctypes.byref(height)) or \
                gdiplus.GdipBitmapGetPixel(bitmap, width.value // 2, height.value // 2, ctypes.byref(argb)):
            return None
        return width.value, height.value, ((argb.value >> 16) & 255, (argb.value >> 8) & 255, argb.value & 255)
    finally:
        if bitmap:
            gdiplus.GdipDisposeImage(bitmap)
        if stream:  # IUnknown::Release, the third entry of the stream's vtable
            vtable = ctypes.cast(stream, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
            ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtable[2])(stream)
        gdiplus.GdiplusShutdown(token)


def near(rgb, colour=COLOUR, tolerance=16):
    return rgb is not None and colour is not None and all(abs(a - b) <= tolerance for a, b in zip(rgb, colour))


def check_image(checks, name, got, kind, bounds, longest=None):
    """A capture.window answer of the test window: a whole PNG or JPEG of the size it claims, COLOUR at its centre,
    its long side longest or else within 64 px of the window's bounds."""
    if not checks.expect(got.get('ok') is True, f'{name} succeeds', f'answer {got!r:.300}'):
        return
    image = got['result']['image']
    data = base64.b64decode(image['data'])
    decoded = decode(data)
    size = (image['width'], image['height'])
    print(f'note: {name} is {kind} {size[0]}x{size[1]}, {len(data)} bytes, centre {decoded and decoded[2]}, '
          f'window bounds {bounds["width"]}x{bounds["height"]}', flush=True)
    checks.expect(image['format'] == kind and image_size(data, kind) == size and decoded is not None
                  and decoded[:2] == size, f'{name} decodes to its size', f'decoded {decoded}, claimed {size}')
    checks.expect(decoded is not None and near(decoded[2]), f'{name} has the test window\'s colour at its centre',
                  f'centre {decoded and decoded[2]}, colour {COLOUR}')
    if longest:
        checks.expect(max(size) == longest, f'{name} keeps max_long_side', f'size {size}, max_long_side {longest}')
    else:
        checks.expect(abs(size[0] - bounds['width']) <= 64 and abs(size[1] - bounds['height']) <= 64,
                      f'{name} is the window\'s size', f'size {size}, bounds {bounds}')


def desktop(exe, checks, window, target):
    """Real readings, in one session, when the replay runs on the user's desktop (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    before = foreground_pid()
    got = ask('workspace.watch', enabled=True)
    result = got.get('result', {})
    checks.expect(result.get('watching') is True and set(result) == {'watching', 'front_pid'}
                  and type(result['front_pid']) is int, 'desktop workspace.watch answers the front app\'s pid',
                  f'answer {got!r:.300}')
    took = window.focus_second()
    checks.expect(took and before != os.getpid(), 'desktop: the second test window takes the foreground from another app',
                  f'took {took}, pid in front before {before}, replay pid {os.getpid()}')
    event = helper.wait_event(lambda e: e['event'] == 'workspace.changed'
                              and e['data'] == {'reason': 'front_app', 'front_pid': os.getpid()}, 5)
    checks.expect(event is not None, 'desktop workspace.changed front_app names the replay',
                  f'events {helper.events!r:.300}')

    got = ask('attention.sample', include_titles=True, include_input=True, include_audio=True)
    result = got.get('result', {})
    front = result.get('front') or {}
    checks.expect(front.get('pid') == os.getpid() and (front.get('window') or {}).get('window_id') == window.second
                  and front['window'].get('title') == SECOND_TITLE, 'desktop attention.sample front is the second test window',
                  f'front {front!r:.300}')
    mouse = result.get('mouse_window', 'absent')
    checks.expect(type(result.get('idle_s')) in (int, float) and result['idle_s'] >= 0 and result.get('locked') is False
                  and (mouse is None or isinstance(mouse, dict) and 'window_id' in mouse),
                  'desktop attention.sample idle_s, locked and mouse_window',
                  f'idle_s {result.get("idle_s")!r}, locked {result.get("locked")!r}, mouse_window {mouse!r:.200}')
    checks.expect(isinstance(result.get('audio_clients'), list) and isinstance(result.get('input_counters'), dict)
                  and isinstance(result.get('input_idles'), dict), 'desktop attention.sample audio and input readings',
                  f'audio_clients {result.get("audio_clients")!r:.100}, input_counters {result.get("input_counters")!r}, '
                  f'input_idles {result.get("input_idles")!r}')
    print(f'note: desktop attention.sample with the second test window in front: video_pids {result.get("video_pids")!r}, '
          f'screen_mode {result.get("screen_mode")!r}', flush=True)
    checks.expect(isinstance(result.get('video_pids'), list) and result.get('screen_mode') == 'windowed',
                  'desktop attention.sample reads the media sessions, and windowed under a window that covers no display',
                  f'video_pids {result.get("video_pids")!r}, screen_mode {result.get("screen_mode")!r}')
    user32().SendMessageW(window.second, 0x0112, 0xF030, 0)  # WM_SYSCOMMAND SC_MAXIMIZE
    time.sleep(0.3)
    try:
        mode = ask('attention.sample', signals_only=True, include_media=False).get('result', {}).get('screen_mode')
        docks = [s.get('dock') for s in ask('screens.list').get('result', {}).get('screens', [])]
    finally:
        user32().SendMessageW(window.second, 0x0112, 0xF120, 0)  # SC_RESTORE
    print(f'note: desktop attention.sample with the second test window maximized: screen_mode {mode!r}, '
          f'taskbars {docks}', flush=True)
    checks.expect(mode == 'windowed', 'desktop attention.sample is windowed under a maximized window with a title bar, also '
                  'where no taskbar keeps it from covering its display', f'screen_mode {mode!r}')
    got = ask('permissions.status')
    print(f'note: desktop permissions.status notifications reads {(got.get("result") or {}).get("notifications")!r}',
          flush=True)
    for op in ('presence.watch', 'input.watch'):
        got = ask(op, enabled=True)
        checks.expect(got.get('result') == {'watching': True}, f'desktop {op} turns on', f'answer {got!r:.300}')
    print('note: presence.edge and input.activity stay unverified: they need a session lock or real input', flush=True)

    bounds = target['bounds']
    check_image(checks, 'desktop capture.window png', ask('capture.window', window_id=window.hwnd), 'png', bounds)
    check_image(checks, 'desktop capture.window jpeg', ask('capture.window', window_id=window.hwnd, format='jpeg',
                                                           max_long_side=200), 'jpeg', bounds, longest=200)
    got = ask('capture.window', window_id=window.hwnd, max_bytes=64)
    checks.expect(got.get('error', {}).get('code') == 'too_large', 'desktop capture.window over max_bytes is too_large',
                  f'answer {got!r:.300}')
    time.sleep(0.1)  # stderr is read on its own thread
    access = [line.strip() for line in helper.stderr if line.startswith(b'ac-helper: borderless capture access: ')]
    print(f'note: desktop capture.window: {access!r}', flush=True)
    # AppCapabilityAccessStatus: DeniedBySystem 0, DeniedByUser 2.
    checks.expect(len(access) == 1 and access[0].rsplit(b': ', 1)[-1] not in (b'0', b'2'),
                  'desktop capture.window asks for borderless capture once, before the first capture, and is not denied',
                  f'stderr {access!r}')

    window.label(OCR_LINES)
    try:
        time.sleep(0.5)  # painted and composed
        by_window = ask('ocr.recognize', window_id=window.hwnd)
        shot = ask('capture.window', window_id=window.hwnd)
    finally:
        window.label(None)
    image = shot.get('result', {}).get('image')
    by_image = ask('ocr.recognize', image=image) if image else {'error': 'no capture.window image'}
    for label, got in (('window_id', by_window), ('image', by_image)):
        text = got.get('result', {}).get('text', '')
        print(f'note: desktop ocr.recognize by {label} reads {text!a:.300} with {got.get("result", {}).get("languages")}',
              flush=True)
        at = [text.find(line) for line in OCR_LINES]
        checks.expect(got.get('ok') is True and -1 not in at and at == sorted(at),
                      f'desktop ocr.recognize by {label} reads the English and the Chinese line in order',
                      f'answer {got!a:.600}')

    desktop_stream(exe, checks, window, target)
    stream_no_encoder(exe, checks, window)
    # After the screen readings, which it would cover.
    noise = NoiseWindow()
    try:
        time.sleep(0.5)  # painted and composed
        got = ask('capture.window', window_id=noise.hwnd)
        size = len(helper.transcript[-1].encode('utf-8'))
        over = ask('capture.window', window_id=noise.hwnd, max_bytes=2 * SPEC['max_line_bytes'])
        over_size = len(helper.transcript[-1].encode('utf-8'))
    finally:
        noise.close()
    print(f'note: capture.window of the noise window answers {size} bytes: {got.get("error")!r:.200}', flush=True)
    checks.expect(got.get('error', {}).get('code') == 'too_large' and size < 4096,
                  'desktop capture.window without max_bytes of an image too big for one line is a short too_large',
                  f'{size} bytes, answer {got!r:.300}')
    checks.expect(over.get('error', {}).get('code') == 'internal' and over_size < 4096,
                  'desktop capture.window with a max_bytes over max_line_bytes: the answer over max_line_bytes is a short internal error',
                  f'{over_size} bytes, error {over.get("error")!r:.200}')
    got = ask('screens.list')
    checks.expect(got.get('ok') is True, 'desktop: the session goes on after an answer over max_line_bytes', f'answer {got!r:.200}')

    # While the replay still has the foreground, which the first window then takes from the second.
    desktop_ax(exe, checks, window, target)
    desktop_control(exe, checks, window, target)
    desktop_combo(exe, checks, window)
    desktop_crowd(exe, checks, window)
    desktop_input(exe, checks, window, target)
    desktop_act_guards(exe, checks, window, target)
    desktop_named(exe, checks, window)
    desktop_words(exe, checks)
    desktop_inner(exe, checks)
    desktop_observe_refusals(exe, checks, window)
    desktop_slow_apps(exe, checks, window)
    desktop_watch_moves(exe, checks, window)
    desktop_document(exe, checks, window)
    desktop_observe_image(exe, checks, window)
    desktop_document_selection(exe, checks, window)
    desktop_held_keys(exe, checks, window)
    desktop_frame_window(exe, checks)
    desktop_observe_moved(exe, checks)
    desktop_covers(exe, checks, window, target)
    desktop_stream_sizes(exe, checks)
    desktop_stream_pace(exe, checks)
    desktop_surfaces(exe, checks, window)
    checks.expect(window.close_second(), 'desktop: the second test window closes', '')
    got = ask('capture.window', window_id=window.second)
    checks.expect(got.get('error', {}).get('code') == 'window_gone', 'desktop capture.window of a closed window is window_gone',
                  f'answer {got!r:.300}')
    for op in ('workspace.watch', 'presence.watch', 'input.watch'):
        ask(op, enabled=False)
    finish(helper, checks, 'desktop session')


def inside(rect, bounds):
    return (isinstance(rect, dict) and rect['x'] >= bounds['x'] and rect['y'] >= bounds['y']
            and rect['x'] + rect['width'] <= bounds['x'] + bounds['width']
            and rect['y'] + rect['height'] <= bounds['y'] + bounds['height'])


def desktop_ax(exe, checks, window, target):
    """UI Automation readings of the test window's edits, in one session (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me, bounds = os.getpid(), target['bounds']

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def focus_event(subrole):
        return helper.wait_event(lambda e: e['event'] == 'ax.notification' and e['data'].get('notification') == 'focus'
                                 and (e['data'].get('element') or {}).get('subrole', 'absent') == subrole, 5)

    helper.request(HELLO)
    took = window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.3)
    checks.expect(took, 'desktop ax: the test window takes the foreground', '')
    started = time.monotonic()
    got = ask('ax.focused')  # the session's first UIA call
    print(f'note: the first ax.focused took {(time.monotonic() - started) * 1000:.0f} ms', flush=True)
    focus = (got.get('result') or {}).get('focus') or {}
    checks.expect(focus.get('pid') == me and focus.get('role') == 'AXTextField' and focus.get('native_role') == 'Edit'
                  and focus.get('subrole', 'absent') is None and focus.get('editable') is True,
                  'desktop ax.focused reports the edit as AXTextField', f'answer {got!r:.300}')
    checks.expect(inside(focus.get('caret'), bounds), 'desktop ax.focused has a caret inside the test window',
                  f'caret {focus.get("caret")}, bounds {bounds}')
    got = ask('attention.sample')
    roles = {key: (got.get('result') or {}).get(key, 'absent') for key in FOCUS_FIELDS}
    checks.expect(roles == {'focus_role': 'AXTextField', 'focus_native_role': 'Edit', 'focus_window_role': 'AXWindow',
                            'focus_window_native_role': 'Window', 'focus_window_subrole': None},
                  'desktop attention.sample focus roles are the edit\'s and its window\'s', f'roles {roles}')
    secure_input(ask, checks, False, 'the edit')
    got = ask('ax.selected_text', pid=me)
    checks.expect(got.get('result') == {'text': SELECTED}, 'desktop ax.selected_text reads the edit\'s selection',
                  f'answer {got!r:.300}')
    got = ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
    result = got.get('result', {})
    edits = [n for n in result.get('nodes', []) if n.get('role') == 'AXTextField']
    checks.expect(result.get('matched') is True and EDIT_TEXT in result.get('text', '')
                  and any(n.get('value') == EDIT_TEXT for n in edits), 'desktop ax.window_text reads the edit\'s text',
                  f'answer {got!r:.400}')
    with window.second_behind_first():
        got = ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
    checks.expect(EDIT_TEXT in (got.get('result') or {}).get('text', ''), 'desktop ax.window_text of bounds two windows of '
                  'the app share, as maximized ones do, reads the one in front', f'answer {got!r:.400}')
    edit = physical_rect(window.edit)
    centre = {'x': edit['x'] + edit['width'] // 2, 'y': edit['y'] + edit['height'] // 2}
    got = ask('ax.hit_chain', point=centre, exclude_pids=[helper.proc.pid])
    chain = got.get('result', {}).get('chain') or [{}]
    checks.expect(got.get('result', {}).get('pid') == me and chain[0].get('role') == 'AXTextField',
                  'desktop ax.hit_chain at the edit\'s centre starts with AXTextField', f'answer {got!r:.300}')
    got = ask('ax.dialog_buttons', pid=me)
    checks.expect(got.get('result') == {'buttons': []}, 'desktop ax.dialog_buttons of a window that is no dialog',
                  f'answer {got!r:.300}')
    got = ask('attention.sample', guard_focus=True, signals_only=True, include_media=False)
    checks.expect((got.get('result') or {}).get('focus_clear') is True,
                  'desktop attention.sample guard_focus lets a plain edit in', f'answer {got!r:.300}')
    got = ask('ax.focused', pid=me, check_selection=True)
    focus = (got.get('result') or {}).get('focus') or {}
    checks.expect(focus.get('selection_empty') is False and 'caret_offset' not in focus,
                  'desktop ax.focused check_selection of a selection is not empty and has no caret_offset',
                  f'answer {got!r:.300}')
    before = EDIT_TEXT[:EDIT_TEXT.index(SELECTED)]
    window.caret_in_edit(len(before.encode('utf-16-le')) // 2)
    time.sleep(0.2)
    got = ask('ax.focused', pid=me, check_selection=True)
    focus = (got.get('result') or {}).get('focus') or {}
    checks.expect(focus.get('selection_empty') is True and focus.get('caret_offset') == len(before.encode('utf-16-le')) // 2,
                  'desktop ax.focused check_selection gives the caret_offset of the text before the caret in UTF-16 units',
                  f'answer {got!r:.300}')
    window.focus_control(EDIT_ID)

    got = ask('ax.watch', pid=me, notifications=['focus', 'value', 'selection'], read_selected_text=True,
              read_value=True, manual_accessibility=True, watch_id='replay')
    result = got.get('result') or {}
    element = result.get('element') or {}
    checks.expect({k: result.get(k) for k in ('watching', 'pid', 'watch_id', 'manual_accessibility', 'window')}
                  == {'watching': True, 'pid': me, 'watch_id': 'replay', 'manual_accessibility': False,
                      'window': {'title': WINDOW_TITLE, 'doc': None}}, 'desktop ax.watch starts',
                  f'answer {got!r:.300}')
    checks.expect(element.get('role') == 'AXTextField' and element.get('value') == EDIT_TEXT
                  and element.get('selected_text') == SELECTED and isinstance(element.get('element_key'), str),
                  'desktop ax.watch answers the focused edit with its value, selection and key', f'element {element}')
    window.focus_control(PASSWORD_ID)
    event = focus_event('AXSecureTextField')
    secure = (event or {}).get('data', {}).get('element') or {}
    checks.expect(event is not None and event['data'].get('pid') == me and event['data'].get('watch_id') == 'replay'
                  and isinstance(event['data'].get('source_key'), str),
                  'desktop ax.watch sends a focus ax.notification for the password edit', f'events {helper.events!r:.400}')
    checks.expect(secure.get('value', 'absent') is None and secure.get('label', 'absent') is None
                  and 'selected_text' not in secure, 'desktop ax.watch reads no value, label or selection of the password edit',
                  f'element {secure}')
    got = ask('ax.focused', pid=me)
    focus = (got.get('result') or {}).get('focus') or {}
    checks.expect(focus.get('subrole') == 'AXSecureTextField' and focus.get('caret', 'absent') is None,
                  'desktop ax.focused of the password edit has no caret', f'answer {got!r:.300}')
    secure_input(ask, checks, True, 'the password edit')
    got = ask('attention.sample', guard_focus=True, signals_only=True, include_media=False)
    checks.expect((got.get('result') or {}).get('focus_clear') is False,
                  'desktop attention.sample guard_focus keeps a password edit out', f'answer {got!r:.300}')
    got = ask('ax.selected_text', pid=me)
    checks.expect(got.get('result') == {'text': None}, 'desktop ax.selected_text of the password edit is null',
                  f'answer {got!r:.300}')
    ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
    window.focus_control(EDIT_ID)
    checks.expect(focus_event(None) is not None, 'desktop ax.watch sends a focus ax.notification back on the edit',
                  f'events {helper.events!r:.400}')
    cancel_watch(helper, checks, ids, window, me)
    got = ask('ax.watch', pid=None, notifications=[], watch_id='replay')
    checks.expect(got.get('result') == {'watching': False, 'pid': None, 'watch_id': 'replay'}, 'desktop ax.watch stops',
                  f'answer {got!r:.300}')
    desktop_tree(ask, checks, window, me, bounds)
    hung_window(ask, checks, window, me)
    unread_focus(ask, checks, window, me)
    for enabled in (True, False):
        got = ask('input.actions', enabled=enabled)
        checks.expect(got.get('result') == {'watching': enabled}, f'desktop input.actions turns {enabled}',
                      f'answer {got!r:.300}')
    print('note: input.action stays unverified: it needs a real click or key, and no synthetic input is sent to this '
          'host (the helper drops input without a device, which SendInput makes)', flush=True)
    finish(helper, checks, 'desktop ax session')
    leaked = [line for line in helper.transcript if PASSWORD_TEXT in line]
    checks.expect(not leaked, 'desktop: no answer or event of the ax session holds the password edit\'s text',
                  f'{len(leaked)} lines')


def secure_input(ask, checks, want, focused):
    """attention.sample's secure_input, with and without signals_only, while focused has the keyboard focus."""
    for params in ({}, {'signals_only': True, 'include_media': False}):
        got = ask('attention.sample', **params)
        checks.expect((got.get('result') or {}).get('secure_input', 'absent') is want,
                      f'desktop attention.sample {params} secure_input is {want} with {focused} focused',
                      f'answer {got!r:.300}')


@contextlib.contextmanager
def child_app(script):
    """The process of script, one of the *_APP; yields the numbers of the line it prints once its window shows."""
    child = subprocess.Popen([sys.executable, '-I', '-c', script], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        yield [int(number) for number in child.stdout.readline().split()]
    finally:
        child.stdin.close()
        try:
            child.wait(5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def desktop_slow_apps(exe, checks, window):
    """The UI Automation reads while another app is slow (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    with child_app(YES_NO_APP) as (box, pid):
        user = user32()
        user.GetDlgItem.argtypes, user.GetDlgItem.restype = [ctypes.c_void_p, ctypes.c_int], ctypes.c_void_p
        wanted = [physical_rect(user.GetDlgItem(box, button)) for button in (6, 7)]  # IDYES, IDNO
        got = ask('ax.dialog_buttons', pid=pid)
        checks.expect(got.get('result') == {'buttons': wanted},
                      'desktop ax.dialog_buttons of a Yes/No message box are Yes and No', f'answer {got!r:.300}, want {wanted}')
        window.hang(4)
        time.sleep(0.1)
        waiting = {next(ids): op for op in ('ax.window_tree', 'ax.dialog_buttons', 'ax.overlays')}
        for number, op in waiting.items():
            helper.send_request({'v': PROTOCOL, 'id': number, 'op': op,
                                 'params': {} if op == 'ax.overlays' else {'pid': me if op == 'ax.window_tree' else pid}})
            time.sleep(0.05)
        answers = {waiting[number]: got for number, got in helper.answers(set(waiting), 4).items()}
        code = {op: 'ok' if got.get('ok') else got['error']['code'] for op, got in answers.items()}
        checks.expect(code == {'ax.window_tree': 'ax_timeout', 'ax.dialog_buttons': 'ax_timeout', 'ax.overlays': 'ok'},
                      'desktop ax.overlays gives the banners while another op holds UI Automation', f'answers {code}')
        time.sleep(0.4)  # the walk of the hung window has ended; the box's app would be backed off for another second
        got = ask('ax.dialog_buttons', pid=pid)
        checks.expect(got.get('result') == {'buttons': wanted}, 'desktop an app whose read only waited behind another '
                      'app\'s is read again at once', f'answer {got!r:.300}')
        time.sleep(2.5)  # the test window's thread wakes
    finish(helper, checks, 'desktop slow apps session')


def desktop_watch_moves(exe, checks, window):
    """A watch moves between apps whose windows opened after the first watch: each sends its focus, value, selection,
    title and window events and none of the app before it; stopped, nothing comes; started again, all of them do."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    kinds = ['focus', 'selection', 'title', 'value', 'window']

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def watch(pid):
        return ask('ax.watch', pid=pid, notifications=kinds if pid else []).get('ok')

    def sent(*apps):
        """The (pid, kind) pairs of the events that the apps, each brought to the front and used, make in 4 s."""
        first = max((e['seq'] for e in helper.events), default=0)
        got = lambda: {(e['data'].get('pid'), e['data'].get('notification')) for e in helper.events
                       if e['seq'] > first and e['event'] == 'ax.notification'}
        for shown, _ in apps:
            user.SetForegroundWindow(shown)
            helper.wait_event(lambda e: False, 0.2)
            for edit in (1, 0, 1):
                user.PostMessageW(shown, 0x8000, edit, 0)
                helper.wait_event(lambda e: False, 0.3)
        helper.wait_event(lambda e: len(got()) >= len(kinds), 4 - 1.1 * len(apps))
        return got()

    user = user32()
    helper.request(HELLO)
    window.focus_first()
    checks.expect(watch(os.getpid()) is True, 'desktop watch moves: the first watch starts', '')
    with child_app(EDITS_APP) as one, child_app(EDITS_APP) as two:
        for name, app, other in (('first', one, two), ('second', two, one)):
            started = watch(app[1])
            got = sent(other, app)
            checks.expect(started is True and got == {(app[1], kind) for kind in kinds},
                          f'desktop ax.watch moved to the {name} app opened after it sends all kinds, of that app only',
                          f'started {started}, missing {sorted({(app[1], kind) for kind in kinds} - got)}, got {sorted(got)}')
        stopped = watch(None)
        got = sent(one, two)
        checks.expect(stopped is True and not got, 'desktop ax.watch stopped sends nothing', f'got {sorted(got)}')
        started = watch(one[1])
        got = sent(two, one)
        checks.expect(started is True and got == {(one[1], kind) for kind in kinds},
                      'desktop ax.watch started again sends all kinds', f'started {started}, got {sorted(got)}')
    window.focus_first()
    finish(helper, checks, 'desktop watch moves session')


def cancel_watch(helper, checks, ids, window, me):
    """With the test window's thread asleep: a replacement ax.watch of watch_id replay, cancelled while its focus read
    waits, takes down its own subscription and leaves the old one sending; ax.focused, which commits as it starts, is
    not stopped by a cancel and answers for itself."""
    def cancelled(op, params):
        request, stop = next(ids), next(ids)
        helper.send_request({'v': PROTOCOL, 'id': request, 'op': op, 'params': params})
        time.sleep(0.1)
        helper.send_request({'v': PROTOCOL, 'id': stop, 'op': 'cancel', 'params': {'target': request}})
        got = helper.answers({request, stop}, 5)
        return (got.get(stop) or {}).get('result', {}).get('cancelled'), got.get(request) or {}

    window.hang(0.6)
    flag, got = cancelled('ax.watch', {'pid': me, 'notifications': ['focus'], 'watch_id': 'replay'})
    checks.expect(flag is True and got.get('error', {}).get('code') == 'cancelled',
                  'desktop ax.watch cancelled before its commit point answers cancelled',
                  f'cancelled {flag}, answer {got!r:.200}')
    # Past the sleep and the 2 s back-off its focus read started.
    helper.wait_event(lambda e: False, 2.8)
    last = max((e['seq'] for e in helper.events), default=0)
    window.focus_control(PASSWORD_ID)
    event = helper.wait_event(lambda e: e['seq'] > last and e['event'] == 'ax.notification'
                              and e['data'].get('notification') == 'focus', 5)
    checks.expect(event is not None and event['data'].get('watch_id') == 'replay'
                  and 'subrole' in (event['data'].get('element') or {}),
                  'desktop ax.watch: the subscription a cancelled replacement found keeps sending',
                  f'event {event!r:.300}')
    window.focus_control(EDIT_ID)
    helper.wait_event(lambda e: False, 0.5)
    window.hang(0.5)
    flag, got = cancelled('ax.focused', {'pid': me})
    checks.expect(flag is False and (got.get('ok') is True or got.get('error', {}).get('code') == 'ax_timeout'),
                  'desktop ax.focused, cancelled once started, answers for itself and cancel is false',
                  f'cancelled {flag}, answer {got!r:.200}')
    helper.wait_event(lambda e: False, 2.5)


def hung_window(ask, checks, window, me):
    """With the test window in front, which is not fullscreen, ax.video_rect is null. With its thread asleep, as a window
    busy loading or hung: ax.overlays leaves it out and answers at once, ax.focused answers ax_timeout at once, neither
    waiting for it; once it wakes ax.focused reads its edit again."""
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.3)
    got = ask('ax.video_rect', pid=me)
    checks.expect(got.get('result') == {'rect': None},
                  'desktop ax.video_rect of the test window, not fullscreen, is null', f'answer {got!r:.300}')
    window.hang(3)
    time.sleep(0.1)
    for op, wanted in (('ax.overlays', None), ('ax.focused', 'ax_timeout')):
        started = time.monotonic()
        got = ask(op)
        took = time.monotonic() - started
        print(f'note: {op} with the front window hung took {took * 1000:.0f} ms: {got!r:.200}', flush=True)
        code = None if got.get('ok') else got.get('error', {}).get('code')
        checks.expect(code == wanted and took < 0.5,
                      f'desktop {op} with the front window hung answers {wanted or "success"} at once',
                      f'{took * 1000:.0f} ms, answer {got!r:.300}')
    # As while an app opens a context menu: the shell waits such a read out as a busy window.
    got = ask('control.observe', pid=me, window_id=window.hwnd, lifetime_ms=LIFETIME_MS, include_image=True)
    checks.expect(got.get('error', {}).get('code') == 'ax_timeout',
                  'desktop control.observe of the hung window answers ax_timeout', f'answer {got!r:.300}')
    result = got.get('result') or {}
    checks.expect('image' not in result and 'tree' not in result, 'desktop: a hung window gives no picture',
                  f'answer {got!r:.300}')
    time.sleep(3)
    got = ask('ax.focused')
    focus = (got.get('result') or {}).get('focus') or {}
    checks.expect(focus.get('pid') == me and focus.get('role') == 'AXTextField',
                  'desktop ax.focused reads the edit again once the window answers', f'answer {got!r:.300}')


def unread_focus(ask, checks, window, me):
    """While UI Automation cannot read the focus of the window in front (its thread asleep), attention.sample's
    secure_input is null, not false, and guard_focus's focus_clear false; once the window answers again but its app is
    still backed off after that timed-out read, control.observe answers secure_input."""
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.3)
    window.hang(1.5)
    hung = time.monotonic()
    time.sleep(0.1)
    for params in ({'signals_only': True, 'include_media': False},
                   {'guard_focus': True, 'signals_only': True, 'include_media': False}):
        got = ask('attention.sample', **params)
        result = got.get('result') or {}
        checks.expect(result.get('secure_input', 'absent') is None and result.get('focus_clear', False) is False,
                      f'desktop attention.sample {params} with the front window hung: secure_input null, no focus_clear',
                      f'answer {got!r:.300}')
    time.sleep(max(0, hung + 1.8 - time.monotonic()))  # awake, within the back-off of the first sample's read
    got = ask('control.observe', pid=me, window_id=window.hwnd, lifetime_ms=LIFETIME_MS)
    checks.expect(got.get('error', {}).get('code') == 'secure_input',
                  'desktop control.observe while the front app\'s focus cannot be read answers secure_input',
                  f'answer {got!a:.300}')
    time.sleep(2.5)  # the back-off ends


def desktop_tree(ask, checks, window, me, bounds):
    """ax.window_tree of the test window: the window's line first, the edit and not the password edit, secure; against
    its own version no_change, and after a new text in the edit one ~ line with it."""
    got = ask('ax.window_tree', pid=me, window_bounds=bounds)
    result = got.get('result') or {}
    lines = result.get('text', '').split('\n')
    edits = [line for line in lines if re.match(r'\t*\d+ text field\b', line)]
    print(f'note: desktop ax.window_tree of the test window: {lines!a:.1200}', flush=True)
    checks.expect(result.get('matched') is True and result.get('mode') == 'full' and result.get('secure') is True
                  and result.get('lines') == len(lines) and lines[0] == f'0 window {WINDOW_TITLE}' and len(edits) == 1
                  and edits[0].endswith(f', Value: {EDIT_TEXT}')
                  and not any(PASSWORD_TEXT in line for line in lines),
                  'desktop ax.window_tree holds the window and the edit and leaves out the password edit, secure',
                  f'answer {got!a:.600}')
    got = ask('ax.window_tree', pid=me, window_bounds=bounds, previous=result.get('tree_id', 't-0'))
    again = got.get('result') or {}
    checks.expect(again.get('mode') == 'no_change' and again.get('text') == '' and again.get('lines') == len(lines),
                  'desktop ax.window_tree against its previous version is no_change', f'answer {got!a:.300}')
    changed = EDIT_TEXT + ' and tea'
    window.set_edit_text(changed)
    try:
        got = ask('ax.window_tree', pid=me, window_bounds=bounds, previous=again.get('tree_id', 't-0'))
    finally:
        window.set_edit_text(EDIT_TEXT)
    diffed = got.get('result') or {}
    changes = diffed.get('text', '').split('\n')
    checks.expect(diffed.get('mode') == 'diff' and len(changes) == 1 and changes[0].startswith('~\t')
                  and changes[0].endswith(f' text field, Value: {changed}'),
                  'desktop ax.window_tree after the edit\'s text changed is one ~ line', f'answer {got!a:.300}')


def desktop_control(exe, checks, window, target):
    """control.observe, control.act and control.read on the test window, in one session (see the module docstring)."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='1'))
    ids = iter(range(2, 1000))
    me, bounds = os.getpid(), target['bounds']
    box = {'x': 0, 'y': 0, 'width': bounds['width'], 'height': bounds['height']}

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    def observe(**params):
        got = ask('control.observe', **dict({'pid': me, 'window_id': window.hwnd, 'lifetime_ms': LIFETIME_MS,
                                            'include_text': True}, **params))
        return got, got.get('result') or {}

    def element(result, hwnd):
        """The observed element with hwnd's bounds, relative to the window, or {}."""
        r = physical_rect(hwnd)
        want = dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])
        return next((e for e in result.get('elements', []) if e.get('bounds') == want), {})

    def line(result, element_id):
        """The full tree's line numbered element_id, or ''."""
        return next((l for l in result.get('tree', '').split('\n') if re.fullmatch(rf'\t*{element_id} .*', l)), '')

    helper.request(HELLO)
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.3)
    _, over = under_cursor()
    got, result = observe(include_image=True)
    pinned = result.get('target') or {}
    checks.expect(got.get('ok') is True and (pinned.get('pid'), pinned.get('window_id'), pinned.get('bounds'))
                  == (me, window.hwnd, bounds), 'desktop control.observe pins the test window', f'answer {got!a:.400}')
    lines = result.get('tree', '').split('\n')
    print(f'note: desktop control.observe of the test window: tree {lines!a:.1600}', flush=True)
    print(f'note: desktop control.observe of the test window: elements {result.get("elements")!a:.1200}', flush=True)
    edit, button, check = (element(result, w) for w in (window.edit, window.button, window.check))
    elements = result.get('elements', [])
    checks.expect(result.get('mode') == 'full' and result.get('lines') == len(lines)
                  and lines[0] == f'0 window {WINDOW_TITLE}' and result.get('truncated') is False
                  and all(re.fullmatch(rf'\t*{n} \S.*', l) for n, l in enumerate(lines)),
                  'desktop control.observe is a full tree of numbered lines from the window\'s',
                  f'result {result!a:.600}')
    checks.expect(edit.get('role') == 'AXTextField' and edit.get('native_role') == 'Edit'
                  and inside(edit.get('bounds'), box)
                  and re.fullmatch(rf'\t+\S+ text field.*, Value: {re.escape(EDIT_TEXT)}', line(result, edit.get('element_id')))
                  and button.get('role') == 'AXButton' and button.get('actions') == ['AXPress']
                  and inside(button.get('bounds'), box)
                  and re.fullmatch(rf'\t+\S+ button {BUTTON_TEXT}', line(result, button.get('element_id'))),
                  'desktop control.observe gives the edit\'s line its text and the button AXPress, inside the window',
                  f'edit {edit}, button {button}')
    checks.expect(elements and all(set(e) <= {'element_id', 'role', 'native_role', 'enabled', 'actions', 'bounds'}
                                   and e['element_id'].isdigit() for e in elements),
                  'desktop control.observe elements are line numbers with no title or value',
                  f'elements {elements!a:.600}')
    checks.expect(not element(result, window.password) and not any(PASSWORD_TEXT in l for l in lines),
                  'desktop control.observe leaves out the password edit', f'elements {elements!a:.600}')
    # The pane has no text: its check box and button go under the window's line, and the button's static text of the
    # same name is left out, by ax.window_tree too.
    send = element(result, window.send)
    send_line = line(result, send.get('element_id'))
    send_at = lines.index(send_line) if send_line in lines else -1
    tree = ask('ax.window_tree', pid=me, window_bounds=bounds).get('result') or {}
    checks.expect(check.get('role') == 'AXCheckBox' and check.get('actions') == ['AXPress']
                  and re.fullmatch(rf'\t\S+ check box {CHECK_TEXT}, Value: 0', line(result, check.get('element_id')))
                  and re.fullmatch(rf'\t\S+ button {SEND_TEXT}', send_line)
                  and not any(re.fullmatch(r'\t*\d+ group\b.*', l) for l in lines),
                  'desktop control.observe gives the empty pane no line and the check box AXPress',
                  f'check {check}, lines {lines!a:.800}')
    tree_lines = tree.get('text', '').split('\n')
    tree_send = [k for k, l in enumerate(tree_lines) if re.fullmatch(rf'\t+\d+ button {SEND_TEXT}', l)]
    checks.expect(send_at >= 0 and not (send_at + 1 < len(lines) and lines[send_at + 1].startswith('\t\t'))
                  and len(tree_send) == 1 and not any(re.fullmatch(rf'\t+\d+ static text, Value: {SEND_TEXT}', l)
                                                      for l in tree_lines),
                  'desktop control.observe and ax.window_tree leave out the button\'s static text of its name',
                  f'tree {tree.get("text", "")!a:.800}')
    checks.expect(result.get('focused') == edit.get('element_id') and result.get('selected_text') == SELECTED,
                  'desktop control.observe has the focused edit and its selection',
                  f'focused {result.get("focused")!r}, selected_text {result.get("selected_text")!a}')
    want = 'a line' if over == window.hwnd else None
    pointer = result.get('pointer', 'absent')
    if want is None:
        checks.skip('the cursor is not over the test window: control.observe\'s pointer is only checked to be null')
    checks.expect(pointer is None if want is None else isinstance(pointer, str) and pointer.isdigit(),
                  'desktop control.observe pointer is a line when the cursor is over the window, else null',
                  f'pointer {pointer!r}')
    checks.expect(result.get('image_sensitive') is True and 'image' not in result,
                  'desktop control.observe include_image of a window with a password field is image_sensitive, with no '
                  'image', f'image_sensitive {result.get("image_sensitive")!r}, image {result.get("image")!r:.200}')
    snap, edit_id = result.get('snapshot_id', 'o-missing'), edit.get('element_id', 'e-missing')
    got, same = observe(previous=snap)
    checks.expect(same.get('mode') == 'diff' and same.get('tree') == '' and same.get('lines') == len(lines),
                  'desktop control.observe against its previous snapshot, unchanged, is an empty diff',
                  f'answer {got!a:.300}')
    got, bare = observe(include_text=False)
    bare_lines = bare.get('tree', '').split('\n')
    checks.expect(bare.get('lines') == len(lines) and bare.get('selected_text', 'absent') is None
                  and bare.get('focused') == result.get('focused')
                  and not any(text in bare.get('tree', '') for text in (EDIT_TEXT, BUTTON_TEXT, WINDOW_TITLE))
                  and bare_lines[0] == '0 window',
                  'desktop control.observe without include_text has the same lines without names, values or selection',
                  f'answer {got!a:.400}')
    got, crossed = observe(include_text=False, previous=snap)
    checks.expect(crossed.get('mode') == 'full' and crossed.get('tree') == bare.get('tree'),
                  'desktop control.observe without include_text against a snapshot with it is the full tree, without text',
                  f'answer {got!a:.400}')
    shortest = OBSERVE_LIMITS['min_lifetime_ms']
    got, brief = observe(lifetime_ms=shortest)
    brief_snap = brief.get('snapshot_id', 'o-missing')
    brief_edit = element(brief, window.edit).get('element_id', 'e-missing')
    alive = ask('control.read', snapshot_id=brief_snap, element_id=brief_edit)
    time.sleep(shortest / 1000 + 0.2)
    late = ask('control.read', snapshot_id=brief_snap, element_id=brief_edit)
    _, after = observe(previous=brief_snap)
    checks.expect((alive.get('result') or {}).get('value') == EDIT_TEXT and code(late) == 'stale_snapshot'
                  and after.get('mode') == 'full',
                  f'desktop control.observe with lifetime_ms {shortest}: its snapshot reads within it, and after it is '
                  'stale_snapshot and no base for previous',
                  f'within {alive!a:.200}, after {late!a:.200}, mode {after.get("mode")!r}')
    window.focus_control(PASSWORD_ID)
    time.sleep(0.2)
    got, _ = observe()
    window.focus_control(EDIT_ID)
    checks.expect(code(got) == 'secure_input',
                  'desktop control.observe with the password edit focused answers secure_input', f'answer {got!a:.300}')
    got = ask('control.read', snapshot_id=snap, element_id=edit_id)
    checks.expect((got.get('result') or {}).get('value') == EDIT_TEXT, 'desktop control.read reads the edit',
                  f'answer {got!a:.300}')
    got = ask('control.act', snapshot_id=snap, action='click', x=-1, y=10)
    checks.expect(code(got) == 'invalid_point', 'desktop control.act click outside the window is invalid_point',
                  f'answer {got!r:.300}')
    changed = EDIT_TEXT + ' and bread'
    window.secure_edit(True)
    try:
        acted = ask('control.act', snapshot_id=snap, action='set_value', element_id=edit_id, text=changed)
        read = ask('control.read', snapshot_id=snap, element_id=edit_id)
    finally:
        window.secure_edit(False)
    checks.expect(code(acted) == 'secure_element' and code(read) == 'secure_element',
                  'desktop control.act set_value and control.read of a password edit are secure_element',
                  f'act {acted!a:.200}, read {read!a:.200}')
    try:
        sent = time.monotonic()
        first = ask('control.act', snapshot_id=snap, action='set_value', element_id=edit_id, text=changed)
        second = ask('control.act', snapshot_id=snap, action='set_value', element_id=edit_id, text=EDIT_TEXT)
        waited = time.monotonic() - sent
        read = ask('control.read', snapshot_id=snap, element_id=edit_id)
        _, diffed = observe(previous=snap)
        _, result = observe()
        again = element(result, window.edit)
        reread = ask('control.read', snapshot_id=result.get('snapshot_id', 'o-missing'),
                     element_id=again.get('element_id', 'e-missing'))
    finally:
        window.set_edit_text(EDIT_TEXT)
    checks.expect(first.get('result') == {'effect': 'confirmed'},
                  'desktop control.act set_value on the edit is confirmed', f'answer {first!a:.300}')
    print(f'note: two control.act right after each other took {waited * 1000:.0f} ms', flush=True)
    checks.expect(code(second) == 'stale_snapshot' and waited >= 0.25,
                  'desktop control.act right after an action waits 250 ms and finds its snapshot stale',
                  f'answer {second!r:.200}, {waited:.3f} s')
    checks.expect(code(read) == 'stale_snapshot',
                  'desktop control.read of a snapshot an action voided is stale_snapshot', f'answer {read!r:.200}')
    checks.expect((reread.get('result') or {}).get('value') == changed,
                  'desktop control.read of a new snapshot reads the text set_value wrote', f'answer {reread!a:.300}')
    changes = diffed.get('tree', '').split('\n')
    checks.expect(diffed.get('mode') == 'diff' and len(changes) == 1
                  and re.fullmatch(rf'~\t+{edit_id} text field.*, Value: {re.escape(changed)}', changes[0]),
                  'desktop control.observe against the snapshot the action ended is one ~ line with the new text',
                  f'result {diffed!a:.400}')
    _, result = observe()
    button = element(result, window.button)
    before = window.clicks
    with other_app_in_front(PUMPING_APP) as other:
        got = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='press',
                  element_id=button.get('element_id', 'e-missing'))
        deadline = time.monotonic() + 2
        while window.clicks == before and time.monotonic() < deadline:
            time.sleep(0.05)
        front, seen = user32().GetForegroundWindow() == window.hwnd, []
        if not front:  # which window took it, and whether it keeps it
            for wait in (0, 0.1, 0.2, 0.7):
                time.sleep(wait)
                seen.append((foreground_pid(), *front_window()[:2]))
    window.focus_first()
    window.focus_control(EDIT_ID)
    checks.expect((got.get('result') or {}).get('effect') in ('confirmed', 'unverifiable') and window.clicks > before
                  and other and front,
                  'desktop control.act press on the button with another app in front brings the test window to the front '
                  'and reaches it as WM_COMMAND',
                  f'answer {got!r:.300}, clicks {before} -> {window.clicks}, other app in front {other}, test window '
                  f'in front {front}, else in front over the next second {seen}, replay pid {os.getpid()}')
    _, result = observe()
    check = element(result, window.check)
    try:
        unchecked = ask('control.read', snapshot_id=result.get('snapshot_id', 'o-missing'),
                        element_id=check.get('element_id', 'e-missing'))
        got = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='press',
                  element_id=check.get('element_id', 'e-missing'))
        time.sleep(0.3)
        state = window.checked()
        _, result = observe()
        checked = ask('control.read', snapshot_id=result.get('snapshot_id', 'o-missing'),
                      element_id=element(result, window.check).get('element_id', 'e-missing'))
    finally:
        window.uncheck()
    checks.expect((got.get('result') or {}).get('effect') == 'unverifiable' and state == 1,
                  'desktop control.act press on the check box checks it', f'answer {got!r:.300}, state {state}')
    checks.expect([(r.get('result') or {}).get('value') for r in (unchecked, checked)] == ['0', '1'],
                  'desktop control.read of the check box reads its state as 0, then 1', f'answers {unchecked!r:.200}, '
                  f'{checked!r:.200}')
    cancel_act(helper, checks, ids, window, observe, element)
    select_and_insert(checks, ask, code, window, observe, element)
    _, result = observe()
    other = Helper(exe)
    other.request(HELLO)
    got = other.request({'v': PROTOCOL, 'id': 2, 'op': 'control.read',
                         'params': {'snapshot_id': result.get('snapshot_id', 'o-missing'), 'element_id': '0'}}) or {}
    other.exit_code()
    checks.expect(code(got) == 'stale_snapshot', 'desktop control.read in another helper of a live snapshot id is stale',
                  f'answer {got!r:.300}')
    finish(helper, checks, 'desktop control session')
    leaked = [line for line in helper.transcript if PASSWORD_TEXT in line]
    checks.expect(not leaked, 'desktop: no line of the control session holds the password edit\'s text',
                  f'{len(leaked)} lines')


@contextlib.contextmanager
def other_app_in_front(script=OTHER_APP):
    """OTHER_APP's window (or script's) for the block; yields whether it has the foreground within 2 s."""
    with child_app(script) as numbers:
        pid = numbers[0] if numbers else 0
        deadline = time.monotonic() + 2
        while foreground_pid() != pid and time.monotonic() < deadline:
            time.sleep(0.05)
        yield pid != 0 and foreground_pid() == pid


# A session's long-running process in a console: sets the console's title, writes its pid and lives until the stop file
# appears (2 minutes at most), then exits 0, which closes its Windows Terminal tab or console window.
SLEEPER = '''
import ctypes, os, sys, time
pid_file, title, stop = sys.argv[1:4]
ctypes.WinDLL('kernel32').SetConsoleTitleW(title)
with open(pid_file + '.tmp', 'w') as f:
    f.write(str(os.getpid()))
os.replace(pid_file + '.tmp', pid_file)
deadline = time.monotonic() + 120
while not os.path.exists(stop) and time.monotonic() < deadline:
    time.sleep(0.2)
'''


def front_window():
    """(exe name, window class, title) of the foreground window."""
    from ctypes import wintypes
    user, kernel, pid = user32(), ctypes.WinDLL('kernel32'), wintypes.DWORD()
    user.GetWindowTextW.argtypes = user.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                  ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    front = user.GetForegroundWindow()
    title, cls, path = ctypes.create_unicode_buffer(512), ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(1024)
    if not front:
        return '', '', ''
    user.GetWindowTextW(front, title, 512)
    user.GetClassNameW(front, cls, 256)
    user.GetWindowThreadProcessId(front, ctypes.byref(pid))
    process = kernel.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
    if process:
        size = wintypes.DWORD(1024)
        kernel.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size))
        kernel.CloseHandle(process)
    return os.path.basename(path.value).lower(), cls.value, title.value


def end_sleepers(work):
    """Writes the stop file into work and waits up to 10 s for each process that wrote its pid there to exit; terminates
    the ones that did not."""
    kernel = ctypes.WinDLL('kernel32')
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    kernel.TerminateProcess.argtypes = [ctypes.c_void_p, ctypes.c_uint]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    (work / 'stop').write_text('stop', encoding='utf-8')
    for pid in [int(file.read_text(encoding='utf-8')) for file in work.glob('*.pid')]:
        process = kernel.OpenProcess(0x100001, False, pid)  # SYNCHRONIZE | PROCESS_TERMINATE
        if process:
            if kernel.WaitForSingleObject(process, 10000) != 0:
                kernel.TerminateProcess(process, 1)
            kernel.CloseHandle(process)


@contextlib.contextmanager
def sleepers(checks):
    """{name: pid} of a SLEEPER in each of two tabs of one Windows Terminal window (tab-A, behind tab-B) and in a
    classic console window (console, conhost.exe); they have ended after the block."""
    work = REPO / '.local' / 'console-jump'
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    sleeper, stop = work / 'sleeper.py', work / 'stop'
    sleeper.write_text(SLEEPER, encoding='utf-8')
    run = lambda name: [sys.executable, '-I', str(sleeper), str(work / f'{name}.pid'), f'C12-replay-{name}', str(stop)]
    wt = shutil.which('wt.exe') or str(Path(os.environ.get('LOCALAPPDATA', '')) / 'Microsoft' / 'WindowsApps' / 'wt.exe')
    try:
        names = ['console']
        if os.path.exists(wt):
            names += ['tab-A', 'tab-B']
            subprocess.Popen([wt, '-w', 'new', 'new-tab', *run('tab-A'), ';', 'new-tab', *run('tab-B')])
        else:
            checks.skip('no Windows Terminal (wt.exe): console.focus is checked in the classic console only')
        conhost = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32' / 'conhost.exe'
        subprocess.Popen([str(conhost), *run('console')], creationflags=0x8)  # DETACHED_PROCESS
        deadline = time.monotonic() + 20
        while not all((work / f'{n}.pid').exists() for n in names) and time.monotonic() < deadline:
            time.sleep(0.2)
        pids = {n: int((work / f'{n}.pid').read_text(encoding='utf-8')) for n in names if (work / f'{n}.pid').exists()}
        checks.expect(len(pids) == len(names), 'console jump: the sessions\' processes start', f'started {sorted(pids)}')
        yield pids
    finally:
        end_sleepers(work)
        shutil.rmtree(work, ignore_errors=True)


def console_jump(exe, checks):
    """console.focus as a session jump: a process in a Windows Terminal tab (behind another tab of its window) and one
    in a classic console window (conhost.exe), each with another app in front, come to the front: the terminal's
    window with that tab selected, the console's window. A process that has exited is process_gone."""
    helper = Helper(exe)
    helper.request(HELLO)
    with sleepers(checks) as pids:
        time.sleep(1)  # the terminal shows the titles
        for n, (name, kind, host) in enumerate([('tab-A', 'terminal', 'windowsterminal.exe'),
                                                ('console', 'console', None)], start=2):
            if name not in pids:
                continue
            with other_app_in_front(PUMPING_APP) as took:
                got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'console.focus', 'params': {'pid': pids[name]}}) or {}
                time.sleep(0.5)
                front = front_window()
            result = got.get('result', {})
            print(ascii(f'console.focus {name}: other app in front {took}, result {result}, front {front}'), flush=True)
            checks.expect(took and result.get('window') == kind and result.get('activated') is True
                          and (kind != 'terminal' or result.get('tab_selected') is True),
                          f'console jump: console.focus of the {name} process finds its {kind} window', f'result {result}')
            checks.expect(front[2] == f'C12-replay-{name}' and (host is None or front[0] == host),
                          f'console jump: the {name} window is in front, showing its session', f'front {front}')
    if pids:
        gone = helper.request({'v': PROTOCOL, 'id': 9, 'op': 'console.focus', 'params': {'pid': next(iter(pids.values()))}})
        checks.expect((gone or {}).get('error', {}).get('code') == 'process_gone',
                      'console jump: console.focus of a process that exited is process_gone', f'answer {gone}')
    finish(helper, checks, 'console jump session')


def virtual_screen():
    """The virtual screen's x, y, width and height in physical pixels, read per-monitor aware."""
    user = user32()
    old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    try:
        return tuple(user.GetSystemMetrics(n) for n in (76, 77, 78, 79))  # SM_XVIRTUALSCREEN .. SM_CYVIRTUALSCREEN
    finally:
        user.SetThreadDpiAwarenessContext(old)


def desktop_input(exe, checks, window, target):
    """control.act click and scroll on the test window, with AC_HELPER_INPUT_RECORD (see the module docstring)."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='1'))
    ids = iter(range(2, 1000))
    me, bounds = os.getpid(), target['bounds']
    middle = {'x': bounds['width'] // 2, 'y': bounds['height'] // 2}
    seen = 0  # stderr lines already taken

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    def snapshot():
        got = ask('control.observe', pid=me, window_id=window.hwnd, lifetime_ms=LIFETIME_MS)
        return (got.get('result') or {}).get('snapshot_id', 'o-missing')

    def sent(count):
        """(flags, dx, dy, data) of the records written since the last call, once count of them came or after 2 s; a
        record without INPUT_MARKER stays its line."""
        nonlocal seen
        deadline = time.monotonic() + 2
        while len(helper.stderr) < seen + count and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.1)  # a record more than count would have come by now
        lines, seen = helper.stderr[seen:], len(helper.stderr)
        found = [re.fullmatch(rb'ac-helper: recorded input flags=0x([0-9a-f]+) dx=(-?\d+) dy=(-?\d+) data=(-?\d+) '
                              rb'extra=0x([0-9a-f]+) pid=(\d+)\r?\n', line) for line in lines]
        return [(int(m[1], 16), int(m[2]), int(m[3]), int(m[4]))
                if m and int(m[5], 16) == INPUT_MARKER and int(m[6]) == me else line
                for m, line in zip(found, lines)]

    vx, vy, vw, vh = virtual_screen()
    at = (bounds['x'] + middle['x'], bounds['y'] + middle['y'])

    def moved(record, to=None):
        """The record is an absolute move (MOUSEEVENTF_MOVE | ABSOLUTE | VIRTUALDESK) to the window's middle, or to."""
        return (isinstance(record, tuple) and record[0] == 0x0001 | 0x8000 | 0x4000
                and (vx + record[1] * vw // 65536, vy + record[2] * vh // 65536) == (to or at))

    def keys(records):
        """(vk, scan, flags) of each key record, which must carry INPUT_MARKER and the replay's pid; None for another."""
        found = [re.fullmatch(rb'ac-helper: recorded input key vk=0x([0-9a-f]+) scan=0x([0-9a-f]+) flags=0x([0-9a-f]+) '
                              rb'extra=0x([0-9a-f]+) pid=(\d+)\r?\n', r) if isinstance(r, bytes) else None for r in records]
        return [(int(m[1], 16), int(m[2], 16), int(m[3], 16)) if m and int(m[4], 16) == INPUT_MARKER and int(m[5]) == me
                else None for m in found]

    helper.request(HELLO)
    took = window.focus_first()
    snap = snapshot()
    refused = [ask('control.act', snapshot_id=snap, action='click', x=middle['x']),
               ask('control.act', snapshot_id=snap, action='scroll', **middle),
               ask('control.act', snapshot_id=snap, action='click', x=bounds['width'], y=middle['y']),
               ask('control.act', snapshot_id=snap, action='scroll', x=middle['x'], y=-1, delta_y=1),
               ask('control.act', snapshot_id='o-missing', action='click', **middle)]
    checks.expect([code(g) for g in refused] == ['invalid_point', 'invalid_scroll', 'invalid_point', 'invalid_point',
                                                 'stale_snapshot'],
                  'desktop control.act click and scroll need x and y in the window, delta_y and a live snapshot',
                  f'answers {refused!r:.600}')
    r = physical_rect(window.password)
    secret = ask('control.act', snapshot_id=snap, action='click', x=r['x'] - bounds['x'] + r['width'] // 2,
                 y=r['y'] - bounds['y'] + r['height'] // 2)
    checks.expect(code(secret) == 'occluded_target', 'desktop control.act click on the password edit is occluded_target',
                  f'answer {secret!r:.300}')
    window.cover(True, topmost=True)
    try:
        time.sleep(0.2)
        started = time.monotonic()
        covered = ask('control.act', snapshot_id=snap, action='click', **middle)
        waited = time.monotonic() - started
    finally:
        window.cover(False)
    checks.expect(code(covered) == 'occluded_target' and waited >= 0.9,
                  'desktop control.act click under an always-on-top window waits a second for it and is occluded_target',
                  f'answer {covered!r:.300}, {waited:.3f} s')
    with other_app_in_front(LOCKED_APP) as other:
        behind = ask('control.act', snapshot_id=snap, action='scroll', delta_y=-3, **middle)
    took = window.focus_first() and took
    checks.expect(other and took and code(behind) == 'foreground_required',
                  'desktop control.act scroll with another app in front that locks the foreground is foreground_required',
                  f'other app in front {other}, test window back in front {took}, answer {behind!r:.300}')

    refusals = sent(0)
    checks.expect(refusals == [], 'desktop control.act refusals record no input', f'stderr {refusals!r:.300}')
    swapped = user32().GetSystemMetrics(23)  # SM_SWAPBUTTON
    buttons = [0x0008, 0x0010] if swapped else [0x0002, 0x0004]  # MOUSEEVENTF_RIGHTDOWN, UP or LEFTDOWN, UP
    got = ask('control.act', snapshot_id=snap, action='click', **middle)
    click = sent(3)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(click) == 3 and moved(click[0])
                  and [c[0] if isinstance(c, tuple) else c for c in click[1:]] == buttons,
                  'desktop control.act click after the refusals records a move to the point and the primary button',
                  f'answer {got!r:.300}, records {click!r:.400}, virtual screen {(vx, vy, vw, vh)}, point {at}')
    got = ask('control.act', snapshot_id=snap, action='click', **middle)
    checks.expect(code(got) == 'stale_snapshot' and sent(0) == [], 'desktop control.act click ends its snapshot',
                  f'answer {got!r:.300}')
    lines = ctypes.c_uint(0)
    user32().SystemParametersInfoW(0x0068, 0, ctypes.byref(lines), 0)  # SPI_GETWHEELSCROLLLINES
    notch = (lines.value if lines.value not in (0, 0xFFFFFFFF) else 3) * 100 / 3
    for asked, turned in ((-80, round(-80 * 120 / notch)), (2000, round(600 * 120 / notch))):
        got = ask('control.act', snapshot_id=snapshot(), action='scroll', delta_y=asked, **middle)
        scroll = sent(2)
        checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(scroll) == 2 and moved(scroll[0])
                      and scroll[1] == (0x0800, 0, 0, turned),  # MOUSEEVENTF_WHEEL
                      f'desktop control.act scroll of {asked} records a move to the point and a wheel turn of {turned}',
                      f'answer {got!r:.300}, records {scroll!r:.400}')
    window.cover(True)
    try:
        time.sleep(0.2)
        got = ask('control.act', snapshot_id=snapshot(), action='click', **middle)
        click, on_top = sent(3), window_at(at) == window.hwnd
    finally:
        window.cover(False)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(click) == 3 and on_top,
                  'desktop control.act click under another window raises the test window over it and clicks',
                  f'answer {got!r:.300}, records {click!r:.300}, test window on top at the point {on_top}')
    with other_app_in_front(PUMPING_APP) as other:
        got = ask('control.act', snapshot_id=snapshot(), action='scroll', delta_y=-80, **middle)
        front = user32().GetForegroundWindow() == window.hwnd
    scroll = sent(2)
    checks.expect(other and front and got.get('result') == {'effect': 'unverifiable'} and len(scroll) == 2,
                  'desktop control.act scroll with another app in front brings the test window to the front and scrolls',
                  f'other app in front {other}, test window in front {front}, answer {got!r:.300}, records {scroll!r:.300}')
    window.focus_first()
    desktop_input_kinds(checks, window, ask, code, snapshot, sent, moved, keys, middle, buttons, bounds)
    desktop_input_safety(exe, checks, window, ask, code, snapshot, sent, keys, bounds)
    finish(helper, checks, 'desktop input session')


def desktop_input_kinds(checks, window, ask, code, snapshot, sent, moved, keys, middle, buttons, bounds):
    """control.act right_click, double_click, drag, key and typed insert_text on the test window in front (bounds, as
    control.observe pins it), recorded: their refusals record nothing; each sends its records marked."""
    window.focus_first()
    window.focus_control(EDIT_ID)
    end = {'to_x': middle['x'] + 40, 'to_y': middle['y'] + 20}
    refused = [ask('control.act', snapshot_id=snapshot(), action='drag', **middle, to_x=middle['x'], to_y=bounds['height']),
               ask('control.act', snapshot_id=snapshot(), action='key', key='f4', modifiers=['alt']),
               ask('control.act', snapshot_id=snapshot(), action='key', key='r', modifiers=['cmd']),
               ask('control.act', snapshot_id=snapshot(), action='key', key='a', modifiers=['ctrl', 'ctrl']),
               ask('control.act', snapshot_id=snapshot(), action='insert_text', text='')]
    checks.expect([code(g) for g in refused] == ['invalid_point', 'action_refused', 'action_refused', 'invalid_key', 'invalid_text'],
                  'desktop control.act refuses a drag that ends outside the window, alt+f4, the Windows key, a modifier '
                  'twice and an empty insert_text', f'answers {refused!r:.600}')
    # Observed before: with the password edit focused control.observe answers secure_input.
    taken = [snapshot(), snapshot()]
    window.focus_control(PASSWORD_ID)
    time.sleep(0.2)
    secret = [ask('control.act', snapshot_id=taken[0], action='key', key='return'),
              ask('control.act', snapshot_id=taken[1], action='insert_text', text='typed')]
    window.focus_control(EDIT_ID)
    checks.expect([code(g) for g in secret] == ['secure_element', 'secure_element'],
                  'desktop control.act key and insert_text with the password edit focused are secure_element',
                  f'answers {secret!r:.300}')
    # Observed before: the other app's window answers no message, so with it in front control.observe refuses.
    before = snapshot()
    with other_app_in_front(LOCKED_APP) as other:
        behind = ask('control.act', snapshot_id=before, action='key', key='return')
    took = window.focus_first()
    window.focus_control(EDIT_ID)
    checks.expect(other and took and code(behind) == 'foreground_required',
                  'desktop control.act key with another app in front that locks the foreground is foreground_required',
                  f'other app in front {other}, test window back in front {took}, answer {behind!r:.300}')
    result = (ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {})
    r = physical_rect(window.send)
    send = next((e for e in result.get('elements', []) if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})
    window.bounce = window.edit
    try:
        bounced = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='key', key='return',
                      element_id=send.get('element_id', 'e-missing'))
    finally:
        window.bounce = None
        window.focus_control(EDIT_ID)
    checks.expect(code(bounced) == 'action_refused',
                  'desktop control.act key on a button that hands the focus on is action_refused',
                  f'answer {bounced!r:.300}')
    window.secret_in_send(True)
    window.bounce = window.secret
    try:
        result = (ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {})
        send = next((e for e in result.get('elements', []) if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})
        guarded = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='key', key='a',
                      element_id=send.get('element_id', 'e-missing'))
    finally:
        window.bounce = None
        window.secret_in_send(False)
        window.focus_control(EDIT_ID)
    checks.expect(code(guarded) == 'secure_element',
                  'desktop control.act key on a button that hands the focus on to a password edit inside it is '
                  'secure_element', f'answer {guarded!r:.300}')
    result = (ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {})
    send = next((e for e in result.get('elements', []) if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})
    window.slow_focus = 2
    try:
        slow = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='key', key='a',
                   element_id=send.get('element_id', 'e-missing'))
        time.sleep(2.5)  # past the sleep: a key that still went out has been recorded
        late = sent(0)
    finally:
        window.slow_focus = 0
        window.focus_control(EDIT_ID)
    checks.expect(code(slow) == 'timeout' and late == [],
                  'desktop control.act key whose element takes the focus after the act timed out sends nothing',
                  f'answer {slow!r:.300}, records {late!r:.300}')
    window.focus_control(0)
    time.sleep(0.2)
    result = (ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {})
    r = physical_rect(window.edit)
    edit = next((e for e in result.get('elements', []) if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})
    got = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='key', key='right',
              element_id=edit.get('element_id', 'e-missing'))
    arrow = keys(sent(2))
    window.focus_control(EDIT_ID)
    print(f'note: desktop control.observe with no control focused: focused {result.get("focused")!r}', flush=True)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and [(k[0], k[2]) if k else k for k in arrow] == [(0x27, 1), (0x27, 3)],
                  'desktop control.act key on the edit with no control focused gives it the focus and sends the key',
                  f'answer {got!r:.300}, records {arrow!r:.300}')
    with other_app_in_front(PUMPING_APP) as other:
        got = ask('control.act', snapshot_id=snapshot(), action='key', key='right')
        front = user32().GetForegroundWindow() == window.hwnd
    arrow = keys(sent(2))
    window.focus_first()
    window.focus_control(EDIT_ID)
    checks.expect(other and front and got.get('result') == {'effect': 'unverifiable'} and len(arrow) == 2,
                  'desktop control.act key with another app in front brings the test window to the front and sends it',
                  f'other app in front {other}, test window in front {front}, answer {got!r:.300}, records {arrow!r:.300}')

    secondary = [0x0002, 0x0004] if buttons == [0x0008, 0x0010] else [0x0008, 0x0010]
    got = ask('control.act', snapshot_id=snapshot(), action='right_click', **middle)
    right = sent(3)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(right) == 3 and moved(right[0])
                  and [c[0] if isinstance(c, tuple) else c for c in right[1:]] == secondary,
                  'desktop control.act right_click records a move to the point and the secondary button',
                  f'answer {got!r:.300}, records {right!r:.400}')
    got = ask('control.act', snapshot_id=snapshot(), action='double_click', **middle)
    double = sent(5)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(double) == 5 and moved(double[0])
                  and [c[0] if isinstance(c, tuple) else c for c in double[1:]] == buttons * 2,
                  'desktop control.act double_click records a move to the point and the primary button twice',
                  f'answer {got!r:.300}, records {double!r:.400}')
    steps = SPEC['ops']['control.act']['limits']['drag_steps']
    started = time.monotonic()
    got = ask('control.act', snapshot_id=snapshot(), action='drag', **middle, **end)
    took = time.monotonic() - started
    drag = sent(steps + 3)
    to = (bounds['x'] + end['to_x'], bounds['y'] + end['to_y'])
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(drag) == steps + 3 and moved(drag[0])
                  and [c[0] if isinstance(c, tuple) else c for c in (drag[1], drag[-1])] == buttons
                  and all(moved(c, to) if k == steps else isinstance(c, tuple) and c[0] == 0x0001 | 0x8000 | 0x4000
                          for k, c in enumerate(drag[2:-1], 1))
                  and took >= SPEC['ops']['control.act']['limits']['drag_ms'] / 1000 * 0.8,
                  'desktop control.act drag records the primary button down at the point, moves in steps to the end and '
                  'up there, over drag_ms', f'answer {got!r:.300}, {took:.3f} s, records {drag!r:.600}')
    got = ask('control.act', snapshot_id=snapshot(), action='key', key='a', modifiers=['ctrl', 'shift'])
    combo = keys(sent(6))
    vk_a, ctrl, shift = 0x41, 0x11, 0x10
    checks.expect(got.get('result') == {'effect': 'unverifiable'}
                  and [(k[0], k[2]) if k else k for k in combo] == [(ctrl, 0), (shift, 0), (vk_a, 0), (vk_a, 2), (shift, 2), (ctrl, 2)],
                  'desktop control.act key ctrl+shift+a records the modifiers down, the key down and up, the modifiers up',
                  f'answer {got!r:.300}, records {combo!r:.400}')
    got = ask('control.act', snapshot_id=snapshot(), action='key', key='right')
    arrow = keys(sent(2))
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and [(k[0], k[2]) if k else k for k in arrow] == [(0x27, 1), (0x27, 3)],
                  'desktop control.act key right records an extended key', f'answer {got!r:.300}, records {arrow!r:.300}')
    result = (ask('control.observe', pid=os.getpid(), window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {})
    r = physical_rect(window.button)
    button = next((e for e in result.get('elements', []) if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})
    got = ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='insert_text', text='h\u00e9',
              element_id=button.get('element_id', 'e-missing'))
    typed = keys(sent(4))
    window.focus_control(EDIT_ID)
    checks.expect(got.get('result') == {'effect': 'unverifiable'}
                  and typed == [(0, ord('h'), 4), (0, ord('h'), 6), (0, 0xe9, 4), (0, 0xe9, 6)],
                  'desktop control.act insert_text into a control without a text value types it as KEYEVENTF_UNICODE units',
                  f'answer {got!r:.300}, records {typed!r:.300}')


@contextlib.contextmanager
def other_desktop():
    """A desktop of the replay's own made the input desktop for the block, as a UAC prompt's secure desktop is; yields
    whether it is. The default desktop takes input again after the block."""
    from ctypes import wintypes
    user = ctypes.WinDLL('user32', use_last_error=True)
    user.CreateDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
                                    ctypes.c_void_p]
    user.CreateDesktopW.restype = user.OpenDesktopW.restype = wintypes.HANDLE
    user.OpenDesktopW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user.SwitchDesktop.argtypes = user.CloseDesktop.argtypes = [wintypes.HANDLE]
    default = user.OpenDesktopW('Default', 0, False, 0x0100)  # DESKTOP_SWITCHDESKTOP
    desk = user.CreateDesktopW('C12ReplayDesk', None, None, 0, 0x10000000, None) if default else None  # GENERIC_ALL
    switched = bool(desk) and bool(user.SwitchDesktop(desk))
    try:
        yield switched
    finally:
        back = not switched
        for _ in range(20 if switched else 0):
            back = bool(user.SwitchDesktop(default))
            if back:
                break
            time.sleep(0.1)
        if not back:
            print(f'note: the default desktop did not take input back (error {ctypes.get_last_error()})', flush=True)
        for handle in (desk, default):
            if handle:
                user.CloseDesktop(handle)


def desktop_input_safety(exe, checks, window, ask, code, snapshot, sent, keys, bounds):
    """control.act's refusals of typed line breaks and of input Windows would not deliver, on the test window in front,
    recorded (see the module docstring); the refusals record nothing."""
    me = os.getpid()
    middle = {'x': bounds['width'] // 2, 'y': bounds['height'] // 2}

    def element(result, hwnd):
        r = physical_rect(hwnd)
        return next((e for e in result.get('elements', [])
                     if e.get('bounds') == dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])), {})

    def at(hwnd, dx=None):
        """A point of hwnd in the window: its middle, or dx from its left edge."""
        r = physical_rect(hwnd)
        return {'x': r['x'] - bounds['x'] + (r['width'] // 2 if dx is None else dx),
                'y': r['y'] - bounds['y'] + r['height'] // 2}

    def observe_button(helper=None, n=2):
        params = {'pid': me, 'window_id': window.hwnd, 'lifetime_ms': LIFETIME_MS}
        got = (helper.request({'v': PROTOCOL, 'id': n, 'op': 'control.observe', 'params': params}) or {}) if helper \
            else ask('control.observe', **params)
        result = got.get('result') or {}
        return result.get('snapshot_id', 'o-missing'), element(result, window.button).get('element_id', 'e-missing')

    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.2)
    snap, button = observe_button()
    got = ask('control.act', snapshot_id=snap, action='insert_text', text='a\r\nb\nc', element_id=button)
    typed = keys(sent(10))
    window.focus_control(EDIT_ID)
    checks.expect(code(got) == 'action_refused' and not any(typed),
                  'desktop control.act insert_text of lines into a control without a text value is refused, no Enter typed',
                  f'answer {got!r:.300}, records {typed!r:.400}')

    from ctypes import wintypes
    user = ctypes.WinDLL('user32', use_last_error=True)
    user.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
    user.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
    combo = {'key': 'f9', 'modifiers': ['ctrl', 'alt', 'shift']}  # TAKEN_COMBO
    held = user.RegisterHotKey(None, TAKEN_ID, 0x4007, 0x78)  # MOD_ALT | MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT, VK_F9
    try:
        taken = ask('control.act', snapshot_id=snapshot(), action='key', **combo)
        refused = sent(0)
    finally:
        if held:
            user.UnregisterHotKey(None, TAKEN_ID)
    free = ask('control.act', snapshot_id=snapshot(), action='key', **combo)
    freed = keys(sent(8))
    if not held:
        checks.skip(f'the replay cannot hold {TAKEN_COMBO} (error {ctypes.get_last_error()}); own_shortcut of a held '
                    'hot key is unchecked')
    else:
        checks.expect(code(taken) == 'own_shortcut' and refused == [] and free.get('result') == {'effect': 'unverifiable'}
                      and len(freed) == 8,
                      f'desktop control.act key {TAKEN_COMBO} while another program holds it as a hot key is own_shortcut; '
                      'once it is free it is sent', f'answers {taken!r:.300}, {free!r:.200}, records {refused!r:.200}')
    combo = {'key': 'f8', 'modifiers': ['ctrl', 'shift']}
    registered = ask('ptt.register', combo='control+shift+f8')
    ptt = ask('control.act', snapshot_id=snapshot(), action='key', **combo)
    refused = sent(0)
    unregistered = ask('ptt.unregister')
    free = ask('control.act', snapshot_id=snapshot(), action='key', **combo)
    freed = keys(sent(6))
    checks.expect(registered.get('result') == {'registered': True} and code(ptt) == 'own_shortcut' and refused == []
                  and unregistered.get('result') == {'unregistered': True}
                  and free.get('result') == {'effect': 'unverifiable'} and len(freed) == 6,
                  'desktop control.act key of the push-to-talk combo is own_shortcut; once it is unregistered it is sent',
                  f'answers {registered!r:.200}, {ptt!r:.300}, {free!r:.200}, records {refused!r:.200}')

    routing = ctypes.c_uint(0)
    user32().SystemParametersInfoW(0x201C, 0, ctypes.byref(routing), 0)  # SPI_GETMOUSEWHEELROUTING
    to_focus = routing.value != 2  # MOUSEWHEEL_ROUTING_MOUSE_POS: the window under the pointer takes the wheel
    print(f'note: Windows routes the wheel to {"the keyboard focus" if to_focus else "the window under the pointer"} '
          f'(SPI_GETMOUSEWHEELROUTING {routing.value})', flush=True)
    window.focus_control(EDIT_ID)
    got = ask('control.act', snapshot_id=snapshot(), action='scroll', delta_y=-80, **at(window.check))
    scroll, focus = sent(2), window.keyboard_focus()
    window.focus_control(EDIT_ID)
    checks.expect(got.get('result') == {'effect': 'unverifiable'} and len(scroll) == 2
                  and focus == (window.check if to_focus else window.edit),
                  'desktop control.act scroll over the check box, the edit focused: where Windows routes the wheel to the '
                  'focus the check box takes it first, else it stays on the edit',
                  f'answer {got!r:.300}, records {scroll!r:.300}, focus {focus}, check box {window.check}, '
                  f'edit {window.edit}')
    window.bounce = window.edit
    try:
        bounced = ask('control.act', snapshot_id=snapshot(), action='scroll', delta_y=-80,
                      **at(window.send, physical_rect(window.send)['width'] - 12))
        scroll = sent(0 if to_focus else 2)
    finally:
        window.bounce = None
        window.focus_control(EDIT_ID)
    checks.expect(code(bounced) == 'wheel_route' and scroll == [] if to_focus
                  else bounced.get('result') == {'effect': 'unverifiable'} and len(scroll) == 2,
                  'desktop control.act scroll over the Send button, which hands the focus on: wheel_route where Windows '
                  'routes the wheel to the focus, else sent', f'answer {bounced!r:.300}, records {scroll!r:.300}')

    taken = [snapshot(), snapshot()]
    with other_desktop() as switched:
        hidden = [ask('control.act', snapshot_id=taken[0], action='click', **middle),
                  ask('control.act', snapshot_id=taken[1], action='key', key='right')]
    window.focus_first()
    window.focus_control(EDIT_ID)
    if not switched:
        checks.skip(f'no other desktop could take input (error {ctypes.get_last_error()}); desktop_unavailable is '
                    'unchecked')
    else:
        refused = sent(0)
        checks.expect([code(g) for g in hidden] == ['desktop_unavailable'] * 2 and refused == [],
                      'desktop control.act click and key while another desktop takes input are desktop_unavailable',
                      f'answers {hidden!r:.400}, records {refused!r:.200}')

    # The helper at the Low integrity level: the test window's process is above it.
    low = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='1'),
                 args=[sys.executable, '-I', '-c', LOW_IL, str(exe)])
    low.request(HELLO)
    snap, _ = observe_button(low)
    above = [low.request({'v': PROTOCOL, 'id': n, 'op': 'control.act', 'params': params}) or {}
             for n, params in ((3, dict(snapshot_id=snap, action='click', **middle)),
                               (4, dict(snapshot_id=snap, action='key', key='right')))]
    print(f'note: the low-integrity helper\'s snapshot {snap!r}, stderr {low.stderr!r:.300}', flush=True)
    checks.expect([code(g) for g in above] == ['elevated_window'] * 2
                  and not any(b'recorded input' in line for line in low.stderr),
                  'desktop control.act click and key from a helper below the target\'s integrity level are '
                  'elevated_window', f'answers {above!r:.400}')
    finish(low, checks, 'desktop low-integrity helper session')

    layouts = ctypes.WinDLL('user32')
    layouts.GetKeyboardLayoutList.argtypes = [ctypes.c_int, ctypes.c_void_p]
    listed = (ctypes.c_void_p * max(1, layouts.GetKeyboardLayoutList(0, None)))()
    layouts.GetKeyboardLayoutList(len(listed), listed)
    before = window.layout()
    other = next((l for l in listed if l and l != before), None)
    print(f'note: keyboard layouts {[hex(l or 0) for l in listed]}, the test window\'s {hex(before or 0)}', flush=True)
    if other is None:
        checks.skip('one keyboard layout only; layout_changed is unchecked')
        return
    # Typed groups recorded 60 ms apart: the layout changes after the first.
    gap = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='60'))
    gap.request(HELLO)
    window.focus_first()
    window.focus_control(EDIT_ID)
    snap, button = observe_button(gap)
    gap.send_request({'v': PROTOCOL, 'id': 3, 'op': 'control.act',
                      'params': {'snapshot_id': snap, 'action': 'insert_text', 'text': 'abcdefghij', 'element_id': button}})
    deadline = time.monotonic() + 3
    while not any(b'recorded input key' in line for line in gap.stderr) and time.monotonic() < deadline:
        time.sleep(0.01)
    window.switch_layout(other)
    try:
        got = gap.answers({3}, 6).get(3) or {}
    finally:
        window.switch_layout(before)
    window.focus_control(EDIT_ID)
    typed = [line for line in gap.stderr if b'recorded input key' in line]
    checks.expect(code(got) == 'layout_changed' and 2 <= len(typed) < 20 and len(typed) % 2 == 0
                  and window.layout() == before,
                  'desktop control.act insert_text stops at layout_changed once the keyboard layout in front changes',
                  f'answer {got!r:.300}, {len(typed)} records, layout back {hex(window.layout() or 0)}')
    finish(gap, checks, 'desktop layout session')


def select_and_insert(checks, ask, code, window, observe, element):
    """select and insert_text on the edit by UIA's text and value patterns, with the edit focused: by text and by start
    and length, read back as the edit's selection; a text the edit lacks, and the button, which has no text, refused;
    insert_text by element_id and at the focus replaces the selection, confirmed and read back."""
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.2)

    def act(name, **params):
        _, result = observe()
        edit, button = element(result, window.edit), element(result, window.button)
        target = {'edit': edit, 'button': button}.get(params.pop('on', 'edit'), {})
        if params.pop('at_focus', False) is False:
            params['element_id'] = target.get('element_id', 'e-missing')
        return ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action=name, **params)

    try:
        by_text = act('select', text='eggs')
        _, chosen = observe()
        by_range = act('select', start=0, length=3)
        _, first = observe()
        refused = [act('select', text='bread'), act('select', on='button', text=BUTTON_TEXT),
                   act('select', start=0, length=len(EDIT_TEXT) + 1)]
        window.set_edit_text('\U0001F95A ' + EDIT_TEXT)
        unpaired = window.edit_selection()
        after_pair = act('select', text='eggs')
        paired = window.edit_selection()
        window.set_edit_text(EDIT_TEXT)
        act('select', text='eggs')
        inserted = act('insert_text', text='tea')
        into = window.edit_text()
        act('select', text='milk')
        focused = act('insert_text', at_focus=True, text='jam')
        at_focus = window.edit_text()
    finally:
        window.set_edit_text(EDIT_TEXT)
        window.focus_control(EDIT_ID)
    checks.expect(by_text.get('result') == {'effect': 'confirmed'} and chosen.get('selected_text') == 'eggs'
                  and by_range.get('result') == {'effect': 'confirmed'} and first.get('selected_text') == 'C12',
                  'desktop control.act select by text and by start and length is confirmed and is the edit\'s selection',
                  f'answers {by_text!r:.200}, {by_range!r:.200}, selections {chosen.get("selected_text")!a}, '
                  f'{first.get("selected_text")!a}')
    checks.expect([code(g) for g in refused] == ['invalid_range', 'unsupported_action', 'invalid_range'],
                  'desktop control.act select of a text the edit lacks or past its end is invalid_range, on the button '
                  'unsupported_action', f'answers {refused!r:.400}')
    start = 3 + EDIT_TEXT.index('eggs')  # the pair and a space
    checks.expect(paired == (start, start + 4) if after_pair.get('result') == {'effect': 'confirmed'}
                  else code(after_pair) == 'unsupported_action' and paired == unpaired,
                  'desktop control.act select after a surrogate pair selects that text or refuses',
                  f'answer {after_pair!r:.200}, selection {unpaired} before, {paired} after')
    checks.expect(inserted.get('result') == {'effect': 'confirmed'} and into == EDIT_TEXT.replace('eggs', 'tea')
                  and focused.get('result') == {'effect': 'confirmed'}
                  and at_focus == EDIT_TEXT.replace('eggs', 'tea').replace('milk', 'jam'),
                  'desktop control.act insert_text replaces the edit\'s selection by its value, by element_id and at the focus',
                  f'answers {inserted!r:.200}, {focused!r:.200}, texts {into!a}, {at_focus!a}')


def cancelled_act(helper, ids, params, delay, window=None):
    """control.act with params and a cancel of it delay seconds later, or with window as soon as the test window's
    thread sleeps in a change of the edit's text (window.asleep), at most delay seconds later: (cancel's cancelled, the
    act's answer)."""
    act, stop = next(ids), next(ids)
    helper.send_request({'v': PROTOCOL, 'id': act, 'op': 'control.act', 'params': params})
    deadline = time.monotonic() + delay
    while (window is None or not window.asleep) and time.monotonic() < deadline:
        time.sleep(0.01)
    helper.send_request({'v': PROTOCOL, 'id': stop, 'op': 'cancel', 'params': {'target': act}})
    got = helper.answers({act, stop}, 6)
    return (got.get(stop) or {}).get('result', {}).get('cancelled'), got.get(act) or {}


def cancel_act(helper, checks, ids, window, observe, element):
    """A cancel on each side of control.act's commit point. Before it: the test window's thread
    sleeps, so the press's reads wait, and the cancel comes first; the act answers cancelled and the press never
    reaches the window, not even once the thread wakes. After it: the edit's change of text sleeps inside the
    SetValue that went out; cancel answers false and the act answers its real effect, with the new text in the edit."""
    _, result = observe()
    button = element(result, window.button)
    before = window.clicks
    window.hang(0.7)
    cancelled, got = cancelled_act(helper, ids, {'snapshot_id': result.get('snapshot_id', 'o-missing'),
                                                 'action': 'press', 'element_id': button.get('element_id', 'e-missing')},
                                   0.2)
    helper.wait_event(lambda e: False, 1.5)  # past the sleep: a press that still went out has arrived
    checks.expect(cancelled is True and got.get('error', {}).get('code') == 'cancelled' and window.clicks == before,
                  'desktop control.act cancelled before its commit point answers cancelled and never presses',
                  f'cancelled {cancelled}, answer {got!r:.200}, clicks {before} -> {window.clicks}')
    _, result = observe()
    button = element(result, window.button)
    with other_app_in_front(PUMPING_APP) as other:
        window.hang(0.7)
        cancelled, got = cancelled_act(helper, ids, {'snapshot_id': result.get('snapshot_id', 'o-missing'),
                                                     'action': 'press', 'element_id': button.get('element_id', 'e-missing')},
                                       0.2)
        helper.wait_event(lambda e: False, 2)  # past the sleep and the second a retry waits for the window to come forward
        front = user32().GetForegroundWindow() == window.hwnd
    window.focus_first()
    window.focus_control(EDIT_ID)
    checks.expect(other and cancelled is True and got.get('error', {}).get('code') == 'cancelled' and not front
                  and window.clicks == before,
                  'desktop control.act cancelled while its window is behind another app never brings it to the front',
                  f'other app in front {other}, cancelled {cancelled}, answer {got!r:.200}, test window in front {front}, '
                  f'clicks {before} -> {window.clicks}')
    _, result = observe()
    edit = element(result, window.edit)
    later = EDIT_TEXT + ' and tea'
    window.slow_change = 0.7
    params = {'snapshot_id': result.get('snapshot_id', 'o-missing'), 'action': 'set_value',
              'element_id': edit.get('element_id', 'e-missing'), 'text': later}
    try:
        cancelled, got = cancelled_act(helper, ids, params, 0.25, window)
        deadline = time.monotonic() + 1  # the change's sleep over: the new text is in the edit
        while (window.asleep or window.edit_text() != later) and time.monotonic() < deadline:
            time.sleep(0.01)
        text = window.edit_text()
    finally:
        window.slow_change = 0
        window.set_edit_text(EDIT_TEXT)
    checks.expect(cancelled is False and (got.get('result') or {}).get('effect') in ('confirmed', 'unverifiable')
                  and text == later,
                  'desktop control.act cancelled after its commit point: cancel is false, the act answers its effect',
                  f'cancelled {cancelled}, answer {got!r:.200}, text {text!r}')


def desktop_combo(exe, checks, window):
    """set_value on the combo window's editable combo box with the focus on its button: the box takes the focus, and its
    owner, which takes the text only on CBN_EDITCHANGE, takes the new text, confirmed. While the box hands the focus on
    as it takes it: action_refused with the Mac helper's words, and neither text changes."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='1'))
    ids = iter(range(2, 1000))
    swift = (REPO / 'app/helpers/mac/Sources/HelperCore/Control.swift').read_text(encoding='utf-8')
    words = re.search(r'"(the combo box takes a value only with the keyboard focus[^"]*)"', swift)

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def set_value(text):
        """The observed combo box's element and the answer to set_value of text on it."""
        got = ask('control.observe', pid=os.getpid(), window_id=window.combo_window, lifetime_ms=LIFETIME_MS,
                  include_text=True)
        result = got.get('result') or {}
        box = next((e for e in result.get('elements', []) if e.get('role') == 'AXComboBox'), {})
        return box, ask('control.act', snapshot_id=result.get('snapshot_id', 'o-missing'), action='set_value',
                        element_id=box.get('element_id', 'e-missing'), text=text)

    helper.request(HELLO)
    window.show_combo(True)
    try:
        took = window.focus_combo_button()
        time.sleep(0.2)
        box, got = set_value(COMBO_NEW)
        time.sleep(0.2)
        text, adopted, codes = window.combo_text(), window.adopted, list(window.combo_codes)
        window.reset_combo()
        window.focus_combo_button()
        window.combo_bounce = True
        try:
            time.sleep(0.2)
            _, refused = set_value(COMBO_NEW)
            time.sleep(0.2)
            kept, kept_adopted = window.combo_text(), window.adopted
        finally:
            window.combo_bounce = False
    finally:
        window.reset_combo()
        window.show_combo(False)
    print(f'note: desktop control.act set_value on the combo box: {got!a:.200}, text {text!a}, owner took {adopted!a}, '
          f'notifications {codes}', flush=True)
    checks.expect(took and box.get('role') == 'AXComboBox' and got.get('result') == {'effect': 'confirmed'}
                  and text == COMBO_NEW and adopted == COMBO_NEW,
                  'desktop control.act set_value on an editable combo box reaches its owner, which acts on CBN_EDITCHANGE',
                  f'took the foreground {took}, box {box}, answer {got!a:.300}, text {text!a}, owner took {adopted!a}, '
                  f'notifications {codes}')
    checks.expect(words is not None and refused.get('error', {}).get('code') == 'action_refused'
                  and refused['error'].get('message') == words[1] and kept == COMBO_TEXT and kept_adopted == COMBO_TEXT,
                  'desktop control.act set_value on a combo box that does not keep the keyboard focus is action_refused '
                  'with the Mac helper\'s words, nothing changed',
                  f'answer {refused!a:.300}, text {kept!a}, owner took {kept_adopted!a}')
    finish(helper, checks, 'desktop combo session')


def desktop_crowd(exe, checks, window):
    """control.observe of the crowd window, over control.observe's budget (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()

    def observe(text=True):
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'control.observe',
                              'params': {'pid': me, 'window_id': window.crowd, 'lifetime_ms': LIFETIME_MS,
                                         'include_text': text}}) or {}
        return got, got.get('result') or {}

    def shown(result):
        """Each crowd button's line number by its index, the counts of the … N more lines, and whether every line
        is a numbered one in order or such a line."""
        buttons, gaps, numbered, plain = {}, [], 0, True
        for line in result.get('tree', '').split('\n'):
            more = re.fullmatch(r'\t+… (\d+) more', line)
            if more:
                gaps.append(int(more[1]))
                continue
            found = re.fullmatch(r'\t*(\d+) (.*)', line)
            plain = plain and found is not None and int(found[1]) == numbered
            numbered += 1
            button = re.fullmatch(rf'\t(\d+) button Crowd (\d{{3}}) (w*)', line)
            if button and len(button[3]) == TITLE_SCALARS - len('Crowd 000 '):
                buttons[int(button[2])] = button[1]
        return buttons, gaps, plain

    helper.request(HELLO)
    point, _ = under_cursor()
    window.show_crowd(True)
    try:
        if point:
            # The crowd window moved so that the cursor is over its button CROWD_POINTER, unless that puts part of it
            # off the screen, where its buttons would be off-screen ones.
            r, b = physical_rect(window.crowd), physical_rect(window.crowd_buttons[CROWD_POINTER])
            x, y = r['x'] + point[0] - b['x'] - b['width'] // 2, r['y'] + point[1] - b['y'] - b['height'] // 2
            vx, vy, vw, vh = virtual_screen()
            if vx <= x and vy <= y and x + r['width'] <= vx + vw and y + r['height'] <= vy + vh:
                place(window.crowd, x, y)
            else:
                print(f'note: the cursor at {point} is too near the screen\'s edge to put the crowd window under it',
                      flush=True)
        took = window.focus_crowd(CROWD_FOCUS)
        time.sleep(0.3)
        _, under = under_cursor()
        over = under == window.crowd
        got, result = observe()
        print(f'note: desktop control.observe of the crowd window, the cursor {"over" if over else "not over"} its '
              f'button {CROWD_POINTER}: {result.get("tree", "")!a:.1500}', flush=True)
        buttons, gaps, plain = shown(result)
        middle = set(buttons) & set(range(20, len(CROWD) - 5))
        checks.expect(got.get('ok') is True and result.get('truncated') is False and plain and gaps
                      and sum(gaps) == len(CROWD) - len(buttons) and set(range(18)) <= set(buttons)
                      and set(range(len(CROWD) - 3, len(CROWD))) <= set(buttons)
                      and middle <= {CROWD_FOCUS, CROWD_POINTER}
                      and len(result.get('tree', '')) <= OBSERVE_LIMITS['max_scalars'],
                      'desktop control.observe over its budget leaves out the middle of the long run as … N more lines, '
                      'not truncated', f'shown {sorted(buttons)}, gaps {gaps}, answer {got!a:.300}')
        checks.expect(took and CROWD_FOCUS in buttons and result.get('focused') == buttons[CROWD_FOCUS],
                      'desktop control.observe keeps the focused button in the run and names its line',
                      f'took the foreground {took}, focused {result.get("focused")!r}, shown {sorted(buttons)}')
        checks.expect(result.get('pointer', 'absent') == buttons.get(CROWD_POINTER) if over
                      else result.get('pointer', 'absent') is None,
                      'desktop control.observe keeps the button under the cursor in the run and names its line',
                      f'cursor over it {over}, pointer {result.get("pointer", "absent")!r}, shown {sorted(buttons)}')
        if point:
            place(window.second, point[0] - 20, point[1] - 20)
            time.sleep(0.2)
            _, under = under_cursor()
            got, covered = observe()
            window.cover(False)
            if not over or under != window.second:
                checks.skip('the cursor is not over the crowd window, or not over the second one put on it: '
                            'control.observe\'s pointer is only checked to be null')
            checks.expect(got.get('ok') is True and covered.get('pointer', 'absent') is None,
                          'desktop control.observe pointer is null with another window over the cursor',
                          f'answer {got!a:.300}')
        got, bare = observe(text=False)
        lines = bare.get('tree', '').split('\n')
        checks.expect(bare.get('truncated') is False and '…' not in bare.get('tree', '')
                      and sum(1 for line in lines if re.fullmatch(r'\t\d+ button', line)) == len(CROWD),
                      'desktop control.observe without include_text is within its budget and leaves out nothing',
                      f'answer {got!a:.300}')
    finally:
        window.show_crowd(False)
    finish(helper, checks, 'desktop crowd session')


def desktop_named(exe, checks, window):
    """The second test window's edit named NAMED_LABEL, whose IsPassword is false, read as a password control (see the
    module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    got = ask('windows.list', pid=me, include_titles=True)
    listed = (got.get('result') or {}).get('windows', [])
    bounds = next((w['bounds'] for w in listed if w['window_id'] == window.second), None)
    checks.expect(bounds is not None, 'desktop windows.list finds the second test window', f'answer {got!a:.300}')
    if bounds:
        user = ctypes.WinDLL('user32')
        user.SetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
        user.SetWindowTextW(window.second, RESET_TITLE)
        try:
            got = ask('ax.window_tree', pid=me, window_bounds=bounds)
        finally:
            user.SetWindowTextW(window.second, SECOND_TITLE)
        text = (got.get('result') or {}).get('text', '')
        checks.expect(text.startswith(f'0 window {RESET_TITLE}\n') and f' button {RESET_TEXT}\n' in text,
                      'desktop ax.window_tree keeps a window and a button whose names hold a keyword',
                      f'answer {got!a:.600}')
        got = ask('ax.window_tree', pid=me, window_bounds=bounds)
        result = got.get('result') or {}
        lines = result.get('text', '').split('\n')
        print(f'note: desktop ax.window_tree of the second test window: {lines!a:.600}', flush=True)
        checks.expect(result.get('matched') is True and result.get('secure') is True
                      and not any(re.fullmatch(rf'\t*\d+ text field\b.*', line) for line in lines),
                      'desktop ax.window_tree leaves out the keyword-named edit, secure',
                      f'answer {got!a:.600}')
        got = ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
        result = got.get('result') or {}
        checks.expect(result.get('matched') is True
                      and not any(n.get('role') == 'AXTextField' for n in result.get('nodes', [])),
                      'desktop ax.window_text leaves out the keyword-named edit', f'answer {got!a:.600}')
        got = ask('control.observe', pid=me, window_id=window.second, lifetime_ms=LIFETIME_MS, include_text=True)
        elements = (got.get('result') or {}).get('elements', [])
        checks.expect(got.get('ok') is True and not any(e.get('role') == 'AXTextField' for e in elements),
                      'desktop control.observe leaves out the keyword-named edit', f'answer {got!a:.600}')
    finish(helper, checks, 'desktop named-edit session')
    leaked = [line for line in helper.transcript if NAMED_TEXT in line]
    checks.expect(not leaked, 'desktop: no line of the named-edit session holds the edit\'s text', f'{len(leaked)} lines')


class WordsWindow(OwnWindow):
    """A window of plain edits (no ES_PASSWORD), each named by UIA after the label before it: WORD_FIELDS' labels and
    texts. Shown without activation until close."""

    def make(self, user):
        def proc(hwnd, msg, wparam, lparam):
            if msg == 0x0002:  # WM_DESTROY
                user.PostQuitMessage(0)
                return 0
            return user.DefWindowProcW(hwnd, msg, wparam, lparam)

        instance = self.register(user, 'C12ReplayWords', proc, 6)  # COLOR_WINDOW + 1
        r = CHROMIUM_RECT
        self.hwnd = user.CreateWindowExW(0, 'C12ReplayWords', 'C12 replay words window', 0x00CF0000, r['x'], r['y'],
                                         r['width'], r['height'], None, None, instance, None)
        edit = 0x40000000 | 0x10000000 | 0x00800000 | 0x00010000 | 0x0080  # as TestWindow's edit
        for k, (label, text) in enumerate(WORD_FIELDS):
            user.CreateWindowExW(0, 'STATIC', label, 0x40000000 | 0x10000000, 8, 8 + 32 * k, 80, 24, self.hwnd,
                                 200 + 2 * k, instance, None)
            user.CreateWindowExW(0, 'EDIT', text, edit, 96, 8 + 32 * k, 180, 24, self.hwnd, 201 + 2 * k, instance, None)
        user.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0040 | 0x0010 | 0x0004 | 0x0001 | 0x0002)


def desktop_words(exe, checks):
    """ops.json's whole secure words: an edit labelled PIN is a password control and left out, ones labelled Spin code
    and Shipping, which hold the word inside another, are read with their values."""
    shown = WordsWindow()
    helper = Helper(exe)
    try:
        helper.request(HELLO)
        time.sleep(0.3)  # painted
        listed = (helper.request({'v': PROTOCOL, 'id': 2, 'op': 'windows.list', 'params': {'pid': os.getpid()}})
                  or {}).get('result', {}).get('windows', [])
        bounds = next((w['bounds'] for w in listed if w['window_id'] == shown.hwnd), None)
        got = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'ax.window_text',
                              'params': {'pid': os.getpid(), 'level': 'window', 'window_bounds': bounds}}) or {}
        values = [n.get('value') for n in (got.get('result') or {}).get('nodes', []) if n.get('role') == 'AXTextField']
        print(f'note: desktop ax.window_text of the words window: text fields {values!a}', flush=True)
        checks.expect(bounds is not None and sorted(values, key=str) == sorted(t for _, t in WORD_FIELDS[1:]),
                      'desktop ax.window_text reads the edits labelled Spin code and Shipping and leaves out the one '
                      'labelled PIN', f'answer {got!a:.600}')
    finally:
        shown.close()
    finish(helper, checks, 'desktop words session')
    leaked = [line for line in helper.transcript if WORD_FIELDS[0][1] in line]
    checks.expect(not leaked, 'desktop: no line of the words session holds the PIN edit\'s text', f'{len(leaked)} lines')


class InnerWindow(OwnWindow):
    """A window with two password edits (ES_PASSWORD): one holds edit, a plain edit, the other static, a static text,
    both with INNER_TEXT, as a password control's inner text field holds the password; and button. focus(control) gives
    edit (with all of its text selected) or button the keyboard focus. Shown without activation until close."""

    def make(self, user):
        from ctypes import wintypes
        user.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user.SetFocus.argtypes = [wintypes.HWND]

        def proc(hwnd, msg, wparam, lparam):
            if msg == 0x0002 and hwnd == self.hwnd:  # WM_DESTROY
                user.PostQuitMessage(0)
                return 0
            if msg == WM_FOCUS_CONTROL and hwnd == self.hwnd:
                user.SetFocus(self.edit if wparam == INNER_EDIT_ID else self.button)
                user.SendMessageW(self.edit, 0x00B1, 0, -1)  # EM_SETSEL: all of it
                return 0
            return user.DefWindowProcW(hwnd, msg, wparam, lparam)

        instance = self.register(user, 'C12ReplayInner', proc, 6)  # COLOR_WINDOW + 1
        r = CHROMIUM_RECT
        self.hwnd = user.CreateWindowExW(0, 'C12ReplayInner', INNER_TITLE, 0x00CF0000, r['x'], r['y'], r['width'],
                                         r['height'], None, None, instance, None)
        edit = 0x40000000 | 0x10000000 | 0x00800000 | 0x00010000 | 0x0080  # as TestWindow's edit
        outer = user.CreateWindowExW(0, 'EDIT', 'x', edit | 0x0020, 8, 8, 280, 40, self.hwnd, None, instance, None)
        self.edit = user.CreateWindowExW(0, 'EDIT', INNER_TEXT, edit, 60, 6, 200, 24, outer, INNER_EDIT_ID, instance,
                                         None)
        holder = user.CreateWindowExW(0, 'EDIT', 'x', edit | 0x0020, 8, 56, 280, 40, self.hwnd, None, instance, None)
        self.static = user.CreateWindowExW(0, 'STATIC', INNER_TEXT, 0x40000000 | 0x10000000, 40, 6, 200, 24, holder,
                                           INNER_STATIC_ID, instance, None)
        self.button = user.CreateWindowExW(0, 'BUTTON', BUTTON_TEXT, 0x40000000 | 0x10000000 | 0x00010000, 8, 104,
                                           80, 24, self.hwnd, INNER_BUTTON_ID, instance, None)
        user.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0040 | 0x0010 | 0x0004 | 0x0001 | 0x0002)

    def focus(self, control):
        user32().SendMessageW(self.hwnd, WM_FOCUS_CONTROL, control, 0)


def desktop_inner(exe, checks):
    """A plain edit and a static text inside password edits (InnerWindow) are read as the password edit is: with the
    edit focused and all selected, ax.focused has no caret and check_selection nothing, ax.selected_text, ax.window_text
    at the focused level and ax.watch's element and focus ax.notification give none of its text, label or length,
    attention.sample with guard_focus answers secure_input and no focus_clear; a
    click on the static text gives an input.action whose target has no label; no line of either session holds
    INNER_TEXT."""
    shown = InnerWindow()
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def bare(element):
        return all(element.get(key) is None for key in ('label', 'value', 'value_length', 'selected_text'))

    clicker = None
    try:
        helper.request(HELLO)
        user = user32()
        user.SetForegroundWindow(shown.hwnd)
        shown.focus(INNER_EDIT_ID)
        time.sleep(0.3)
        checks.expect(user.GetForegroundWindow() == shown.hwnd, 'desktop inner: the inner window takes the foreground', '')
        got = ask('ax.focused', pid=me, check_selection=True)
        focus = (got.get('result') or {}).get('focus') or {}
        checks.expect(focus.get('role') == 'AXTextField' and focus.get('caret', 'absent') is None
                      and 'selection_empty' not in focus and 'caret_offset' not in focus,
                      'desktop ax.focused of an edit inside a password edit has no caret and no selection',
                      f'answer {got!a:.300}')
        got = ask('ax.selected_text', pid=me)
        checks.expect(got.get('result') == {'text': None}, 'desktop ax.selected_text of an edit inside a password edit '
                      'is null', f'answer {got!a:.300}')
        bounds = physical_rect(shown.hwnd)
        got = ask('ax.window_text', pid=me, level='focused', window_bounds=bounds)
        checks.expect(got.get('ok') is True and INNER_TEXT not in json.dumps(got),
                      'desktop ax.window_text at the focused level gives nothing of an edit inside a password edit',
                      f'answer {got!a:.300}')
        got = (ask('attention.sample', guard_focus=True, include_media=False).get('result') or {})
        checks.expect(got.get('secure_input') is True and got.get('focus_clear') is False,
                      'desktop attention.sample guard_focus with an edit inside a password edit focused is secure_input '
                      'and no focus_clear', f'answer {got!a:.300}')
        got = ask('ax.watch', pid=me, notifications=['focus'], read_selected_text=True, read_value=True,
                  watch_id='inner')
        element = (got.get('result') or {}).get('element') or {}
        checks.expect(element.get('role') == 'AXTextField' and bare(element),
                      'desktop ax.watch answers an edit inside a password edit without its value, label, length or '
                      'selection', f'element {element!a}')
        shown.focus(INNER_BUTTON_ID)
        time.sleep(0.3)
        shown.focus(INNER_EDIT_ID)
        event = helper.wait_event(lambda e: e['event'] == 'ax.notification' and e['data'].get('notification') == 'focus'
                                  and (e['data'].get('element') or {}).get('role') == 'AXTextField', 5)
        element = (event or {}).get('data', {}).get('element') or {}
        checks.expect(event is not None and bare(element), 'desktop ax.watch\'s focus ax.notification for an edit inside '
                      'a password edit has no value, label, length or selection', f'events {helper.events!a:.400}')
        ask('ax.watch', pid=None, notifications=[], watch_id='inner')
        static = physical_rect(shown.static)
        clicker = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_PROBE=f"{static['x'] + static['width'] // 2},"
                                                                         f"{static['y'] + static['height'] // 2}"))
        clicker.request(HELLO)
        for n, op in ((2, 'input.actions'), (3, 'input.watch')):
            clicker.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': {'enabled': True}})
        clicker.wait_event(lambda e: e['event'] == 'input.action' and e['data']['kind'] == 'click', 3)
        clicks = [e['data'] for e in clicker.events if e['event'] == 'input.action' and e['data']['kind'] == 'click']
        target = (clicks[0].get('target') or {}) if clicks else {}
        checks.expect(target.get('role') == 'AXStaticText' and bare(target),
                      'desktop input.action of a click on a static text inside a password edit has no label', clicks)
    finally:
        shown.close()
    finish(helper, checks, 'desktop inner session')
    if clicker:
        finish(clicker, checks, 'desktop inner click session')
    leaked = [line for line in helper.transcript + (clicker.transcript if clicker else []) if INNER_TEXT in line]
    checks.expect(not leaked, 'desktop: no line of the inner sessions holds the text inside the password edits',
                  f'{len(leaked)} lines')


def desktop_document(exe, checks, window):
    """The document window's RichEdit, a Document control, with DOC_TEXT, longer than ax.window_text's value_scalars
    (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()
    limits = SPEC['ops']['ax.window_text']['limits']

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    window.show_document(True)
    try:
        time.sleep(0.3)
        got = ask('windows.list', pid=me, include_titles=True)
        listed = (got.get('result') or {}).get('windows', [])
        bounds = next((w['bounds'] for w in listed if w['window_id'] == window.doc_window), None)
        checks.expect(bounds is not None, 'desktop windows.list finds the document window', f'answer {got!a:.300}')
        if bounds:
            got = ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
            result = got.get('result') or {}
            coverage = result.get('coverage') or {}
            areas = [n for n in result.get('nodes', []) if n.get('role') == 'AXTextArea']
            value = (areas[0].get('value') if areas else None) or ''
            print(f'note: desktop ax.window_text of the document window: {result.get("text", "")!a:.300}, '
                  f'coverage {coverage}', flush=True)
            checks.expect(result.get('matched') is True and DOC_HEAD + 'tea tea' in result.get('text', '')
                          and value.startswith(DOC_HEAD) and len(value) == limits['value_scalars'],
                          'desktop ax.window_text reads the RichEdit document\'s text, cut to value_scalars',
                          f'answer {got!a:.600}')
            checks.expect(coverage.get('status') == 'truncated' and 'char_budget' in coverage.get('reasons', []),
                          'desktop ax.window_text of a value longer than value_scalars is truncated with char_budget',
                          f'coverage {coverage}')
            got = ask('ax.window_tree', pid=me, window_bounds=bounds)
            result = got.get('result') or {}
            checks.expect(result.get('matched') is True and f', Value: {DOC_HEAD}tea' in result.get('text', ''),
                          'desktop ax.window_tree holds the RichEdit document\'s text',
                          f'answer {got!a:.600}')
            window.secret_in_document(True)
            try:
                time.sleep(0.3)
                text = ask('ax.window_text', pid=me, level='window', window_bounds=bounds)
                tree = ask('ax.window_tree', pid=me, window_bounds=bounds)
                coverage = (text.get('result') or {}).get('coverage') or {}
                print(f'note: desktop ax.window_tree of the document window with a password edit inside the document: '
                      f'{(tree.get("result") or {}).get("text", "")!a:.400}', flush=True)
                checks.expect(text.get('result') and tree.get('result') and DOC_HEAD not in json.dumps(text)
                              and DOC_HEAD not in json.dumps(tree),
                              'desktop ax.window_text and ax.window_tree read no text of a document that holds a password '
                              'edit', f'window_text {text!a:.400}, window_tree {tree!a:.400}')
                checks.expect('ax_unreadable_nodes_or_text' in coverage.get('reasons', [])
                              and coverage.get('status') == 'truncated'
                              and (tree.get('result') or {}).get('truncated') is True,
                              'desktop a document left unread gives ax_unreadable_nodes_or_text and a truncated tree',
                              f'coverage {coverage}, window_tree {tree!a:.300}')
            finally:
                window.secret_in_document(False)
            took = window.focus_document()
            time.sleep(0.3)
            got = ask('ax.window_text', pid=me, level='focused', window_bounds=bounds)
            result = got.get('result') or {}
            nodes = result.get('nodes') or [{}]
            selection = nodes[0].get('selection')
            room = limits['focused_max_scalars'] - len('\n'.join(result.get('text', '').split('\n')[:-1]) + '\nselected text: ')
            checks.expect(took and isinstance(selection, str) and selection.startswith(DOC_HEAD)
                          and len(selection) <= room and len(result.get('text', '')) <= limits['focused_max_scalars'],
                          'desktop ax.window_text at the focused level cuts the focused node\'s selection as its text',
                          f'took the foreground {took}, room {room}, selection {len(selection or "")} scalars, '
                          f'answer {got!a:.400}')
    finally:
        window.focus_first()
        window.show_document(False)
    finish(helper, checks, 'desktop document session')


def desktop_act_guards(exe, checks, window, target):
    """control.act on the test window while what it checked changes under it (see the module docstring), recorded with
    typed groups 60 ms apart."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_RECORD='60'))
    ids = iter(range(2, 1000))
    me, bounds = os.getpid(), target['bounds']
    middle = {'x': bounds['width'] // 2, 'y': bounds['height'] // 2}

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def code(got):
        return got.get('error', {}).get('code')

    def observed(hwnd):
        """A new snapshot's id and the element_id of hwnd's element in it."""
        result = ask('control.observe', pid=me, window_id=window.hwnd, lifetime_ms=LIFETIME_MS).get('result') or {}
        r = physical_rect(hwnd)
        want = dict(r, x=r['x'] - bounds['x'], y=r['y'] - bounds['y'])
        found = next((e for e in result.get('elements', []) if e.get('bounds') == want), {})
        return result.get('snapshot_id', 'o-missing'), found.get('element_id', 'e-missing')

    def records(start):
        return [line for line in helper.stderr[start:] if b'recorded input' in line]

    helper.request(HELLO)
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.2)
    snap, edit = observed(window.edit)
    with other_desktop() as switched:
        hidden = ask('control.act', snapshot_id=snap, action='set_value', element_id=edit, text=EDIT_TEXT + ' and tea')
        kept = window.edit_text()
    window.set_edit_text(EDIT_TEXT)
    window.focus_first()
    window.focus_control(EDIT_ID)
    if not switched:
        checks.skip(f'no other desktop could take input (error {ctypes.get_last_error()}); set_value under it is '
                    'unchecked')
    else:
        checks.expect(code(hidden) == 'desktop_unavailable' and kept == EDIT_TEXT,
                      'desktop control.act set_value while another desktop takes input is desktop_unavailable and '
                      'leaves the text', f'answer {hidden!r:.300}, text {kept!a}')

    snap, button = observed(window.button)
    start, act = len(helper.stderr), next(ids)
    helper.send_request({'v': PROTOCOL, 'id': act, 'op': 'control.act',
                         'params': {'snapshot_id': snap, 'action': 'insert_text', 'text': 'abcdefghij',
                                    'element_id': button}})
    deadline = time.monotonic() + 3
    while not records(start) and time.monotonic() < deadline:
        time.sleep(0.01)
    took = window.focus_second()
    got = helper.answers({act}, 6).get(act) or {}
    typed = records(start)
    window.focus_first()
    window.focus_control(EDIT_ID)
    count = re.search(r'(\d+) of 10 keys went out', got.get('error', {}).get('message', ''))
    checks.expect(took and code(got) == 'target_changed' and count is not None and 1 <= int(count[1]) < 10
                  and len(typed) == 2 * int(count[1]),
                  'desktop control.act insert_text stops at target_changed, with the keys that went out, once another '
                  'window comes to the front', f'second window in front {took}, answer {got!r:.300}, {len(typed)} records')

    snap, button = observed(window.button)
    start = len(helper.stderr)
    late = ask('control.act', snapshot_id=snap, action='insert_text', text='abcdefghij' * 6, element_id=button)
    time.sleep(0.2)  # stderr is read on its own thread
    typed = len(records(start))
    helper.wait_event(lambda e: False, 1)
    count = re.search(r'(\d+) of 60 keys went out', late.get('error', {}).get('message', ''))
    checks.expect(code(late) == 'timeout' and count is not None and typed == 2 * int(count[1])
                  and len(records(start)) == typed,
                  'desktop control.act insert_text of more keys than its time takes stops, and says how many went out',
                  f'answer {late!r:.300}, {typed} records at the answer, {len(records(start))} a second later')

    snap, _ = observed(window.edit)
    window.cover(True, topmost=True)
    try:
        time.sleep(0.2)
        start = len(helper.stderr)
        covered = ask('control.act', snapshot_id=snap, action='scroll', delta_y=-80, **middle)
        focus, sent = window.keyboard_focus(), records(start)
    finally:
        window.cover(False)
        window.focus_control(EDIT_ID)
    checks.expect(code(covered) == 'occluded_target' and focus == window.edit and sent == [],
                  'desktop control.act scroll at a point another window covered after the snapshot is occluded_target '
                  'and moves no focus', f'answer {covered!r:.300}, focus {focus}, edit {window.edit}, records {sent!r:.200}')

    routing = ctypes.c_uint(0)
    user32().SystemParametersInfoW(0x201C, 0, ctypes.byref(routing), 0)  # SPI_GETMOUSEWHEELROUTING
    if routing.value == 2:  # MOUSEWHEEL_ROUTING_MOUSE_POS: no focus moves for the wheel
        checks.skip('Windows routes the wheel to the window under the pointer; a cancelled scroll\'s focus is '
                    'unchecked')
    else:
        snap, _ = observed(window.edit)
        r = physical_rect(window.send)
        point = {'x': r['x'] - bounds['x'] + r['width'] - 12, 'y': r['y'] - bounds['y'] + r['height'] // 2}
        time.sleep(0.3)  # past the gap after the last action, which would hold the act up past the cancel
        window.slow_focus = 0.7
        try:
            cancelled, got = cancelled_act(helper, ids, dict(snapshot_id=snap, action='scroll', delta_y=-80, **point),
                                           0.2)
            helper.wait_event(lambda e: False, 1)  # past the sleep: a focus that still moved has moved
            focus = window.keyboard_focus()
        finally:
            window.slow_focus = 0
            window.focus_control(EDIT_ID)
        checks.expect(cancelled is True and code(got) == 'cancelled' and focus == window.edit
                      or cancelled is False and got.get('result') == {'effect': 'unverifiable'},
                      'desktop control.act scroll cancelled while the focus would move for the wheel leaves the focus '
                      'where it was, or went out', f'cancelled {cancelled}, answer {got!r:.300}, focus {focus}, '
                      f'edit {window.edit}, send {window.send}')
    finish(helper, checks, 'desktop act guards session')


def desktop_observe_image(exe, checks, window):
    """control.observe include_image of the combo window, which holds no password control, and of the document window
    with a password edit inside its RichEdit (see the module docstring)."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def observe(hwnd):
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'control.observe',
                              'params': {'pid': os.getpid(), 'window_id': hwnd, 'lifetime_ms': LIFETIME_MS,
                                         'include_text': True, 'include_image': True}}) or {}
        return got, got.get('result') or {}

    helper.request(HELLO)
    window.show_combo(True)
    try:
        time.sleep(0.3)
        got, plain = observe(window.combo_window)
    finally:
        window.show_combo(False)
    image = plain.get('image') or {}
    size = image_size(base64.b64decode(image.get('data', '')), 'png') if image.get('format') == 'png' else None
    checks.expect(plain.get('image_sensitive') is False and size is not None
                  and size == (image.get('width'), image.get('height')),
                  'desktop control.observe include_image of a window without a password field is a whole PNG',
                  f'answer {got!a:.300}')
    window.show_document(True)
    window.secret_in_document(True)
    try:
        time.sleep(0.3)
        got, secret = observe(window.doc_window)
    finally:
        window.secret_in_document(False)
        window.show_document(False)
    checks.expect(got.get('ok') is True and secret.get('image_sensitive') is True and 'image' not in secret,
                  'desktop control.observe include_image of a document that holds a password edit is image_sensitive, '
                  'with no image', f'answer {got!a:.300}')
    # A RichEdit named after a password, as an edit is: no password control by itself, whether its text may be set or not.
    for fixed in (False, True):
        window.show_document(True)
        window.label_document(True)
        window.fix_document(fixed)
        try:
            time.sleep(0.3)
            got, named = observe(window.doc_window)
        finally:
            window.fix_document(False)
            window.label_document(False)
            window.show_document(False)
        checks.expect(got.get('ok') is True and named.get('image_sensitive') is True
                      and DOC_HEAD not in json.dumps(named, ensure_ascii=False),
                      f'desktop control.observe gives no text of a {"read-only " if fixed else ""}RichEdit named {NAMED_LABEL}',
                      f'answer {got!a:.400}')
    finish(helper, checks, 'desktop observe image session')


def desktop_document_selection(exe, checks, window):
    """The reads of the RichEdit's selection, with it focused and all of its text selected, while it holds a password
    edit and once it holds none."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    me = os.getpid()

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def reads():
        listed = ask('windows.list', pid=me)
        bounds = next((w['bounds'] for w in (listed.get('result') or {}).get('windows', [])
                       if w['window_id'] == window.doc_window), None)
        if not bounds:
            return {}
        return {'window': ask('ax.window_text', pid=me, level='window', window_bounds=bounds),
                'focused': ask('ax.window_text', pid=me, level='focused', window_bounds=bounds),
                'selected': ask('ax.selected_text', pid=me), 'focus': ask('ax.focused', pid=me, check_selection=True),
                'observe': ask('control.observe', pid=me, window_id=window.doc_window, lifetime_ms=LIFETIME_MS,
                               include_text=True)}

    def document_value(got):
        """control.read of the RichEdit in got's observation; the error's code when refused."""
        seen = got.get('observe', {}).get('result') or {}
        doc = next((e['element_id'] for e in seen.get('elements', []) if e['role'] == 'AXTextArea'), 'e-missing')
        answer = ask('control.read', snapshot_id=seen.get('snapshot_id', 'o-missing'), element_id=doc)
        return (answer.get('result') or {'value': (answer.get('error') or {}).get('code')})['value']

    def selections(got):
        """What each read says of the selection, null when it answers without one; the read's error code when refused."""
        def of(name, find):
            answer = got.get(name) or {}
            return find(answer.get('result') or {}) if answer.get('ok') is True else (answer.get('error') or {}).get('code')

        def node(result):
            return next((n['selection'] for n in result.get('nodes', []) if n.get('selection') is not None), None)
        return {'window': of('window', node), 'focused': of('focused', node),
                'selected': of('selected', lambda r: r.get('text')),
                'focus': of('focus', lambda r: (r.get('focus') or {'selection_empty': 'no focus'}).get('selection_empty')),
                'observe': of('observe', lambda r: r.get('selected_text'))}

    helper.request(HELLO)
    window.show_document(True)
    window.secret_in_document(True)
    try:
        took = window.focus_document()
        time.sleep(0.3)
        secret = reads()
        secret_value = document_value(secret)
        watched = ask('ax.watch', pid=me, notifications=['focus'], read_selected_text=True, read_value=True)
        ask('ax.watch', pid=None, notifications=[])
        window.secret_in_document(False)
        time.sleep(0.3)
        plain = reads()
        plain_value = document_value(plain)
    finally:
        window.secret_in_document(False)
        window.focus_first()
        window.show_document(False)
    held, shown = selections(secret), selections(plain)
    element = (watched.get('result') or {}).get('element') or {}
    checks.expect(took and secret and set(held.values()) == {None} and element.get('role') == 'AXTextArea'
                  and element.get('selected_text') is None and element.get('value', 'absent') is None,
                  'desktop no read gives the selection of a focused document that holds a password edit, nor ax.watch its text',
                  f'took the foreground {took}, selections {held!a:.600}, ax.watch element {element!a:.300}')
    checks.expect(secret_value is None and (plain_value or '').startswith(DOC_HEAD),
                  'desktop control.read gives a document\'s text, but not of one that holds a password edit',
                  f'with it {secret_value!a:.200}, without {plain_value!a:.200}')
    checks.expect(took and shown.pop('focus', None) is False
                  and all(isinstance(text, str) and text.startswith(DOC_HEAD) for text in shown.values()),
                  'desktop every read gives the selection of a focused document without a password edit',
                  f'took the foreground {took}, selections {shown!a:.600}, ax.focused {plain.get("focus")!a:.300}')
    finish(helper, checks, 'desktop document selection session')


def desktop_held_keys(exe, checks, window):
    """input.actions and the push-to-talk key over keyboard steps (AC_HELPER_INPUT_PROBE) in which a key's release never
    comes, as when it goes to the lock screen or a UAC prompt; no key is really down. Return alone, a submit, shows
    that a key pressed there is seen."""
    took = window.focus_first()
    window.focus_control(EDIT_ID)

    def play(steps, count, combo=None):
        """The input.action events of steps as kind and keys, and the ptt events, once count of them came, and those
        within a second after."""
        helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_PROBE=steps))
        ids = iter(range(2, 100))

        def ask(op, **params):
            return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

        def seen():
            return [e['event'] if e['event'].startswith('ptt.') else f"{e['data']['kind']} {e['data'].get('keys')}"
                    for e in helper.events if e['event'] == 'input.action' or e['event'].startswith('ptt.')]

        helper.request(HELLO)
        answers = [ask('input.actions', enabled=True)] + ([ask('ptt.register', combo=combo)] if combo else [])
        answers.append(ask('input.watch', enabled=True))
        helper.wait_event(lambda e: len(seen()) >= count, 5)
        helper.wait_event(lambda e: False, 1)
        got = seen()
        for op in ('input.watch', 'input.actions'):
            ask(op, enabled=False)
        checks.expect(all(a.get('ok') is True for a in answers) and helper.exit_code() == 0,
                      f'desktop held keys {steps!r} session', f'answers {answers!r:.400}')
        problem = validate.check(helper.transcript, SPEC)
        checks.expect(problem is None, f'desktop held keys {steps!r} validate.check', problem)
        return got

    # Virtual keys: Return 13, Shift 16, Ctrl 17, Alt 18, A 65, left Windows 91, F10 121, right Alt 165.
    got = play('17 65 -65 13 -13', 1)
    checks.expect(took and got == ['submit return'], 'desktop input.action: a Ctrl whose release was lost makes no '
                  'shortcut of the keys typed after it', f'took the foreground {took}, events {got}')
    got = play('13 91 lock 76 -76 13 -13', 2)
    checks.expect(took and got == ['submit return'] * 2, 'desktop input.action: a session lock forgets the keys held at '
                  'it', f'took the foreground {took}, events {got}')
    got = play('17 18 16 121 -121 13 -13', 1, combo='control+option+shift+f10')
    checks.expect(took and got == ['submit return'], 'desktop ptt: modifiers whose releases were lost do not complete '
                  'the combo', f'took the foreground {took}, events {got}')
    # The second hold ends without a release or a lock, as under a UAC prompt.
    got = play('165 lock 165', 4, combo='right_option')
    checks.expect(got == ['ptt.down', 'ptt.up'] * 2, 'desktop ptt: a hold ends at a session lock, and once its key is no '
                  'longer down', f'events {got}')


def desktop_frame_window(exe, checks):
    """windows.list and attention.sample's front of a window with a Store app's frame class: the AUMID set on the window
    and its title, with no app window inside it, and the pid of its owner."""
    shown = ClassWindow(FRAME_CLASS, FRAME_TITLE, FRAME_APP)
    helper = Helper(exe)
    try:
        helper.request(HELLO)
        user = user32()
        user.SetForegroundWindow(shown.hwnd)
        deadline = time.monotonic() + 2
        while user.GetForegroundWindow() != shown.hwnd and time.monotonic() < deadline:
            time.sleep(0.05)
        took = user.GetForegroundWindow() == shown.hwnd
        listed = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'windows.list',
                                 'params': {'pid': os.getpid(), 'include_titles': True}}) or {}
        sample = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'attention.sample',
                                 'params': {'include_titles': True, 'include_media': False}}) or {}
    finally:
        shown.close()
    entry = next((w for w in (listed.get('result') or {}).get('windows', []) if w['window_id'] == shown.hwnd), {})
    front = (sample.get('result') or {}).get('front') or {}
    checks.expect((entry.get('app_id'), entry.get('app_name'), entry.get('pid')) == (FRAME_APP, FRAME_TITLE, os.getpid()),
                  'desktop windows.list names a Store app\'s frame by the window\'s own AUMID', f'window {entry!a:.400}')
    checks.expect(took and (front.get('app_id'), front.get('name'), front.get('pid'))
                  == (FRAME_APP, FRAME_TITLE, os.getpid())
                  and (front.get('window') or {}).get('app_id') == FRAME_APP,
                  'desktop attention.sample front names a Store app\'s frame by the window\'s own AUMID',
                  f'took the foreground {took}, front {front!a:.400}')
    finish(helper, checks, 'desktop frame window session')


def set_window_app_id(hwnd, app_id):
    """Sets the AUMID of a window of this process (PKEY_AppUserModel_ID) through SHGetPropertyStoreForWindow; None
    clears it, which Windows asks for before the window goes. On the window's thread, in a COM apartment."""
    from ctypes import wintypes

    class PropVariant(ctypes.Structure):
        _fields_ = [('vt', wintypes.USHORT), ('reserved', wintypes.USHORT * 3), ('text', wintypes.LPCWSTR),
                    ('rest', ctypes.c_void_p)]

    def guid(text):
        return (ctypes.c_byte * 16).from_buffer_copy(uuid.UUID(text).bytes_le)

    shell = ctypes.WinDLL('shell32')
    shell.SHGetPropertyStoreForWindow.argtypes = [wintypes.HWND, ctypes.c_void_p, ctypes.c_void_p]
    shell.SHGetPropertyStoreForWindow.restype = ctypes.HRESULT
    store = ctypes.c_void_p()
    shell.SHGetPropertyStoreForWindow(hwnd, guid('886d8eeb-8cf2-4446-8d02-cdba1dbdcf99'), ctypes.byref(store))
    table = ctypes.cast(ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
    key = (ctypes.c_byte * 20).from_buffer_copy(uuid.UUID('9f4c2855-9f79-4b39-a8d0-e1d42de1d5f3').bytes_le
                                                + struct.pack('<I', 5))
    value = PropVariant(vt=31, text=app_id) if app_id else PropVariant()  # VT_LPWSTR, or VT_EMPTY
    # IPropertyStore's SetValue and Release.
    ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(table[6])(
        store, key, ctypes.byref(value))
    ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(table[2])(store)


class ClassWindow(OwnWindow):
    """A plain top-level window of this process registered under another program's window class, shown without activation
    at CHROMIUM_RECT until close, with the AUMID app_id when given. Under Chromium's (Chrome_WidgetWin_1) a helper's first
    control.observe of it waits for Chromium's tree."""

    def __init__(self, class_name='Chrome_WidgetWin_1', title=CHROMIUM_TITLE, app_id=None):
        self.class_name, self.title, self.app_id = class_name, title, app_id
        super().__init__()

    def make(self, user):
        def proc(hwnd, msg, wparam, lparam):
            if msg == 0x0002:  # WM_DESTROY
                if self.app_id:
                    set_window_app_id(hwnd, None)
                user.PostQuitMessage(0)
                return 0
            return user.DefWindowProcW(hwnd, msg, wparam, lparam)

        instance = self.register(user, self.class_name, proc, 6)  # COLOR_WINDOW + 1
        r = CHROMIUM_RECT
        self.hwnd = user.CreateWindowExW(0, self.class_name, self.title, 0x00CF0000, r['x'], r['y'],
                                         r['width'], r['height'], None, None, instance, None)  # WS_OVERLAPPEDWINDOW
        if self.app_id:
            ctypes.windll.ole32.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
            set_window_app_id(self.hwnd, self.app_id)
        # SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE | SWP_NOMOVE, as TestWindow shows its window.
        user.SetWindowPos(self.hwnd, None, 0, 0, 0, 0, 0x0040 | 0x0010 | 0x0004 | 0x0001 | 0x0002)


def desktop_observe_refusals(exe, checks, window):
    """control.observe refuses as secure_input when the focus may be secret later on, as on macOS: the test window's
    password edit takes the focus while the observation of a Chromium-class window waits for its tree; and with
    AC_HELPER_UNREAD_PASSWORD, the replay's switch for a focused element whose IsPassword does not come back,
    attention.sample's secure_input is null and control.observe refuses."""
    shown = ClassWindow()
    helper = Helper(exe)
    try:
        helper.request(HELLO)
        window.focus_first()
        window.focus_control(EDIT_ID)
        time.sleep(0.3)
        helper.send_request({'v': PROTOCOL, 'id': 2, 'op': 'control.observe',
                             'params': {'pid': os.getpid(), 'window_id': shown.hwnd, 'lifetime_ms': LIFETIME_MS}})
        time.sleep(0.4)  # inside the wait for Chromium's tree, which takes a second
        window.focus_control(PASSWORD_ID)
        got = helper.answers({2}, 6).get(2) or {}
    finally:
        window.focus_control(EDIT_ID)
        shown.close()
    checks.expect(got.get('error', {}).get('code') == 'secure_input',
                  'desktop control.observe whose wait for a Chromium tree ends with a password edit focused answers '
                  'secure_input', f'answer {got!a:.300}')
    finish(helper, checks, 'desktop observe refusals session')
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_UNREAD_PASSWORD='1'))
    helper.request(HELLO)
    window.focus_first()
    window.focus_control(EDIT_ID)
    time.sleep(0.3)
    sample = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'attention.sample',
                             'params': {'signals_only': True, 'include_media': False}}) or {}
    got = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'control.observe',
                          'params': {'pid': os.getpid(), 'window_id': window.hwnd, 'lifetime_ms': LIFETIME_MS}}) or {}
    checks.expect((sample.get('result') or {}).get('secure_input', 'absent') is None
                  and got.get('error', {}).get('code') == 'secure_input',
                  'desktop: with the focused edit\'s IsPassword unread attention.sample\'s secure_input is null and '
                  'control.observe answers secure_input', f'sample {sample!a:.300}, observe {got!a:.200}')
    finish(helper, checks, 'desktop unread IsPassword session')


def desktop_observe_moved(exe, checks):
    """A fresh helper's control.observe of a window of Chromium's class, moved while the observation waits for
    Chromium's tree: it answers the window at its new bounds."""
    shown = ClassWindow()
    helper = Helper(exe)
    try:
        helper.request(HELLO)
        time.sleep(0.3)
        listed = (helper.request({'v': PROTOCOL, 'id': 2, 'op': 'windows.list', 'params': {'pid': os.getpid()}})
                  or {}).get('result') or {}
        before = next((w['bounds'] for w in listed.get('windows', []) if w['window_id'] == shown.hwnd), None)
        helper.send_request({'v': PROTOCOL, 'id': 3, 'op': 'control.observe',
                             'params': {'pid': os.getpid(), 'window_id': shown.hwnd, 'lifetime_ms': LIFETIME_MS}})
        time.sleep(0.4)  # inside the wait for Chromium's tree, which takes a second
        r = physical_rect(shown.hwnd)
        place(shown.hwnd, r['x'] + 40, r['y'] + 30)
        got = helper.answers({3}, 6).get(3) or {}
    finally:
        shown.close()
    moved = before and dict(before, x=before['x'] + 40, y=before['y'] + 30)
    checks.expect(before is not None and got.get('ok') is True
                  and ((got.get('result') or {}).get('target') or {}).get('bounds') == moved,
                  'desktop control.observe of a Chromium window moved while its tree settles answers its new bounds',
                  f'bounds before {before}, answer {got!a:.400}')
    finish(helper, checks, 'desktop moved window session')


def desktop_covers(exe, checks, window, target):
    """apps.activate of the replay with PUMPING_APP in front brings its window there. A window of alpha 0 over the test
    window is not windows.at_point's; the same window with a display affinity is capture_failed to capture.window,
    stream.start and ocr.recognize, and control.observe answers its tree without an image."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    with other_app_in_front(PUMPING_APP) as took:
        got = ask('apps.activate', pid=os.getpid())
        front = foreground_pid()
    checks.expect(took and got.get('result') == {'activated': True, 'pid': os.getpid()} and front == os.getpid(),
                  'desktop apps.activate brings the app\'s window to the front from behind another app',
                  f'other app in front {took}, answer {got!r:.300}, pid in front {front}, replay pid {os.getpid()}')
    user, bounds = user32(), target['bounds']
    window.focus_first()
    shown = ClassWindow(class_name='C12ReplayCover', title='C12 replay cover window')
    try:
        user.SetWindowPos(shown.hwnd, None, bounds['x'], bounds['y'], bounds['width'], bounds['height'], 0x0010)
        user.SetWindowLongPtrW(shown.hwnd, -20, 0x80000)  # GWL_EXSTYLE, WS_EX_LAYERED
        user.SetLayeredWindowAttributes(shown.hwnd, 0, 0, 2)  # LWA_ALPHA
        user.SetWindowPos(shown.hwnd, -1, 0, 0, 0, 0, 0x0013)  # HWND_TOPMOST, neither moved, sized nor activated
        time.sleep(0.2)
        listed = ask('windows.list', pid=os.getpid()).get('result', {}).get('windows', [])
        clear = next((w for w in listed if w['window_id'] == shown.hwnd), {})
        point = {'x': bounds['x'] + bounds['width'] // 2, 'y': bounds['y'] + bounds['height'] // 2}
        under = ask('windows.at_point', point=point)
        found = ((under.get('result') or {}).get('window') or {}).get('window_id')
        checks.expect(clear.get('alpha') == 0 and under.get('ok') is True and found != shown.hwnd
                      and listed[0]['window_id'] == shown.hwnd,
                      'desktop windows.at_point looks through a window of alpha 0',
                      f'window {clear}, answer {under!r:.300}, test window {window.hwnd}')
        user.SetLayeredWindowAttributes(shown.hwnd, 0, 255, 2)
        user.SetWindowPos(shown.hwnd, -2, 0, 0, 0, 0, 0x0013)  # HWND_NOTOPMOST: control.observe takes no topmost window
        user.SetWindowDisplayAffinity(shown.hwnd, 1)  # WDA_MONITOR
        time.sleep(0.2)
        codes = [ask(op, **params).get('error', {}).get('code') for op, params in (
            ('capture.window', {'window_id': shown.hwnd}), ('ocr.recognize', {'window_id': shown.hwnd}),
            ('stream.start', {'window_id': shown.hwnd, 'pid': os.getpid()}))]
        ask('stream.stop')
        seen = ask('control.observe', pid=os.getpid(), window_id=shown.hwnd, lifetime_ms=LIFETIME_MS, include_image=True)
        checks.expect(codes == ['capture_failed'] * 3 and seen.get('ok') is True and 'image' not in seen['result'],
                      'desktop a window with a display affinity is capture_failed, and control.observe has no image of it',
                      f'codes {codes}, observe {str(seen)[:300]}')
    finally:
        shown.close()
    checks.expect(helper.exit_code() == 0, 'desktop covers session exit', '')


def desktop_stream_sizes(exe, checks):
    """stream.start on a window whose size changes all the time: every stream.frame has the size of its bounds."""
    shown = ClassWindow(class_name='C12ReplaySizes', title='C12 replay sizes window')
    helper = Helper(exe)
    try:
        helper.request(HELLO)
        got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'stream.start',
                              'params': {'pid': os.getpid(), 'window_id': shown.hwnd, 'max_fps': 60}}) or {}
        for k in range(150):
            user32().SetWindowPos(shown.hwnd, None, 0, 0, 300 + k * 37 % 300, 200 + k * 23 % 200, 0x0016)
            helper.wait_event(lambda e: False, 0.02)
        helper.wait_event(lambda e: False, 0.5)
        helper.request({'v': PROTOCOL, 'id': 3, 'op': 'stream.stop', 'params': {}})
    finally:
        shown.close()
    frames = [e['data'] for e in helper.events if e['event'] == 'stream.frame']
    wrong = [f for f in frames if (f['width'], f['height']) != (f['bounds']['width'], f['bounds']['height'])]
    print(f'note: {len(frames)} stream.frame of a window changing its size, {len(wrong)} of another size than their '
          'bounds', flush=True)
    checks.expect(got.get('ok') is True and frames and not wrong,
                  'desktop: each stream.frame of a window that changes its size has the size of its bounds',
                  f'{len(wrong)} of {len(frames)}, first {str(dict(wrong[0], jpeg="") if wrong else None)}')
    checks.expect(helper.exit_code() == 0, 'desktop stream sizes session exit', '')


def desktop_stream_pace(exe, checks):
    """stream.start at 1 frame a second of a big window in which a patch too small for a stream.frame changes all the
    time: the helper looks at it once a second, so it uses little CPU time."""
    noise = NoiseWindow()
    helper = Helper(exe)
    user, gdi = user32(), ctypes.WinDLL('gdi32')
    user.GetDC.restype = ctypes.c_void_p
    gdi.SetPixelV.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_uint32]

    def cpu_ns(request):
        got = helper.request({'v': PROTOCOL, 'id': request, 'op': 'process.usage', 'params': {'pids': [helper.proc.pid]}})
        return next((u['cpu_time_ns'] for u in (got.get('result') or {}).get('usage', [])), 0)

    try:
        time.sleep(0.5)  # painted and composed
        helper.request(HELLO)
        got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'stream.start',
                              'params': {'pid': os.getpid(), 'window_id': noise.hwnd, 'max_fps': 1}}) or {}
        helper.wait_event(lambda e: e['event'] == 'stream.frame', 3)
        time.sleep(1.2)
        seen, before, started = len(helper.events), cpu_ns(3), time.monotonic()
        dc = user.GetDC(ctypes.c_void_p(noise.hwnd))
        k = 0
        while time.monotonic() - started < 4:
            k += 1
            gdi.SetPixelV(dc, 5, 5, 0xFFFFFF if k % 2 else 0)
            time.sleep(0.01)
        spent = (cpu_ns(4) - before) / 1e9
        frames = [e for e in helper.events[seen:] if e['event'] == 'stream.frame']
        helper.request({'v': PROTOCOL, 'id': 5, 'op': 'stream.stop', 'params': {}})
    finally:
        noise.close()
    print(f'note: 4 s of changes too small to send, looked at once a second, took the helper {spent:.2f} s of CPU time',
          flush=True)
    checks.expect(got.get('ok') is True and not frames and spent < 1,
                  'desktop: a stream looks at changes too small to send no more often than max_fps',
                  f'answer {got!r:.200}, {len(frames)} frames, {spent:.2f} s of CPU time')
    checks.expect(helper.exit_code() == 0, 'desktop stream pace session exit', '')


def desktop_surfaces(exe, checks, window):
    """windows.list as the shell's surfaces read it (see the module docstring): both test windows front to back whichever
    is raised, and the second one left out while cloaked and while click-through."""
    from ctypes import wintypes
    user = user32()
    user.SetLayeredWindowAttributes.argtypes = [wintypes.HWND, wintypes.DWORD, wintypes.BYTE, wintypes.DWORD]
    dwm = ctypes.WinDLL('dwmapi')
    dwm.DwmSetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
    helper = Helper(exe)
    ids = iter(range(2, 1000))
    helper.request(HELLO)

    def listed():
        got = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'windows.list', 'params': {'pid': os.getpid()}}) or {}
        return [w['window_id'] for w in (got.get('result') or {}).get('windows', [])]

    def raised(hwnd):
        # HWND_TOP; SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE
        user.SetWindowPos(hwnd, None, 0, 0, 0, 0, 0x0010 | 0x0002 | 0x0001)
        time.sleep(0.2)
        return listed()

    def cloak(on):
        value = ctypes.c_int(1 if on else 0)
        dwm.DwmSetWindowAttribute(window.second, 13, ctypes.byref(value), ctypes.sizeof(value))  # DWMWA_CLOAK
        time.sleep(0.2)

    def at(order, hwnd):
        return order.index(hwnd) if hwnd in order else None

    # A character only moves this replay's own standard window. Read back DWM bounds independently.
    def frame():
        reply = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'windows.list', 'params': {'pid': os.getpid()}})
        return next((w['bounds'] for w in reply['result']['windows'] if w['window_id'] == window.hwnd), None)

    def push(bounds, direction):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'windows.nudge', 'params':
            {'pid': os.getpid(), 'window_id': window.hwnd, 'direction': direction, 'expected': bounds, 'contact_y': bounds['y']+48}}) or {}

    # screens.list's dock: the rect of the taskbar in the strip the work area leaves at a display's bottom; none where it
    # leaves none.
    shown = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'screens.list', 'params': {}}) or {}
    screens = (shown.get('result') or {}).get('screens', [])

    bars, bar = [], user32().FindWindowW('Shell_TrayWnd', None)
    while bar:
        bars.append(physical_rect(bar))
        bar = user32().FindWindowExW(None, bar if len(bars) > 1 else None, 'Shell_SecondaryTrayWnd', None)

    def bottom(rect):
        return rect['y'] + rect['height']

    def docked(screen):
        frame, visible, dock = screen['frame'], screen['visible'], screen.get('dock')
        if dock is None:
            return bottom(visible) == bottom(frame)
        return (dock in bars and frame['y'] < dock['y'] < bottom(frame) <= bottom(dock) and bottom(visible) < bottom(frame)
                and frame['x'] <= dock['x'] + dock['width'] // 2 < frame['x'] + frame['width'])

    if bars:
        checks.expect(bool(screens) and all(docked(s) for s in screens),
                      'desktop screens.list gives each display its bottom taskbar as dock, none while they auto-hide',
                      f'taskbars {bars!r}, {[{k: s.get(k) for k in ("display_id", "frame", "visible", "dock")} for s in screens]!r:.600}')
    else:
        checks.skip('this desktop has no taskbar; screens.list dock is unchecked')
    # screens.list's stable_key: each display's monitor device path, which the shell's placement files name it by. While
    # Windows drives no output (the monitor off or unplugged) QueryDisplayConfig lists no path and the desktop stands on
    # Windows' stand-in display (WinDisc), which has no monitor to name.
    again = helper.request({'v': PROTOCOL, 'id': next(ids), 'op': 'screens.list', 'params': {}}) or {}
    keys = [(s.get('display_id'), s.get('stable_key')) for s in screens]
    paths, modes = ctypes.c_uint32(), ctypes.c_uint32()
    status = ctypes.WinDLL('user32').GetDisplayConfigBufferSizes(2, ctypes.byref(paths), ctypes.byref(modes))
    print(f'note: screens.list stable keys {keys!a}; active display paths {paths.value} (status {status})', flush=True)
    if status == 0 and paths.value == 0:
        checks.expect(bool(screens) and all(k is None for _, k in keys),
                      'desktop screens.list gives no stable_key while Windows drives no display output', f'{keys!a}')
    else:
        again_keys = [(s.get('display_id'), s.get('stable_key')) for s in (again.get('result') or {}).get('screens', [])]
        checks.expect(bool(screens) and all(isinstance(k, str) and k for _, k in keys) and keys == again_keys,
                      'desktop screens.list gives each display a non-empty stable_key, the same on a second call',
                      f'{keys!a} then {again!a:.600}')

    original = physical_rect(window.hwnd)
    before = frame()
    if before:
        reply = push(before, 1)
        time.sleep(0.15)
        after = frame()
        checks.expect(reply.get('result', {}).get('moved') and after and after['x'] > before['x'] and after['y'] == before['y'],
                      'desktop push moves the replay window horizontally', str((reply, before, after)))
        if after and after != before:
            checks.expect(push(before, 1).get('error', {}).get('code') == 'window_gone', 'desktop push refuses stale bounds')
            back = push(after, -1)
            returned = frame()
            checks.expect(back.get('result', {}).get('moved') and returned and abs(returned['x']-before['x']) <= 2,
                          'desktop push returns the replay window', str((back, returned, before)))
        # Restore the exact Win32 position for the pointer-based tests that follow, including DPI rounding.
        old = user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        try:
            user.SetWindowPos(window.hwnd, None, original['x'], original['y'], 0, 0, 0x0010 | 0x0004 | 0x0001)
        finally:
            user.SetThreadDpiAwarenessContext(old)

    second_first, first_first = raised(window.second), raised(window.hwnd)
    checks.expect(at(second_first, window.second) is not None and at(second_first, window.hwnd) is not None
                  and at(second_first, window.second) < at(second_first, window.hwnd)
                  and at(first_first, window.hwnd) is not None and at(first_first, window.second) is not None
                  and at(first_first, window.hwnd) < at(first_first, window.second),
                  'desktop windows.list is front to back: the test window raised last comes first',
                  f'second raised {second_first}, first raised {first_first}, first {window.hwnd}, second {window.second}')
    cloak(True)
    try:
        cloaked = listed()
    finally:
        cloak(False)
    shown = listed()
    checks.expect(window.second not in cloaked and window.hwnd in cloaked and window.second in shown,
                  'desktop windows.list leaves out a cloaked window', f'cloaked {cloaked}, uncloaked {shown}')
    style = user.GetWindowLongW(window.second, -20)  # GWL_EXSTYLE
    # WS_EX_LAYERED | WS_EX_TRANSPARENT, opaque (LWA_ALPHA 255): seen, but every click passes through it.
    user.SetWindowLongW(window.second, -20, style | 0x00080000 | 0x00000020)
    user.SetLayeredWindowAttributes(window.second, 0, 255, 0x00000002)
    time.sleep(0.2)
    try:
        through = listed()
    finally:
        user.SetWindowLongW(window.second, -20, style)
        time.sleep(0.2)
    again = listed()
    checks.expect(window.second not in through and window.hwnd in through and window.second in again,
                  'desktop windows.list leaves out a click-through (layered, WS_EX_TRANSPARENT) window',
                  f'click-through {through}, after {again}')
    finish(helper, checks, 'desktop surfaces session')


def installed(exe):
    """The path App Paths gives exe (msedge.exe, chrome.exe), or None when it is not installed."""
    import winreg
    for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        try:
            with winreg.OpenKey(root, rf'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}') as key:
                path = winreg.QueryValue(key, None).strip('"')
        except OSError:
            continue
        if os.path.isfile(path):
            return path
    return None


@contextlib.contextmanager
def browser_windows(ask, checks, apps, exe, args, profile=None):
    """exe (msedge.exe, chrome.exe) started with args in a profile of its own (profile, else a new directory), its windows
    once it has one with a title, closed afterwards; None when exe is missing or already has a window: no request may
    read a browser window this replay did not open."""
    path = installed(exe)
    if not path or any(a.get('app_id') == exe and a.get('regular') for a in apps):
        checks.skip(f'{exe} {"has windows open" if path else "is not installed"} here; its {args} check did not run')
        if profile:
            shutil.rmtree(profile, ignore_errors=True)
        yield None
        return
    profile = profile or Path(tempfile.mkdtemp(prefix='c12-browser-'))
    # A new profile tests the account for an empty password (LogonUser), a failed logon that counts towards Windows'
    # account lockout, unless its state says a password this new or newer was tested.
    (profile / 'Local State').write_text(json.dumps({'password_manager': {
        'os_password_blank': False, 'os_password_last_changed': str(2 ** 62)}}), encoding='utf-8')
    browser = subprocess.Popen([path, f'--user-data-dir={profile}', '--no-first-run', '--no-default-browser-check',
                                *args])
    windows = []
    try:
        deadline = time.monotonic() + 30
        while not windows and time.monotonic() < deadline:
            time.sleep(0.5)
            listed = ask('windows.list', include_titles=True).get('result', {}).get('windows', [])
            windows = [w for w in listed if w.get('app_id') == exe and w.get('title')]
        time.sleep(3)  # its toolbar built and the page's load over
        yield windows
    finally:
        for w in windows:
            user32().PostMessageW(w['window_id'], 0x0010, 0, 0)  # WM_CLOSE
        try:
            browser.wait(15)
        except subprocess.TimeoutExpired:
            subprocess.run(['taskkill', '/PID', str(browser.pid), '/T', '/F'], capture_output=True, timeout=30)
            browser.wait(15)
        time.sleep(1)
        shutil.rmtree(profile, ignore_errors=True)


def own_browser(ask, checks, apps, exe, flag, url, wants):
    """exe started with flag on url (browser_windows), read with browser.front_tab; its answer must be one of wants and
    name that window, or no window when it read nothing."""
    with browser_windows(ask, checks, apps, exe, [flag, url]) as windows:
        if windows is None:
            return
        got = ask('browser.front_tab', app_id=exe)
        result = dict(got.get('result') or {})
        named = result.pop('window_id', 'absent')
        print(f'note: {exe} {flag} {url}, window {[w.get("title") for w in windows]!a}: browser.front_tab '
              f'{got.get("result") or got.get("error")}', flush=True)
        checks.expect(bool(windows) and result in wants, f'browser.front_tab of a {exe} {flag} window on {url}',
                      f'answer {got!a:.300}, wanted one of {wants}')
        read = result != {'url_host': None, 'incognito': None}
        checks.expect(named in [w['window_id'] for w in windows] or (not read and named is None),
                      f'browser.front_tab of a {exe} {flag} window names that window',
                      f'window_id {named!r}, windows {[w["window_id"] for w in windows]}')


def hand_front(window, hwnd):
    """Gives hwnd the foreground through the replay's test window, which takes it first: a process in front may hand it
    on. Whether hwnd has it within 2 s."""
    window.focus_first()
    user = user32()
    user.SetForegroundWindow(hwnd)
    deadline = time.monotonic() + 2
    while user.GetForegroundWindow() != hwnd and time.monotonic() < deadline:
        time.sleep(0.05)
    return user.GetForegroundWindow() == hwnd


def browser_front_window(ask, checks, apps, exe, private, window, english, root=None):
    """Two windows of exe in a profile of its own (browser_windows, a new directory under root, else a temporary one): a
    normal one, then a private one (flag private) in front. browser.front_tab reads and names the foreground one; again
    with the normal one made always-on-top (as a picture-in-picture window is) and the private one in front; and with the
    replay's test window in front, it names the window of exe it read, which is not the foreground one."""
    profile = Path(tempfile.mkdtemp(prefix='c12-browser-', dir=root))
    page = 'data:text/html,<title>C12FrontTab</title>C12FrontTab'
    with browser_windows(ask, checks, apps, exe, ['--new-window', page], profile) as windows:
        if windows is None:
            return
        first = windows[0]['window_id']
        subprocess.Popen([installed(exe), f'--user-data-dir={profile}', '--no-first-run', '--no-default-browser-check',
                          private, page]).wait(30)  # hands the window to the running browser and ends
        deadline, second = time.monotonic() + 30, None
        while second is None and time.monotonic() < deadline:
            time.sleep(0.5)
            listed = ask('windows.list', include_titles=True).get('result', {}).get('windows', [])
            second = next((w['window_id'] for w in listed if w.get('app_id') == exe and w.get('title')
                           and w['window_id'] not in [v['window_id'] for v in windows]), None)
        if second is None:
            checks.expect(False, f'{exe} {private} opens a second window', f'windows of {exe}: {windows!a:.300}')
            return
        windows.append({'window_id': second})
        time.sleep(3)
        user = user32()
        hidden = [True] if english or exe == 'msedge.exe' else [True, None]
        incognito = {first: [False], second: hidden}

        def front_tab(case, wanted):
            if user.GetForegroundWindow() != wanted and not hand_front(window, wanted):
                checks.skip(f'the {exe} window could not be brought to the front here; {case} is unchecked')
                return
            got = ask('browser.front_tab', app_id=exe)
            result = got.get('result') or {}
            named = result.get('window_id')
            print(f'note: {exe} {case}: windows {first} and {second}, foreground {user.GetForegroundWindow()}: '
                  f'browser.front_tab {got.get("result") or got.get("error")}', flush=True)
            checks.expect(named == wanted and result.get('incognito') in incognito[wanted],
                          f'browser.front_tab of {exe} with {case} reads and names the foreground window',
                          f'answer {got!a:.300}, foreground {wanted}, windows {first} (normal) and {second} ({private})')

        front_tab(f'a {private} window opened after a normal one in front', second)
        user.SetWindowPos(first, -1, 0, 0, 0, 0, 0x0013)  # HWND_TOPMOST, neither moved, sized nor activated
        try:
            front_tab(f'its normal window always-on-top and its {private} window in front', second)
            ask('apps.activate', pid=os.getpid())  # the replay, which the browser in front keeps from taking it
            if window.focus_first():
                got = ask('browser.front_tab', app_id=exe)
                result = got.get('result') or {}
                named = result.get('window_id')
                print(f'note: {exe} behind the test window: browser.front_tab {got.get("result") or got.get("error")}',
                      flush=True)
                checks.expect(named in incognito and named != user.GetForegroundWindow()
                              and result.get('incognito') in incognito[named],
                              f'browser.front_tab of {exe} with another app in front names the {exe} window it read',
                              f'answer {got!a:.300}, windows {first} (normal) and {second} ({private})')
            else:
                checks.skip('the test window could not take the front; browser.front_tab behind it is unchecked')
        finally:
            user.SetWindowPos(first, -2, 0, 0, 0, 0, 0x0013)  # HWND_NOTOPMOST


def browser_video(ask, checks, apps, test_window):
    """ax.video_rect of a fullscreen Edge window (browser_windows, --start-fullscreen) on a page holding a <video>: the
    rect of the display it covers, as screens.list gives it; screen_mode once the window is in front."""
    profile = Path(tempfile.mkdtemp(prefix='c12-browser-'))
    page = profile / 'video.html'
    page.write_text(f'<!doctype html><title>{VIDEO_TITLE}</title><body style="margin:0;background:#000">'
                    '<video controls style="width:100vw;height:100vh"></video>', encoding='utf-8')
    with browser_windows(ask, checks, apps, 'msedge.exe', ['--start-fullscreen', '--new-window', page.as_uri()],
                         profile) as windows:
        if windows is None:
            return
        listed = ask('windows.list', include_titles=True).get('result', {}).get('windows', [])
        window = next((w for w in listed if w.get('app_id') == 'msedge.exe' and VIDEO_TITLE in w.get('title', '')),
                      None)
        got = ask('ax.video_rect', pid=window['pid']) if window else {}
        screens = ask('screens.list').get('result', {}).get('screens', [])
        print(f'note: ax.video_rect of the fullscreen Edge video page {window and window["bounds"]}: {got!a:.300}',
              flush=True)
        checks.expect(window is not None and (got.get('result') or {}).get('rect') in [s['frame'] for s in screens],
                      'desktop ax.video_rect of a fullscreen Edge video page is its display\'s rect',
                      f'answer {got!a:.300}, screens {[s["frame"] for s in screens]}')
        took = window is not None and hand_front(test_window, window['window_id'])
        mode = ask('attention.sample', signals_only=True, include_media=False).get('result', {}).get('screen_mode')
        print(f'note: attention.sample screen_mode with the fullscreen Edge window in front ({took}): {mode!r}',
              flush=True)
        checks.expect(took and mode == 'fullscreen',
                      'desktop attention.sample screen_mode is fullscreen under a fullscreen Edge window',
                      f'the Edge window took the foreground {took}, screen_mode {mode!r}')


def tone(path, seconds):
    """A quiet 440 Hz mono 16-bit WAV of seconds at path."""
    import math
    import wave
    rate = 16000
    with wave.open(str(path), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(b''.join(struct.pack('<h', int(600 * math.sin(2 * math.pi * 440 * n / rate)))
                                 for n in range(rate * seconds)))


def browser_media(ask, checks, apps):
    """video_pids: an Edge window of its own (browser_windows) playing a local WAV in a <video> lists its pid; once the
    media has ended, with the window still open, it is no longer listed. The page puts 'playing' in its title once the
    media's time moves: where Edge never plays it, both are unchecked."""
    profile = Path(tempfile.mkdtemp(prefix='c12-browser-'))
    tone(profile / 'tone.wav', MEDIA_SECONDS)
    page = profile / 'media.html'
    page.write_text(f'<!doctype html><title>{MEDIA_TITLE}</title><video src="tone.wav" autoplay controls></video>'
                    "<script>const v = document.querySelector('video');"
                    f"v.addEventListener('timeupdate', () => {{ if (v.currentTime > 0) document.title = "
                    f"'{MEDIA_TITLE} playing'; }});</script>", encoding='utf-8')
    with browser_windows(ask, checks, apps, 'msedge.exe', ['--autoplay-policy=no-user-gesture-required',
                                                           '--new-window', page.as_uri()], profile) as windows:
        if windows is None:
            return
        started = time.monotonic()
        pid, title, playing = None, '', None
        # The page's title, and with it the window's pid, may come a moment after the window.
        while time.monotonic() - started < MEDIA_SECONDS - 5:
            listed = ask('windows.list', include_titles=True).get('result', {}).get('windows', [])
            edge = next((w for w in listed if w.get('app_id') == 'msedge.exe' and MEDIA_TITLE in w.get('title', '')),
                        {})
            pid, title = edge.get('pid'), edge.get('title', '')
            playing = ask('attention.sample', signals_only=True).get('result', {}).get('video_pids')
            if pid is not None and pid in (playing or []):
                break
            time.sleep(0.5)
        plays = f'{MEDIA_TITLE} playing' in title or (pid is not None and pid in (playing or []))
        print(f'note: attention.sample while the Edge page {pid} {"plays" if plays else "does not play"} '
              f'({title!a}): video_pids {playing!r}', flush=True)
        if not plays:
            checks.expect(pid is not None and isinstance(playing, list) and pid not in playing,
                          'desktop attention.sample video_pids leaves out an Edge window whose media does not play',
                          f'edge window pid {pid}, title {title!a}, video_pids {playing!r}')
            checks.skip('Edge did not play the WAV here; video_pids with a window that plays, and once its media has '
                        'ended, is unchecked')
            return
        checks.expect(pid in (playing or []),
                      'desktop attention.sample video_pids lists the Edge window playing a local WAV',
                      f'edge window pid {pid}, video_pids {playing!r}')
        time.sleep(max(0.0, MEDIA_SECONDS + 3 - (time.monotonic() - started)))
        ended = ask('attention.sample', signals_only=True).get('result', {}).get('video_pids')
        print(f'note: attention.sample after the Edge page\'s media ended: video_pids {ended!r}', flush=True)
        checks.expect(isinstance(ended, list) and pid not in ended,
                      'desktop attention.sample video_pids leaves the Edge window out once its media ended',
                      f'edge window pid {pid}, video_pids {ended!r}')


def browser_tab(exe, checks, target, window):
    """browser.front_tab: the replay's own app id, which is no browser, has null fields; an absent chrome.exe is
    process_gone. With a desktop, Edge and Chrome windows this replay opens in profiles of their own: InPrivate and
    Incognito on about:blank are private with no host (Chrome's Incognito, whose mark is translated, may be null in
    another language than English), a normal Edge window on an address that does not resolve gives its host, a normal
    Chrome window on about:blank is not private; with two windows of one of them, the tab read and named is the
    foreground window's, also when the other is always-on-top (browser_front_window); ax.video_rect of a fullscreen Edge
    window is its display's rect."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    apps = ask('apps.running').get('result', {}).get('apps', [])
    mine = next((a.get('app_id') for a in apps if a['pid'] == os.getpid()), None) or ABSENT_APP
    got = ask('browser.front_tab', app_id=mine)
    checks.expect(got.get('result') == {'url_host': None, 'incognito': None, 'window_id': None},
                  f'browser.front_tab of the replay\'s own app id {mine} has null fields', f'answer {got!r:.300}')
    if any(a.get('app_id') == 'chrome.exe' for a in apps):
        checks.skip('chrome.exe runs here; browser.front_tab of an absent chrome.exe is unchecked')
    else:
        got = ask('browser.front_tab', app_id='chrome.exe')
        checks.expect(got.get('error', {}).get('code') == 'process_gone',
                      'browser.front_tab of an absent chrome.exe is process_gone', f'answer {got!r:.300}')
    if target:
        english = (ctypes.windll.kernel32.GetUserDefaultUILanguage() & 0x3FF) == 0x09  # LANG_ENGLISH
        hidden = {'url_host': None, 'incognito': True}
        own_browser(ask, checks, apps, 'msedge.exe', '--inprivate', 'about:blank', [hidden])
        own_browser(ask, checks, apps, 'msedge.exe', '--new-window', UNRESOLVED_URL,
                    [{'url_host': 'c12-replay.invalid', 'incognito': False}])
        own_browser(ask, checks, apps, 'chrome.exe', '--incognito', 'about:blank',
                    [hidden] if english else [hidden, {'url_host': None, 'incognito': None}])
        own_browser(ask, checks, apps, 'chrome.exe', '--new-window', 'about:blank',
                    [{'url_host': None, 'incognito': False}])
        browser_front_window(ask, checks, apps, 'chrome.exe', '--incognito', window, english)
        browser_front_window(ask, checks, apps, 'msedge.exe', '--inprivate', window, english)
        browser_video(ask, checks, apps, window)
        browser_media(ask, checks, apps)
    finish(helper, checks, 'browser session')


def permission_requests(exe, checks):
    """permissions.request of every kind but the microphone, in one session that validate.check accepts."""
    helper = Helper(exe)
    helper.request(HELLO)
    for n, kind in enumerate(NOT_APPLICABLE, start=2):
        request = {'v': PROTOCOL, 'id': n, 'op': 'permissions.request', 'params': {'kind': kind}}
        got = helper.request(request) or {}
        checks.expect(got.get('ok') is True and got.get('result') == {'state': 'notApplicable'},
                      f'permissions.request {kind} answers notApplicable', f'answer {got!r:.300}')
    finish(helper, checks, 'permission requests')


def control_client(name, data):
    """A thread that opens the pipe name, writes data and reads until the helper closes the connection; got gets
    'data', the bytes read, or 'error'."""
    got = {}

    def run():
        try:
            with open(name, 'r+b', buffering=0) as pipe:
                pipe.write(data)
                chunks = []
                while chunk := pipe.read(65536):
                    chunks.append(chunk)
            got['data'] = b''.join(chunks)
        except OSError as error:
            got['error'] = error

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, got


def control_endpoint(exe, checks):
    """control.listen, control.request and control.respond with clients of this process (ssh's session 0 has pipes)."""
    name = rf'\\.\pipe\c12-replay-{os.getpid()}-control'
    helper = Helper(exe)
    helper.request(HELLO)
    listen = {'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': name}}
    got = helper.request(listen) or {}
    checks.expect(got.get('result') == {'endpoint': name}, 'control.listen answers its endpoint', f'answer {got!r:.300}')
    got = helper.request(dict(listen, id=3)) or {}
    checks.expect(got.get('error', {}).get('code') == 'already_running', 'a second control.listen in one helper',
                  f'answer {got!r:.300}')
    other = Helper(exe)
    other.request(HELLO)
    got = other.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': r'C:\c12-replay.sock'}}) or {}
    checks.expect(got.get('error', {}).get('code') == 'endpoint_unavailable', 'control.listen of a name that is no pipe',
                  f'answer {got!r:.300}')
    got = other.request({'v': PROTOCOL, 'id': 3, 'op': 'control.listen', 'params': {'endpoint': name}}) or {}
    checks.expect(got.get('error', {}).get('code') == 'already_running', 'control.listen of a pipe another helper has',
                  f'answer {got!r:.300}')
    checks.expect(other.exit_code() == 0, 'second control helper exit', '')

    def line(message):
        return json.dumps(message, separators=(',', ':')).encode('utf-8') + b'\n'

    request = {'id': 'r1', 'session_id': 's1', 'method': 'desktop_status', 'params': {}}
    thread, reply = control_client(name, line(request))
    event = helper.wait_event(lambda e: e['event'] == 'control.request', 10) or {}
    data = event.get('data', {})
    checks.expect(data.get('request') == request, 'control.request carries the request',
                  f'event {event!r:.300}')
    response = {'id': 'r1', 'result': {'enabled': True}}
    got = helper.request({'v': PROTOCOL, 'id': 4, 'op': 'control.respond',
                          'params': {'conn': data.get('conn', 1), 'response': response}}) or {}
    checks.expect(got.get('result') == {'sent': True}, 'control.respond sends', f'answer {got!r:.300}')
    thread.join(10)
    checks.expect(reply.get('data', b'').endswith(b'\n') and json.loads(reply['data']) == response,
                  'the client reads the response and the end of the connection', f'got {reply!r:.300}')
    got = helper.request({'v': PROTOCOL, 'id': 5, 'op': 'control.respond',
                          'params': {'conn': data.get('conn', 1), 'response': response}}) or {}
    checks.expect(got.get('error', {}).get('code') == 'conn_gone', 'control.respond again answers conn_gone',
                  f'answer {got!r:.300}')
    finish(helper, checks, 'control session')

    # Token-authenticated control.listen on Windows named pipe.
    auth_name = rf'\\.\pipe\c12-replay-{os.getpid()}-control-auth'
    token = 'a' * 64
    bad_helper = Helper(exe)
    bad_helper.request(HELLO)
    got = bad_helper.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': auth_name, 'token': ''}}) or {}
    checks.expect(got.get('error', {}).get('code') == 'bad_request', 'control.listen with empty token answers bad_request',
                  f'answer {got!r:.300}')
    checks.expect(bad_helper.exit_code() == 0, 'control empty-token helper exit', '')

    auth_helper = Helper(exe)
    auth_helper.request(HELLO)
    got = auth_helper.request({'v': PROTOCOL, 'id': 2, 'op': 'control.listen', 'params': {'endpoint': auth_name, 'token': token}}) or {}
    if checks.expect(got.get('result') == {'endpoint': auth_name}, 'control.listen with token answers its endpoint',
                     f'answer {got!r:.300}'):
        for bad_req, label in [(request, 'missing token'), (dict(request, token='wrong'), 'wrong token')]:
            thread, rep = control_client(auth_name, line(bad_req))
            thread.join(10)
            parsed = json.loads(rep['data']) if rep.get('data') else {}
            checks.expect(parsed.get('id') == 'r1' and parsed.get('error', {}).get('code') == 'unauthorized',
                          f'control.listen with token rejects {label} with unauthorized', f'got {rep!r:.300}')
        thread, rep = control_client(auth_name, line(dict(request, token=token)))
        event = auth_helper.wait_event(lambda e: e['event'] == 'control.request', 10) or {}
        data = event.get('data', {})
        checks.expect(data.get('request') == request and 'token' not in (data.get('request') or {}),
                      'control.listen with valid token forwards stripped request', f'event {event!r:.300}')
        got = auth_helper.request({'v': PROTOCOL, 'id': 4, 'op': 'control.respond',
                                   'params': {'conn': data.get('conn', 1), 'response': response}}) or {}
        thread.join(10)
        checks.expect(got.get('result') == {'sent': True} and rep.get('data', b'').endswith(b'\n')
                      and json.loads(rep['data']) == response,
                      'control.respond answers authenticated client', f'answer {got!r:.300}, got {rep!r:.300}')
    finish(auth_helper, checks, 'control auth session')


def replay_ok(exe, checks, target, window):
    for path in sorted((C12 / 'examples').glob('ok-*.ndjson')):
        helper, hello = Helper(exe), None
        requests = [r for r in requests_of(path) if not not_sent(r)]
        for request in requests:
            request = aim(request, helper, target, window)
            name = f'{path.name} {request["id"]} {request["op"]}'
            got = helper.request(request)
            if not checks.expect(got is not None, name, 'no answer'):
                break
            if request['op'] == 'hello' and got.get('ok'):
                hello = got['result']
            check_answer(checks, name, request, got, hello, helper, target, window)
        code = helper.exit_code()
        checks.expect(code == 0, f'{path.name} exit', f'exit code {code}')
        problem = validate.check(helper.transcript, SPEC)
        checks.expect(problem is None, f'{path.name} validate.check', problem)


def click_target(exe, checks, window):
    """input.actions with AC_HELPER_INPUT_PROBE, whose helper takes a click on the test window's edit as made: its target
    has the length of the edit's text, as macOS gives it."""
    edit = physical_rect(window.edit)
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_INPUT_PROBE=f"{edit['x'] + edit['width'] // 2},{edit['y'] + edit['height'] // 2}"))
    helper.request(HELLO)
    for n, op in ((2, 'input.actions'), (3, 'input.watch')):
        helper.request({'v': PROTOCOL, 'id': n, 'op': op, 'params': {'enabled': True}})
    helper.wait_event(lambda e: e['event'] == 'input.action' and e['data']['kind'] == 'click', 3)
    clicks = [e['data'] for e in helper.events if e['event'] == 'input.action' and e['data']['kind'] == 'click']
    target = (clicks[0].get('target') or {}) if clicks else {}
    checks.expect(target.get('role') == 'AXTextField' and target.get('value_length') == len(EDIT_TEXT) and 'value' not in target,
                  'desktop input.action of a click on an edit has the length of its text, not the text', clicks)
    finish(helper, checks, 'desktop click session')


def replay_bad(exe, checks):
    for name, code in BAD_CODES.items():
        helper = Helper(exe)
        *first, last = requests_of(C12 / 'examples' / name)
        for request in first:
            got = helper.request(request)
            checks.expect(got and got.get('ok') is True, f'{name} {request["id"]} {request["op"]}', f'answer {got!r:.300}')
        got = helper.request(last)
        checks.expect(got and got.get('error', {}).get('code') == code, f'{name} answers {code}', f'answer {got!r:.300}')
        checks.expect(helper.exit_code() == 0, f'{name} exit', 'not 0')
    for name, code in BAD_EXITS.items():
        helper = Helper(exe)
        got = helper.request(requests_of(C12 / 'examples' / name)[0], timeout=5)
        exit_code = helper.exit_code()
        checks.expect(got is None and exit_code == code and helper.stderr, f'{name} exits {code}',
                      f'answer {got!r:.200}, exit {exit_code}, stderr {helper.stderr}')


def padded_request(total):
    """A screens.list request line of exactly total bytes, newline included."""
    head, tail = f'{{"v":{PROTOCOL},"id":2,"op":"screens.list","params":{{"pad":"'.encode(), b'"}}\n'
    return head + b'x' * (total - len(head) - len(tail)) + tail


def edge_cases(exe, checks):
    limit = SPEC['max_line_bytes']
    helper = Helper(exe)
    helper.request(HELLO)
    helper.send(padded_request(limit))
    got = helper.next_line(30)
    checks.expect(got and json.loads(got).get('ok') is True, 'a line of exactly max_line_bytes is read', f'{got!r:.200}')
    got = helper.request({'v': PROTOCOL, 'id': 3, 'op': 'screens.list'})
    checks.expect(got and got.get('error', {}).get('code') == 'bad_request', 'a request without params',
                  f'answer {got!r:.200}')
    checks.expect(helper.exit_code() == 0, 'stdin closed exits 0', '')

    for label, data, code in [('a line one byte over max_line_bytes', padded_request(limit + 1), 2),
                              ('a line that is not JSON', f'{{"v":{PROTOCOL},"id":2,\n'.encode(), 2)]:
        helper = Helper(exe)
        helper.request(HELLO)
        helper.send(data)
        got = helper.next_line(30)
        exit_code = helper.exit_code(30)
        checks.expect(got is None and exit_code == code and helper.stderr, f'{label} exits {code}',
                      f'answer {got!r:.200}, exit {exit_code}')

    helper = Helper(exe)
    got = helper.request(dict(HELLO, params={'protocol': PROTOCOL + 1, 'client': 'replay'}))
    exit_code = helper.exit_code()
    checks.expect(got and got.get('error', {}).get('code') == 'protocol_mismatch' and exit_code == 3,
                  'hello with another protocol answers protocol_mismatch and exits 3', f'answer {got!r:.200}, exit {exit_code}')


def blank_png(width, height):
    """A white RGB PNG of width x height pixels, a few dozen KiB."""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    rows = (b'\x00' + b'\xff' * (width * 3)) * height
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))


def session_rules(exe, checks):
    for label, ids in [('a repeated request id', (2, 2)), ('a request id below an earlier one', (3, 2))]:
        helper = Helper(exe)
        helper.request(HELLO)
        first = helper.request({'v': PROTOCOL, 'id': ids[0], 'op': 'screens.list', 'params': {}})
        got = helper.request({'v': PROTOCOL, 'id': ids[1], 'op': 'screens.list', 'params': {}}, timeout=5)
        exit_code = helper.exit_code()
        checks.expect(first and first.get('ok') is True and got is None and exit_code == 2 and helper.stderr,
                      f'{label} exits 2', f'first {first!r:.200}, then {got!r:.200}, exit {exit_code}')

    for label, tail, code in [('a final line without a newline', f'{{"v":{PROTOCOL},"id":2,"op":"screens.list","params":{{}}}}'.encode(), 2),
                              ('final blanks without a newline', b' \t\r', 0)]:
        helper = Helper(exe)
        helper.request(HELLO)
        helper.send(tail)
        got = helper.next_line(2)
        exit_code = helper.exit_code()
        checks.expect(got is None and exit_code == code and bool(helper.stderr) == (code == 2),
                      f'{label} at EOF exits {code}', f'answer {got!r:.200}, exit {exit_code}, stderr {helper.stderr}')

    helper = Helper(exe)
    helper.request(HELLO)
    got = helper.request({'v': PROTOCOL, 'id': 2, 'op': 'capture.window', 'params': {'window_id': 1, 'format': 'png|jpeg'}})
    checks.expect(got and got.get('error', {}).get('code') == 'bad_request',
                  'capture.window format png|jpeg is bad_request', f'answer {got!r:.200}')
    for n, lifetime in enumerate((OBSERVE_LIMITS['min_lifetime_ms'] - 1, OBSERVE_LIMITS['max_lifetime_ms'] + 1), start=3):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'control.observe',
                              'params': {'pid': os.getpid(), 'window_id': 1, 'lifetime_ms': lifetime}})
        checks.expect(got and got.get('error', {}).get('code') == 'bad_request',
                      f'control.observe lifetime_ms {lifetime}, outside ops.json\'s bounds, is bad_request',
                      f'answer {got!r:.200}')
    checks.expect(helper.exit_code() == 0, 'bad format session exit', '')

    helper = Helper(exe)
    helper.request(HELLO)

    def cpu_ns(n):
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'process.usage', 'params': {'pids': [helper.proc.pid]}}) or {}
        return next((u['cpu_time_ns'] for u in got.get('result', {}).get('usage', [])), None)

    before = cpu_ns(2)
    # Decoding an image of 4000 x 4000 costs the handler far more CPU than the session layer spends on four requests.
    image = {'format': 'png', 'width': 4000, 'height': 4000, 'data': base64.b64encode(blank_png(4000, 4000)).decode('ascii')}
    lines = [json.dumps(m, separators=(',', ':')) + '\n' for m in (
        {'v': PROTOCOL, 'id': 3, 'op': 'ocr.recognize', 'params': {'image': image}},
        {'v': PROTOCOL, 'id': 4, 'op': 'cancel', 'params': {'target': 3}})]
    helper.transcript.extend(lines)
    helper.send(''.join(lines).encode('utf-8'))
    answers = {}
    for _ in range(2):
        got = helper.next_line(10)
        message = json.loads(got) if got else {}
        answers[message.get('id')] = message
    time.sleep(3)  # long enough for a handler that did start to finish
    after = cpu_ns(5)
    spent = (after - before) / 1e6 if before is not None and after is not None else None
    print(f'note: the helper spent {spent} ms of CPU across a request cancelled in its own write', flush=True)
    checks.expect(answers.get(3, {}).get('error', {}).get('code') == 'cancelled'
                  and answers.get(4, {}).get('result') == {'cancelled': True},
                  'a request cancelled in its own write answers cancelled', f'answers {answers!r:.300}')
    checks.expect(spent is not None and spent < 50, 'a request cancelled before it started never runs',
                  f'{spent} ms of CPU')
    finish(helper, checks, 'cancel session')


def stream_rules(exe, checks, window):
    """stream.start params out of range are bad_request, a destroyed window or one of another process window_gone,
    and stream.stop without a stream answers stopped false; none of it needs a desktop."""
    helper = Helper(exe)
    helper.request(HELLO)
    me = os.getpid()
    asks = [({'max_fps': 61}, 'bad_request'), ({'max_fps': 0}, 'bad_request'), ({'max_side': 1281}, 'bad_request'),
            ({'quality': 0}, 'bad_request'), ({'quality': 1.5}, 'bad_request'), ({'window_id': window.gone}, 'window_gone'),
            ({'pid': helper.proc.pid}, 'window_gone')]
    for n, (given, want) in enumerate(asks, start=2):
        params = dict({'pid': me, 'window_id': window.hwnd}, **given)
        got = helper.request({'v': PROTOCOL, 'id': n, 'op': 'stream.start', 'params': params}) or {}
        checks.expect(got.get('error', {}).get('code') == want, f'stream.start {given} answers {want}', f'answer {got!r:.200}')
    got = helper.request({'v': PROTOCOL, 'id': len(asks) + 2, 'op': 'stream.stop', 'params': {}}) or {}
    checks.expect(got.get('result') == {'stopped': False}, 'stream.stop without a stream', f'answer {got!r:.200}')
    finish(helper, checks, 'stream rules session')


def stream_no_encoder(exe, checks, window):
    """With AC_HELPER_NO_ENCODER, the replay's switch for a machine without a hardware H.264 encoder, a video
    stream.start answers no_encoder and leaves no stream; a start without video still sends its frames."""
    helper = Helper(exe, env=dict(os.environ, AC_HELPER_NO_ENCODER='1'))
    ids = iter(range(2, 100))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    helper.request(HELLO)
    got = ask('stream.start', pid=os.getpid(), window_id=window.hwnd, video=True)
    checks.expect(got.get('error', {}).get('code') == 'no_encoder',
                  'desktop: a video stream.start without an H.264 encoder answers no_encoder', f'answer {got!r:.200}')
    got = ask('stream.stop')
    checks.expect(got.get('result') == {'stopped': False}, 'desktop: a no_encoder start leaves no stream',
                  f'answer {got!r:.200}')
    got = ask('stream.start', pid=os.getpid(), window_id=window.hwnd, max_side=320)
    frame = helper.wait_event(lambda e: e['event'] == 'stream.frame' and e['data']['window_id'] == window.hwnd, 3)
    checks.expect(got.get('ok') is True and frame is not None,
                  'desktop: without an H.264 encoder a stream.start without video sends frames', f'answer {got!r:.200}')
    ask('stream.stop')
    finish(helper, checks, 'no encoder session')


def pe_imports(path):
    """The DLL names of a PE32+ file's import table and of its delay-load import table, lowercased."""
    data = path.read_bytes()
    pe = struct.unpack_from('<I', data, 0x3c)[0]
    sections, optional = struct.unpack_from('<2xH12xH', data, pe + 4)
    directories = pe + 24 + 112  # the data directories of a PE32+ optional header
    table = pe + 24 + optional
    spans = [struct.unpack_from('<8xII4xI', data, table + 40 * i) for i in range(sections)]

    def offset(rva):
        return next(raw + rva - start for size, start, raw in spans if start <= rva < start + size)

    def name(rva):
        at = offset(rva)
        return data[at:data.index(b'\0', at)].decode('ascii').lower()

    def names(index, stride, field):
        rva = struct.unpack_from('<I', data, directories + 8 * index)[0]
        found, at = set(), offset(rva) if rva else None
        while at is not None and (entry := struct.unpack_from('<I', data, at + field)[0]):
            found.add(name(entry))
            at += stride
        return found

    return names(1, 20, 12), names(13, 32, 4)


CRASH_LINE = re.compile(r'ac-helper: crash (\S+) code=0x([0-9A-F]{8}) address=0x[0-9A-F]+ module=ac-helper\.exe\+0x[0-9A-F]+'
                        r'(?: write=0x10)? thread=\d+ op=system\.usage wer=off dump=(ac-helper-\d{8}-\d{6}-(\d+)\.dmp)')


def crash_report(exe, checks):
    """A request that faults under AC_HELPER_FAULT, the replay's switch, with stderr appended to a helper.log as the
    shell does and the error mode the shell's job gives (no Windows Error Reporting)."""
    normal, delayed = pe_imports(exe)
    if any(name.startswith('clang_rt.asan') for name in normal | delayed):
        checks.skip('an AddressSanitizer build reports faults itself; the crash report checks did not run')
        return
    kernel = ctypes.WinDLL('kernel32')
    cases = [('access_violation', 'exception', 0xC0000005), ('uia', 'exception', 0xC0000005),
             ('invalid_parameter', 'invalid_parameter', 0xC0000409), ('purecall', 'purecall', 0xC0000409),
             ('throw', 'abort', 0xC0000409), ('access_violation', 'exception', 0xC0000005)]
    with tempfile.TemporaryDirectory() as scratch:
        log_path = Path(scratch) / 'helper.log'
        for kind, reason, code in cases:
            before = log_path.read_bytes() if log_path.exists() else b''
            mode = kernel.SetErrorMode(0x0001 | 0x0002)  # SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX, inherited
            try:
                with open(log_path, 'ab') as log:
                    proc = subprocess.Popen([str(exe)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                                            env=dict(os.environ, AC_HELPER_FAULT=f'system.usage:{kind}'))
            finally:
                kernel.SetErrorMode(mode)
            hello = json.dumps(HELLO, separators=(',', ':'))
            request = json.dumps({'v': PROTOCOL, 'id': 2, 'op': 'system.usage', 'params': {'pids': []}})
            # stdin stays open: closed, it would end the helper before the request's thread runs.
            proc.stdin.write(f'{hello}\n{request}\n'.encode())
            proc.stdin.flush()
            try:
                proc.wait(30)
            except subprocess.TimeoutExpired:
                proc.kill()
            out, _ = proc.communicate()
            answered = [json.loads(line).get('id') for line in out.splitlines() if line.strip()]
            line = log_path.read_bytes()[len(before):].decode('utf-8', 'replace').strip()
            found = CRASH_LINE.fullmatch(line)
            label = f'a helper whose system.usage faults ({kind})'
            checks.expect(proc.returncode is not None and proc.returncode & 0xFFFFFFFF == code and answered == [1],
                          f'{label} exits with {code:#x} and answers only hello',
                          f'exit {proc.returncode}, answered ids {answered}')
            checks.expect(found is not None and found[1] == reason and (reason != 'exception' or found[2] == '%08X' % code)
                          and found[4] == str(proc.pid), f'{label} writes one crash line naming {reason}', f'stderr {line!r:.400}')
            dump = Path(scratch) / found[3] if found else None
            checks.expect(dump is not None and dump.is_file() and dump.read_bytes()[:4] == b'MDMP',
                          f'{label} leaves a minidump beside helper.log', f'stderr {line!r:.200}')
        kept = sorted(p.name for p in Path(scratch).glob('*.dmp'))
        checks.expect(len(kept) == 3, 'of six crashes three minidumps stay', f'dumps {kept}')


def no_build_path(exe, checks):
    """The exe names its pdb without the folder it was built in."""
    found = re.findall(rb'[A-Za-z]:\\[^\x00]{0,400}?\.pdb', exe.read_bytes())
    checks.expect(not found, 'ac-helper.exe names no build folder of its pdb', f'paths {found[:3]}')


def helper_imports(exe, checks):
    """mfplat.dll is a delay-load import, so the helper starts on a Windows without Media Foundation and only video is
    unavailable there."""
    normal, delayed = pe_imports(exe)
    checks.expect('mfplat.dll' not in normal and 'mfplat.dll' in delayed,
                  'ac-helper.exe starts without Media Foundation: mfplat.dll loads only when video starts',
                  f'imports {sorted(normal)}, delay-load imports {sorted(delayed)}')


def desktop_stream(exe, checks, window, target):
    """stream.start on the test window: the first stream.frame follows the answer, a whole JPEG of its size within
    max_side with change_ratio 1 and the window's bounds; painted lines give another; a start on the second window
    moves the stream there (replaced, change_ratio 1); nothing follows stream.stop's answer; a stream on the noise
    window ends with stream.ended window_gone when it closes. Frames are checked for their size only."""
    helper = Helper(exe)
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def frame_after(seq, timeout, wid=None):
        found = helper.wait_event(lambda e: e['event'] == 'stream.frame' and e['data']['seq'] > seq
                                  and wid in (None, e['data']['window_id']), timeout)
        return found['data'] if found else {}

    def last_seq():
        return max((e['data']['seq'] for e in helper.events if e['event'] == 'stream.frame'), default=0)

    helper.request(HELLO)
    got = ask('stream.start', pid=os.getpid(), window_id=window.hwnd, max_side=320)
    checks.expect(got.get('result') == {'window_id': window.hwnd, 'capturer_pid': helper.proc.pid, 'replaced': False},
                  'desktop stream.start of the test window', f'answer {got!r:.300}')
    first = frame_after(0, 3)
    size = image_size(base64.b64decode(first.get('jpeg', '')), 'jpeg')
    checks.expect(first.get('window_id') == window.hwnd and first.get('change_ratio') == 1 and first.get('downscaled') is False
                  and size == (first.get('width'), first.get('height')) and max(size) <= 320
                  and first.get('bounds') == target['bounds'],
                  'desktop: the first stream.frame is a whole JPEG within max_side of the window\'s bounds',
                  f'frame {dict(first, jpeg=len(first.get("jpeg", "")))!r:.300}, decoded size {size}')
    window.label(OCR_LINES)
    try:
        changed = frame_after(first.get('seq', 0), 3)
    finally:
        window.label(None)
    checks.expect(changed.get('window_id') == window.hwnd and 0.01 <= changed.get('change_ratio', 0) <= 1,
                  'desktop: lines painted in the window give another stream.frame',
                  f'change_ratio {changed.get("change_ratio")!r}')
    got = ask('stream.start', pid=os.getpid(), window_id=window.second, max_fps=0.5)
    moved = frame_after(changed.get('seq', 0), 3, window.second)
    checks.expect(got.get('result', {}).get('replaced') is True and moved.get('window_id') == window.second
                  and moved.get('change_ratio') == 1, 'desktop: stream.start on the second window moves the stream there',
                  f'answer {got!r:.200}, frame window {moved.get("window_id")}')
    got = ask('stream.stop')
    stopped_at = last_seq()
    window.label(OCR_LINES)
    try:
        late = frame_after(stopped_at, 1.5)
    finally:
        window.label(None)
    checks.expect(got.get('result') == {'stopped': True} and not late, 'desktop: nothing follows stream.stop',
                  f'answer {got!r:.200}, frame after it {bool(late)}')
    # The two independent samples must both decode after dropping everything that preceded them.
    got = ask('stream.start', pid=os.getpid(), window_id=window.hwnd, video=True, max_fps=30)
    checks.expect(got.get('ok') is True, 'desktop: WGC video starts on the isolated replay window')
    previous = stopped_at
    try:
        for label in (None, OCR_LINES):
            if label:
                window.label(label)
            event = helper.wait_event(lambda e: e['event'] in ('stream.video', 'stream.ended')
                                      and e['data']['window_id'] == window.hwnd
                                      and e['data'].get('seq', previous + 1) > previous, 5)
            frame = event['data'] if event else {}
            raw = base64.b64decode(frame.get('avc', ''))
            units = {nal[0] & 31 for nal in raw.split(b'\0\0\1')[1:] if nal}
            print(f'note: WGC AVC {frame.get("width")}x{frame.get("height")}, {len(raw)} bytes, '
                  f'NAL types {sorted(units)}, reason {frame.get("reason")}', flush=True)
            checks.expect({7, 8, 5} <= units and frame.get('bounds') == target['bounds'],
                          'desktop: independent H.264 key picture with SPS, PPS and the isolated window bounds')
            if not raw:
                break
            previous = frame['seq']
        if raw:
            # A move alone keeps the window's pictures going, each with the bounds the window has after it.
            original = physical_rect(window.hwnd)
            try:
                place(window.hwnd, original['x'] + 40, original['y'] + 30)
                time.sleep(0.3)  # moved and composed
                listed = ask('windows.list', pid=os.getpid()).get('result', {}).get('windows', [])
                now = next((w['bounds'] for w in listed if w['window_id'] == window.hwnd), None)
                after = max((e['data']['seq'] for e in helper.events if e['event'] == 'stream.video'), default=previous)
                window.label(None)
                event = helper.wait_event(lambda e: e['event'] in ('stream.video', 'stream.ended')
                                          and e['data']['window_id'] == window.hwnd
                                          and e['data'].get('seq', after + 1) > after, 5)
                moved = event['data'] if event and event['event'] == 'stream.video' else {}
                checks.expect(now is not None and now != target['bounds'] and moved.get('bounds') == now,
                              'desktop: a stream.video after the window moved carries its bounds after the move',
                              f'frame bounds {moved.get("bounds")}, window bounds {now}, event {event and event["event"]}')
            finally:
                place(window.hwnd, original['x'], original['y'])
    finally:
        window.label(None)
        ask('stream.stop')
    noise = NoiseWindow()
    try:
        time.sleep(0.5)  # painted and composed
        got = ask('stream.start', pid=os.getpid(), window_id=noise.hwnd, quality=1)
        frame = frame_after(stopped_at, 3, noise.hwnd)
        print(f'note: desktop stream.frame of the noise window: {frame.get("width")}x{frame.get("height")}, '
              f'{len(frame.get("jpeg", "")) * 3 // 4} bytes, downscaled {frame.get("downscaled")}', flush=True)
        checks.expect(got.get('ok') is True and frame.get('window_id') == noise.hwnd
                      and max(frame.get('width', 0), frame.get('height', 0)) <= 1280,
                      'desktop stream.frame of the noise window within 1280', f'answer {got!r:.200}')
    finally:
        noise.close()
    ended = helper.wait_event(lambda e: e['event'] == 'stream.ended', 3)
    checks.expect(ended is not None and ended['data'] == {'window_id': noise.hwnd, 'reason': 'window_gone'},
                  'desktop: the noise window closing gives stream.ended window_gone', f'event {ended!r:.200}')
    got = ask('stream.stop')
    checks.expect(got.get('result') == {'stopped': False}, 'desktop stream.stop after the window went', f'answer {got!r:.200}')
    finish(helper, checks, 'desktop stream session')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--exe', type=Path, default=EXE)
    args = parser.parse_args(argv)
    if not args.exe.is_file():
        print(f'HELPER-WIN: FAIL no helper at {args.exe}; run build.bat')
        return 1
    checks = Checks()
    helper_imports(args.exe, checks)
    no_build_path(args.exe, checks)
    crash_report(args.exe, checks)
    os.environ['AC_HELPER_MODELS_DIR'] = str(MODELS)
    window = TestWindow()
    scratch = tempfile.TemporaryDirectory()
    try:
        target = find_test_window(args.exe, window, checks)
        wavs = speak(checks, Path(scratch.name))
        # Before replay_ok, whose apps.activate gives the replay the foreground.
        if target:
            desktop(args.exe, checks, window, target)
            click_target(args.exe, checks, window)
            console_jump(args.exe, checks)
            voice_download(args.exe, checks, wavs)
        browser_tab(args.exe, checks, target, window)
        voice(args.exe, checks)
        voice_wav(args.exe, checks, Path(scratch.name))
        voice_model(args.exe, checks)
        input_probe(args.exe, checks)
        # Before replay_ok and voice_spoken, which then find the model in MODELS.
        recognizer(args.exe, checks, wavs)
        voice_spoken(args.exe, checks, wavs)
        voice_silence(args.exe, checks, wavs, Path(scratch.name))
        voice_cancel(args.exe, checks, wavs)
        voice_damaged(args.exe, checks, Path(scratch.name))
        voice_mirror(args.exe, checks)
        voice_idle(args.exe, checks, wavs)
        replay_ok(args.exe, checks, target, window)
        control_endpoint(args.exe, checks)
        permission_requests(args.exe, checks)
        replay_bad(args.exe, checks)
        edge_cases(args.exe, checks)
        session_rules(args.exe, checks)
        stream_rules(args.exe, checks, window)
    finally:
        end_helpers()
        window.close()
        scratch.cleanup()
    print(f'HELPER-WIN: {checks.total} checks, {checks.skipped} skipped, {checks.failed} failed')
    return 1 if checks.failed else 0


if __name__ == '__main__':
    sys.exit(main())
