// The session layer of protocol/C12-platform-helper: NDJSON on stdin and stdout, errors, hello, cancel and exit.
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <cwchar>
#include <deque>
#include <exception>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "crash.h"
#include "json.h"
#include "ops.h"

namespace {

HANDLE g_stdout = nullptr;
// Held while writing to stdout and while using g_running and g_ready: one answer each, none after the shutdown's.
std::mutex g_lock;
std::map<int64_t, std::shared_ptr<Request>> g_running;  // each request whose handler has not answered yet
// By in_order's queue, under g_lock: its jobs, the first of them at work and moved out.
std::map<std::string, std::deque<std::function<void()>>> g_queues;
thread_local std::shared_ptr<Request> t_request;
thread_local const char* t_op = nullptr;
bool g_ready = false;                      // hello answered
int64_t g_seq = 0;                         // the last event's seq
int64_t g_last_id = 0;                     // the highest request id read so far; only the stdin loop uses it

bool is_session_op(const char* name) {
    return std::strcmp(name, "hello") == 0 || std::strcmp(name, "cancel") == 0 || std::strcmp(name, "shutdown") == 0;
}

// False, with nothing written, when the line would be longer than max_line_bytes.
bool write_message(const json::Value& message) {
    std::string line = json::dump(message);
    line += '\n';
    if (line.size() > c12_generated::max_line_bytes) return false;
    DWORD wrote = 0;
    WriteFile(g_stdout, line.data(), static_cast<DWORD>(line.size()), &wrote, nullptr);
    return true;
}

void answer(int64_t id, const Outcome& out) {
    json::Value message = json::object({
        {"v", json::integer(c12_generated::protocol_version)},
        {"id", json::integer(id)},
        {"ok", json::boolean(out.ok)},
    });
    if (out.ok) {
        message.set("result", out.result);
    } else {
        json::Value error = json::object({{"code", json::str(out.code)}, {"message", json::str(out.message)}});
        if (out.retryable) error.set("retryable", json::boolean(true));
        message.set("error", std::move(error));
    }
    if (!write_message(message)) answer(id, failure("internal", "the answer is longer than max_line_bytes"));
}

[[noreturn]] void protocol_error(const char* why) {
    std::lock_guard<std::mutex> hold(g_lock);
    std::fprintf(stderr, "ac-helper: protocol error: %s\n", why);
    std::fflush(stderr);
    ExitProcess(2);
}

// Callers hold g_lock.
void hello(int64_t id, const json::Value& params) {
    int64_t asked = params.get("protocol")->i;
    if (asked != c12_generated::protocol_version) {
        answer(id, failure("protocol_mismatch",
                           "this helper speaks protocol " + std::to_string(c12_generated::protocol_version)));
        std::fprintf(stderr, "ac-helper: hello asked for protocol %lld; this helper speaks %lld\n",
                     static_cast<long long>(asked), static_cast<long long>(c12_generated::protocol_version));
        std::fflush(stderr);
        ExitProcess(3);
    }
    json::Value ops = json::array();
    for (const OpSpec& op : c12_generated::ops()) {
        if (is_session_op(op.name) || find_handler(op.name)) ops.push(json::str(op.name));
    }
    json::Value result = json::object({
        {"protocol", json::integer(c12_generated::protocol_version)},
        {"platform", json::str("windows")},
        {"pid", json::integer(GetCurrentProcessId())},
        {"ops", std::move(ops)},
    });
    json::Value events = json::array();
    for (const c12_generated::Event& event : c12_generated::events()) {
        if (find_handler(event.op)) events.push(json::str(event.name));
    }
    result.set("events", std::move(events));
    g_ready = true;
    answer(id, success(std::move(result)));
}

// The ops a cancel stops until they answer or commit() themselves; every other op commits as it comes in.
bool commits_itself(const std::string& op) {
    static const char* const names[] = {"ax.window_text",  "ax.window_tree", "capture.window", "ocr.recognize",
                                        "control.observe", "control.act",    "control.listen", "ax.watch",
                                        "mic.start",       "windows.nudge",  "control.input"};
    for (const char* name : names) {
        if (op == name) return true;
    }
    return false;
}

// The queue of an op that turns something on and off, nullptr for the others. The main process does not wait for the
// answer before it asks again, and what it asked last must hold.
const char* in_order(const std::string& op) {
    if (op == "ptt.unregister") return "ptt.register";
    static const char* const names[] = {"workspace.watch", "presence.watch", "input.watch",
                                        "input.actions",   "ax.watch",       "ptt.register"};
    for (const char* name : names) {
        if (op == name) return name;
    }
    return nullptr;
}

// Callers hold g_lock. A target past its commit point answers its real result after this.
void cancel(int64_t id, int64_t target) {
    auto found = g_running.find(target);
    bool stopped = found != g_running.end() && !found->second->committed;
    if (found != g_running.end() && found->second->committed) found->second->stop = true;
    if (stopped) {
        found->second->open = false;
        g_running.erase(found);
        answer(target, failure("cancelled", "cancelled by request " + std::to_string(id)));
    }
    json::Value result = json::object({{"cancelled", json::boolean(stopped)}});
    answer(id, success(std::move(result)));
}

// Callers hold g_lock, which is free meanwhile: the act at hand lets go what it holds and puts windows back as they were.
void rest() {
    for (const auto& running : g_running) {
        running.second->stop = true;
        if (!running.second->committed) running.second->open = false;
    }
    g_lock.unlock();
    control_rest();
    g_lock.lock();
}

// Callers hold g_lock. Every request in flight gets its one answer before the shutdown answer.
[[noreturn]] void shutdown(int64_t id) {
    rest();
    for (const auto& running : g_running) {
        running.second->open = false;
        answer(running.first, failure("cancelled", "the helper is shutting down"));
    }
    g_running.clear();
    answer(id, success(json::object()));
    control_stop();
    ExitProcess(0);
}

int crash_text(char* line) { return wsprintfA(line, " op=%s", t_op ? t_op : "none"); }

// The replay's switch AC_HELPER_FAULT=<op>: as a request of op starts on its thread, it faults there.
void probe_crash(const char* op) {
    char asked[96];
    const DWORD length = GetEnvironmentVariableA("AC_HELPER_FAULT", asked, sizeof asked);
    if (length && length < sizeof asked && std::strcmp(asked, op) == 0) *reinterpret_cast<volatile int*>(0x10ull) = 1;
}

void run(int64_t id, const char* op, Handler handler, json::Value params) {
    {
        std::lock_guard<std::mutex> hold(g_lock);
        auto found = g_running.find(id);
        if (found == g_running.end()) return;  // cancelled before it started
        t_request = found->second;
    }
    t_op = op;
    probe_crash(op);
    Outcome out;
    try {
        out = handler(params);
    } catch (const std::exception& e) {
        std::fprintf(stderr, "ac-helper: an op threw: %s\n", e.what());
        std::fflush(stderr);
        out = failure("internal", "the op threw an exception");
    }
    std::lock_guard<std::mutex> hold(g_lock);
    if (!g_running.erase(id)) return;
    t_request->open = false;
    answer(id, out);
    if (out.ok && out.answered) out.answered();
}

// One request after the other: a job ends once its answer and `answered` are done.
void run_queue(const char* name) {
    std::unique_lock<std::mutex> hold(g_lock);
    for (auto& queue = g_queues[name]; !queue.empty(); queue.pop_front()) {
        std::function<void()> job = std::move(queue.front());
        hold.unlock();
        job();
        hold.lock();
    }
}

void dispatch(int64_t id, const std::string& name, const json::Value* params) {
    std::lock_guard<std::mutex> hold(g_lock);
    if (!g_ready && name != "hello") return answer(id, failure("not_ready", "the hello request has not been answered"));
    const OpSpec* op = find_op(name);
    if (!op) return answer(id, failure("unknown_op", "this helper does not know the op"));
    if (!params || params->type != json::Type::Obj) return answer(id, failure("bad_request", "params is not an object"));
    std::string problem = params_problem(*op, *params);
    if (!problem.empty()) return answer(id, failure("bad_request", problem));
    if (name == "hello") return hello(id, *params);
    if (name == "cancel") return cancel(id, params->get("target")->i);
    if (name == "shutdown") shutdown(id);
    Handler handler = find_handler(name);
    if (!handler) return answer(id, failure("unsupported", name + " is not implemented in the Windows helper"));
    auto request = g_running[id] = std::make_shared<Request>();
    request->committed = !commits_itself(name);
    std::function<void()> job = [id, op, handler, params = *params] { run(id, op->name, handler, params); };
    const char* queue = in_order(name);
    if (queue) {
        g_queues[queue].push_back(std::move(job));
        if (g_queues[queue].size() > 1) return;  // run_queue comes to it
        job = [queue] { run_queue(queue); };
    }
    try {
        std::thread(std::move(job)).detach();
    } catch (const std::exception&) {
        g_running.erase(id);
        if (queue) g_queues[queue].clear();
        answer(id, failure("internal", "cannot start a thread for the op"));
    }
}

void handle_line(const std::string& line) {
    if (line.find_first_not_of(" \t\r") == std::string::npos) return;
    json::Value message;
    if (!json::parse(line, message)) protocol_error("a line is not JSON");
    if (message.type != json::Type::Obj) protocol_error("a line is not a JSON object");
    const json::Value* v = message.get("v");
    if (!v || !v->is_number() || v->n != c12_generated::protocol_version) protocol_error("a message has no \"v\": 1");
    const json::Value* op = message.get("op");
    if (!op || op->type != json::Type::Str || message.get("ok") || message.get("event")) {
        protocol_error("a message from the main process is not a request");
    }
    const json::Value* id = message.get("id");
    if (!id || id->type != json::Type::Int || id->i <= 0) protocol_error("a request id is not a positive integer");
    if (id->i <= g_last_id) protocol_error("a request id is not above every earlier one");
    g_last_id = id->i;
    dispatch(id->i, op->s, message.get("params"));
}

}  // namespace

