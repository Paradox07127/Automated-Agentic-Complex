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

// What one op answers: a result object, or an error.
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

// Runs on its own thread; params already passed params_error.
using Handler = Outcome (*)(const json::Value& params);

// One request in flight (main.cpp), from dispatch to its one answer.
struct Request {
    // Until it is answered, by its handler, a cancel or the shutdown; events of this request alone (speech.download)
    // go out while it holds.
    std::atomic<bool> open{true};
    bool committed = false;  // past its commit point, from which a cancel no longer stops it; under the session lock
    std::atomic<bool> stop{false};  // a cancel came after the commit point: a multistep action stops at its next step
};

// The request of the handler running on this thread; work the handler hands to another thread takes it along.
std::shared_ptr<Request> this_request();
// The commit point of an op that main.cpp's commits_itself names, right before its side effect. True:
// no cancel stops the request from now on, and it answers what its handler returns. False: it has been answered
// already (cancelled, shut down, or given up by its handler); the effect must not happen and what the handler opened
// is taken down. Every other op commits as it starts.
bool commit(Request& request);

// One op of protocol/C12-platform-helper/ops.json, from the generated table.
using OpSpec = c12_generated::Op;

// Its platforms hold windows.
inline bool on_windows(const OpSpec& op) { return op.platforms != c12_generated::Platforms::mac; }
inline bool on_windows(const c12_generated::Event& event) { return event.platforms != c12_generated::Platforms::mac; }
const OpSpec* find_op(const std::string& name);
// Empty when params fit the op's ops.json params, else the first problem.
std::string params_error(const OpSpec& op, const json::Value& params);

// The handler of an op this helper implements, else nullptr (ops_win32.cpp).
Handler find_handler(const std::string& name);
// ac-helper.exe --console-of <pid>, which console.focus starts: prints the console window of pid's console (a number,
// 0 when it has none) and, on the next line, the console's title; exit 1 when it cannot attach to that console.
int console_of(const wchar_t* pid);

// Writes one event while live holds, checked under the session lock (main.cpp), so that nothing follows the answer
// that turned live off.
void send_event(const char* name, json::Value data, const std::atomic<bool>& live);

// ops_attention.cpp: the thread that receives the watches' notifications and counts input; main starts it.
void start_watches();
Outcome attention_sample(const json::Value& params);
Outcome presence_watch(const json::Value& params);
Outcome input_modifiers(const json::Value& params);
Outcome input_watch(const json::Value& params);
Outcome workspace_watch(const json::Value& params);
// The watch window's keyboard Raw Input is registered; ptt.register needs it.
bool keyboard_watched();

// ops_system.cpp
Outcome system_usage(const json::Value& params);
// One instance of the GPU Engine counters, pid_<pid>_luid_<high>_<low>_phys_<n>_eng_<n>_engtype_<kind>, and its
// Utilization Percentage.
struct GpuEngineUse {
    std::wstring instance;
    double percent;
};
// Every GPU engine's use by each process since the collection before, which a read under 1 s after it does not
// renew; nullopt before a second collection or without the counters. attention.sample and system.usage share it.
std::optional<std::vector<GpuEngineUse>> gpu_engine_use();

// ops_capture.cpp
Outcome capture_window(const json::Value& params);
// The process ends the stream's capture session with it; shutdown needs no call.
Outcome stream_start(const json::Value& params);
Outcome stream_stop(const json::Value& params);
// Top-down rows of premultiplied BGRA, width * 4 bytes each.
struct Pixels {
    unsigned width = 0, height = 0;
    std::vector<unsigned char> data;
};
// One frame of the window (an HWND) without the cursor; empty on success, else why not. The calling thread has joined
// COM.
std::string grab_window(void* window, Pixels& out);
struct IWICImagingFactory;
struct IWICBitmapSource;
// source as Pixels, scaled to width x height (Fant) when its size differs.
bool fit(IWICImagingFactory* factory, IWICBitmapSource* source, unsigned width, unsigned height, Pixels& out);

// ops_ocr.cpp
Outcome ocr_recognize(const json::Value& params);

// ops_control.cpp. control_stop closes the endpoint; main calls it before exiting.
Outcome control_listen(const json::Value& params);
Outcome control_respond(const json::Value& params);
void control_stop();

// ops_voice.cpp
Outcome speech_model(const json::Value& params);
Outcome speech_fetch(const json::Value& params);
Outcome mic_devices(const json::Value& params);
Outcome mic_start(const json::Value& params);
Outcome mic_stop(const json::Value& params);
Outcome ptt_register(const json::Value& params);
Outcome ptt_unregister(const json::Value& params);
// Every keyboard Raw Input of the watch window, on its thread: RAWKEYBOARD's VKey and Flags, whether the key is a
// modifier, and the modifiers held after it (still_held's bits); whether a hold is down after it.
bool ptt_key(unsigned vkey, unsigned flags, bool modifier, unsigned held);
// Whether a hold is down; one whose key is up, its release gone to another desktop, ends first as that release ends it.
bool ptt_holding();
// The session locks: a hold that is down ends.
void ptt_lock();
// The registered push-to-talk combo is the virtual key vk with exactly these modifiers.
bool ptt_is(unsigned vk, bool ctrl, bool alt, bool shift);
// ac-helper.exe --transcribe <wav>: the replay's check of the recognizer on a 16 kHz WAV, downloading the model when it
// is missing; prints {"text": ...} and returns the exit code.
int transcribe_file(const wchar_t* wav);
