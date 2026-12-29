// The C12 op table and the interface between the session layer (main.cpp) and the ops.
#pragma once

#include <atomic>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "json.h"
#include "ops_table.generated.h"

struct Outcome {
    bool ok = true;
    json::Value result;
    std::string code;
    std::string message;  // for logs; never holds what the op read
    bool retryable = false;
    std::function<void()> answered;  // runs under the session lock right after the success answer is written
};

Outcome success(json::Value result);
Outcome failure(std::string code, std::string message, bool retryable = false);

// Runs on its own thread; params already passed params_problem.
using Handler = Outcome (*)(const json::Value& params);

struct Request {
    // False once answered: by its handler, a cancel or the shutdown.
    std::atomic<bool> open{true};
    bool committed = false;  // past its commit point, from which a cancel no longer stops it; under the session lock
    std::atomic<bool> stop{false};  // a cancel came after the commit point: a multistep action stops at its next step
};

// Of the handler running on this thread; work it hands to another thread takes it along.
std::shared_ptr<Request> this_request();
// Right before an op's side effect. True: no cancel stops it from now on. False: it was answered, and must not act.
bool commit(Request& request);

// The op a crash on this thread is logged with, from the op table; nullptr for none.
void set_crash_op(const char* op);
const char* crash_op();

using OpSpec = c12_generated::Op;

inline bool on_windows(const OpSpec& op) { return op.platforms != c12_generated::Platforms::mac; }
inline bool on_windows(const c12_generated::Event& event) { return event.platforms != c12_generated::Platforms::mac; }
const OpSpec* find_op(const std::string& name);
// The first problem of params against the op's params and params_one_of; empty when they fit.
std::string params_problem(const OpSpec& op, const json::Value& params);

Handler find_handler(const std::string& name);
// ac-helper.exe --console-of <pid>: prints pid's console window (0: none) and title; exit 1 when it cannot attach.
int console_of(const wchar_t* pid);

// Written only while live holds, checked under the session lock: nothing follows the answer that turned it off.
void send_event(const char* name, json::Value data, const std::atomic<bool>& live);

// ops_attention.cpp
void start_watches();
Outcome attention_sample(const json::Value& params);
Outcome presence_watch(const json::Value& params);
Outcome input_modifiers(const json::Value& params);
Outcome input_watch(const json::Value& params);
Outcome workspace_watch(const json::Value& params);
bool keyboard_watched();

// ops_system.cpp
Outcome system_usage(const json::Value& params);
// One instance of the GPU Engine counters: pid_<pid>_luid_<high>_<low>_phys_<n>_eng_<n>_engtype_<kind>.
struct GpuEngineUse {
    std::wstring instance;
    double percent;
};
// Renewed at most once a second; nullopt before a second collection or without the counters.
std::optional<std::vector<GpuEngineUse>> gpu_engine_use();

// ops_capture.cpp
Outcome capture_window(const json::Value& params);
// Top-down rows of premultiplied BGRA, width * 4 bytes each.
struct Pixels {
    unsigned width = 0, height = 0;
    std::vector<unsigned char> data;
};
// Empty on success, else why not. The calling thread has joined COM.
std::string grab_window(void* window, Pixels& out);
struct IWICBitmap;
struct IWICImagingFactory;
struct IWICBitmapSource;
bool bitmap_of(IWICImagingFactory* factory, const Pixels& pixels, IWICBitmap** out);
bool fit(IWICImagingFactory* factory, IWICBitmapSource* source, unsigned width, unsigned height, Pixels& out);

// ops_ocr.cpp
Outcome ocr_recognize(const json::Value& params);

// ops_control.cpp
Outcome control_listen(const json::Value& params);
Outcome control_respond(const json::Value& params);
void control_stop();

// ops_control_ui.cpp
// Waits a little for the act at hand, which its request's stop ends, and lets none begin after it.
void control_rest();

// ops_voice.cpp
Outcome speech_model(const json::Value& params);
Outcome mic_devices(const json::Value& params);
Outcome audio_outputs(const json::Value& params);
Outcome mic_start(const json::Value& params);
Outcome mic_pause(const json::Value& params);
Outcome mic_stop(const json::Value& params);
Outcome ptt_register(const json::Value& params);
Outcome ptt_unregister(const json::Value& params);
// On the watch thread: whether a hold is down after the key. held has still_held's bits.
bool ptt_key(unsigned vkey, unsigned flags, bool modifier, unsigned held);
// Whether a hold is down; one whose release went to another desktop ends here.
bool ptt_holding();
void ptt_lock();
bool ptt_is(unsigned vk, bool ctrl, bool alt, bool shift);