std::shared_ptr<Request> this_request() { return t_request; }

void set_crash_op(const char* op) { t_op = op; }

const char* crash_op() { return t_op; }

bool commit(Request& request) {
    std::lock_guard<std::mutex> hold(g_lock);
    if (!request.open) return false;
    request.committed = true;
    return true;
}

void send_event(const char* name, json::Value data, const std::atomic<bool>& live) {
    std::lock_guard<std::mutex> hold(g_lock);
    if (!live) return;
    json::Value message = json::object({
        {"v", json::integer(c12_generated::protocol_version)},
        {"event", json::str(name)},
        {"seq", json::integer(++g_seq)},
        {"data", std::move(data)},
    });
    if (!write_message(message)) {
        --g_seq;
        // The shell makes an error record of such a line (app/electron/src/main/child-faults.ts).
        std::fprintf(stderr, "fault %s %lld: dropped one that is longer than max_line_bytes\n", name, static_cast<long long>(std::time(nullptr)));
        std::fflush(stderr);
    }
}

int wmain(int argc, wchar_t** argv) {
    crash_install(argc, argv, "ac-helper", crash_text);
    if (argc == 3 && std::wcscmp(argv[1], L"--console-of") == 0) return console_of(argv[2]);
    // Window and screen coordinates in physical pixels.
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    start_watches();
    g_stdout = GetStdHandle(STD_OUTPUT_HANDLE);
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    std::string pending;
    size_t scanned = 0;  // pending[0, scanned) holds no newline
    std::vector<char> chunk(1 << 16);
    for (;;) {
        size_t newline = pending.find('\n', scanned);
        if (std::min(newline, pending.size()) >= c12_generated::max_line_bytes) {
            protocol_error("a line is longer than max_line_bytes");
        }
        if (newline == std::string::npos) {
            scanned = pending.size();
            DWORD got = 0;
            if (!ReadFile(input, chunk.data(), static_cast<DWORD>(chunk.size()), &got, nullptr) || got == 0) break;
            pending.append(chunk.data(), got);
            continue;
        }
        std::string line = pending.substr(0, newline);
        pending.erase(0, newline + 1);
        scanned = 0;
        handle_line(line);
    }
    if (pending.find_first_not_of(" \t\r") != std::string::npos) protocol_error("the last line has no newline");
    // stdin closed: a shutdown without an answer.
    std::lock_guard<std::mutex> hold(g_lock);
    rest();
    control_stop();
    ExitProcess(0);
}
