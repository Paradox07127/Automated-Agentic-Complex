// control.listen and control.respond, with the control.request event: a named pipe whose DACL
// admits this user alone, local clients only. Each connection carries one request of at most 64 KiB from a process of
// this user; at most 4 connections read their request at once. The request goes to the main process; control.respond
// writes the answer and closes it.
#define NOMINMAX
#include <windows.h>
#include <sddl.h>

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <exception>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"

namespace {

constexpr size_t kMaxLineBytes = c12_generated::limits::control_listen_line_bytes;
constexpr int kMaxReading = 4;
constexpr ULONGLONG kIoMs = 1500;  // under control.respond's timeout_ms, so that a stuck client answers conn_gone
constexpr DWORD kPipeBuffer = 65536;
constexpr wchar_t kPipePrefix[] = L"\\\\.\\pipe\\";

// A connection whose request went out and waits for control.respond; done is set once the answer is written.
struct Waiting {
    HANDLE pipe;
    HANDLE done;
};

std::atomic<bool> g_live{false};  // control.request events go out
// Held while reading or changing everything below.
std::mutex g_lock;
bool g_taken = false;  // a control.listen succeeded or is past its first check
std::wstring g_name;
std::string g_token;
std::vector<BYTE> g_user;                  // this process's TOKEN_USER
PSECURITY_DESCRIPTOR g_security = nullptr;  // this user only; kept for every pipe instance
HANDLE g_first = nullptr;                   // control.listen's instance until the accept thread takes it
HANDLE g_stop = nullptr;                    // set by control_stop
int g_reading = 0;
int64_t g_last_conn = 0;
std::map<int64_t, Waiting> g_waiting;

Outcome unavailable(std::string why) { return failure("endpoint_unavailable", std::move(why)); }

std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    int count = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(count > 0 ? count : 0), L'\0');
    if (count > 0) MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), count);
    return out;
}

// \\.\pipe\ and a name without a backslash, 256 characters in all (CreateNamedPipe's rules).
bool pipe_name(const std::wstring& name) {
    size_t prefix = std::wcslen(kPipePrefix);
    return name.size() > prefix && name.size() <= 256 && _wcsnicmp(name.c_str(), kPipePrefix, prefix) == 0 &&
           name.find(L'\\', prefix) == std::wstring::npos && name.find(L'\0') == std::wstring::npos;
}

// The TOKEN_USER of process's token; empty when it cannot be read.
std::vector<BYTE> token_user(HANDLE process) {
    std::vector<BYTE> user;
    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return user;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    user.resize(size);
    if (size == 0 || !GetTokenInformation(token, TokenUser, user.data(), size, &size)) user.clear();
    CloseHandle(token);
    return user;
}

PSID sid_of(const std::vector<BYTE>& user) {
    return reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid;
}

// A protected DACL with one ACE, user, with all access; nullptr when it cannot be made.
PSECURITY_DESCRIPTOR only_user(const std::vector<BYTE>& user) {
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(sid_of(user), &sid)) return nullptr;
    std::wstring sddl = std::wstring(L"D:P(A;;GA;;;") + sid + L")";
    LocalFree(sid);
    PSECURITY_DESCRIPTOR security = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &security, nullptr)) {
        return nullptr;
    }
    return security;
}

// INVALID_HANDLE_VALUE on failure, GetLastError telling why.
HANDLE make_instance(const std::wstring& name, PSECURITY_DESCRIPTOR security, bool first) {
    SECURITY_ATTRIBUTES attributes{sizeof attributes, security, FALSE};
    return CreateNamedPipeW(name.c_str(),
                            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                            PIPE_UNLIMITED_INSTANCES, kPipeBuffer, kPipeBuffer, 0, &attributes);
}

// One overlapped read or write that must finish by deadline (GetTickCount64); false on failure or the time running
// out, which cancels it.
bool transfer(HANDLE pipe, HANDLE event, bool write, void* data, DWORD size, ULONGLONG deadline, DWORD& moved) {
    OVERLAPPED io{};
    io.hEvent = event;
    ResetEvent(event);
    moved = 0;
    BOOL done = write ? WriteFile(pipe, data, size, nullptr, &io) : ReadFile(pipe, data, size, nullptr, &io);
    if (!done && GetLastError() != ERROR_IO_PENDING) return false;
    ULONGLONG now = GetTickCount64();
    DWORD wait = now < deadline ? static_cast<DWORD>(deadline - now) : 0;
    if (WaitForSingleObject(event, wait) != WAIT_OBJECT_0) CancelIoEx(pipe, &io);
    return GetOverlappedResult(pipe, &io, &moved, TRUE) != 0;
}

bool write_all(HANDLE pipe, HANDLE event, std::string bytes, ULONGLONG deadline) {
    size_t offset = 0;
    while (offset < bytes.size()) {
        DWORD chunk = static_cast<DWORD>(bytes.size() - offset < kPipeBuffer ? bytes.size() - offset : kPipeBuffer);
        DWORD wrote = 0;
        if (!transfer(pipe, event, true, bytes.data() + offset, chunk, deadline, wrote) || wrote == 0) return false;
        offset += wrote;
    }
    return true;
}

// One line of at most kMaxLineBytes before its newline, within kIoMs; false on a longer line, the time running out or
// the end of the stream.
bool read_line(HANDLE pipe, HANDLE event, std::string& line) {
    ULONGLONG deadline = GetTickCount64() + kIoMs;
    std::string data;
    char buffer[4096];
    for (;;) {
        size_t newline = data.find('\n');
        if (newline != std::string::npos) {
            if (newline > kMaxLineBytes) return false;
            line = data.substr(0, newline);
            return true;
        }
        if (data.size() > kMaxLineBytes) return false;
        DWORD got = 0;
        if (!transfer(pipe, event, false, buffer, sizeof buffer, deadline, got) || got == 0) return false;
        data.append(buffer, got);
    }
}

// The client is a process of this user.
bool same_user(HANDLE pipe, const std::vector<BYTE>& user) {
    ULONG pid = 0;
    if (!GetNamedPipeClientProcessId(pipe, &pid)) return false;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return false;
    std::vector<BYTE> theirs = token_user(process);
    CloseHandle(process);
    return !theirs.empty() && EqualSid(sid_of(theirs), sid_of(user));
}

// Constant-time comparison of two byte strings (avoids early exit on first mismatch).
bool constant_time_equal(const std::string& expected, const std::string& actual) {
    volatile unsigned char diff =
        expected.size() == actual.size() ? static_cast<unsigned char>(0) : static_cast<unsigned char>(1);
    const size_t expected_len = expected.size();
    const size_t actual_len = actual.size();
    for (size_t i = 0; i < expected_len; ++i) {
        unsigned char a = static_cast<unsigned char>(expected[i]);
        unsigned char b = i < actual_len ? static_cast<unsigned char>(actual[i]) : static_cast<unsigned char>(0);
        diff = static_cast<unsigned char>(diff | static_cast<unsigned char>(a ^ b));
    }
    return diff == 0;
}

// Extracts the last value of key (matching json::Value::get) and removes every occurrence of key from obj.
bool take_field(json::Value& obj, const std::string& key, json::Value& out) {
    bool found = false;
    size_t write = 0;
    for (size_t read = 0; read < obj.keys.size(); ++read) {
        if (obj.keys[read] == key) {
            out = std::move(obj.values[read]);
            found = true;
        } else {
            if (write != read) {
                obj.keys[write] = std::move(obj.keys[read]);
                obj.values[write] = std::move(obj.values[read]);
            }
            ++write;
        }
    }
    if (found) {
        obj.keys.resize(write);
        obj.values.resize(write);
    }
    return found;
}

void stop_reading(HANDLE pipe, HANDLE event) {
    CloseHandle(pipe);
    CloseHandle(event);
    std::lock_guard<std::mutex> hold(g_lock);
    --g_reading;
}

// Until control.respond has answered conn or the client hangs up first; more bytes from the client are dropped.
void wait_answer(int64_t conn, HANDLE pipe, HANDLE done, HANDLE event) {
    for (;;) {
        OVERLAPPED io{};
        io.hEvent = event;
        ResetEvent(event);
        char scratch[512];
        DWORD got = 0;
        BOOL read = ReadFile(pipe, scratch, sizeof scratch, nullptr, &io);
        if (read || GetLastError() == ERROR_IO_PENDING) {
            HANDLE either[2] = {event, done};
            if (WaitForMultipleObjects(2, either, FALSE, INFINITE) == WAIT_OBJECT_0 + 1) {
                CancelIoEx(pipe, &io);
                GetOverlappedResult(pipe, &io, &got, TRUE);
                break;
            }
            if (GetOverlappedResult(pipe, &io, &got, FALSE) && got > 0) continue;
        }
        // Hung up: control.respond answers conn_gone from now on, unless it is writing already.
        bool answering;
        {
            std::lock_guard<std::mutex> hold(g_lock);
            answering = g_waiting.erase(conn) == 0;
        }
        if (answering) WaitForSingleObject(done, INFINITE);
        break;
    }
    CloseHandle(pipe);
    CloseHandle(done);
    CloseHandle(event);
}

void serve(HANDLE pipe) {
    std::vector<BYTE> user;
    std::string expected_token;
    {
        std::lock_guard<std::mutex> hold(g_lock);
        user = g_user;
        expected_token = g_token;
    }
    HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!event) {
        CloseHandle(pipe);
        std::lock_guard<std::mutex> hold(g_lock);
        --g_reading;
        return;
    }
    std::string line;
    json::Value request;
    if (!same_user(pipe, user) || !read_line(pipe, event, line) || !json::parse(line, request) ||
        request.type != json::Type::Obj) {
        return stop_reading(pipe, event);
    }
    json::Value provided;
    bool has_token = take_field(request, "token", provided);
    if (!expected_token.empty()) {
        if (!has_token || provided.type != json::Type::Str || !constant_time_equal(expected_token, provided.s)) {
            json::Value err = json::object();
            err.set("code", json::str("unauthorized"));
            err.set("message", json::str("Desktop control authentication failed"));
            err.set("retryable", json::boolean(false));
            json::Value reply = json::object();
            const json::Value* req_id = request.get("id");
            reply.set("id", req_id ? *req_id : json::null());
            reply.set("error", std::move(err));
            write_all(pipe, event, json::dump(reply) + "\n", GetTickCount64() + kIoMs);
            return stop_reading(pipe, event);
        }
    }
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    int64_t conn = 0;
    {
        // The slot is for reading: the main process bounds the requests it runs and lets desktop_cancel past them.
        std::lock_guard<std::mutex> hold(g_lock);
        --g_reading;
        if (done && g_live) {
            conn = ++g_last_conn;
            g_waiting[conn] = Waiting{pipe, done};
        }
    }
    if (conn == 0) {
        if (done) CloseHandle(done);
        CloseHandle(pipe);
        CloseHandle(event);
        return;
    }
    json::Value data = json::object();
    data.set("conn", json::integer(conn));
    data.set("request", std::move(request));
    send_event("control.request", std::move(data), g_live);
    wait_answer(conn, pipe, done, event);
}

// A connected instance is served on its own thread, or closed when kMaxReading connections read already.
void admit(HANDLE pipe) {
    {
        std::lock_guard<std::mutex> hold(g_lock);
        if (!g_live || g_reading >= kMaxReading) {
            CloseHandle(pipe);
            return;
        }
        ++g_reading;
    }
    try {
        std::thread(serve, pipe).detach();
    } catch (const std::exception&) {
        CloseHandle(pipe);
        std::lock_guard<std::mutex> hold(g_lock);
        --g_reading;
    }
}

void accept_loop(HANDLE pipe, std::wstring name, PSECURITY_DESCRIPTOR security, HANDLE stop) {
    HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    while (event && pipe != INVALID_HANDLE_VALUE) {
        OVERLAPPED io{};
        io.hEvent = event;
        ResetEvent(event);
        bool connected = ConnectNamedPipe(pipe, &io) != 0;
        DWORD error = connected ? ERROR_SUCCESS : GetLastError();
        if (error == ERROR_IO_PENDING) {
            HANDLE either[2] = {event, stop};
            DWORD moved = 0;
            if (WaitForMultipleObjects(2, either, FALSE, INFINITE) != WAIT_OBJECT_0) {
                CancelIoEx(pipe, &io);
                GetOverlappedResult(pipe, &io, &moved, TRUE);
                break;
            }
            connected = GetOverlappedResult(pipe, &io, &moved, FALSE) != 0;
        } else if (error == ERROR_PIPE_CONNECTED) {
            connected = true;
        }
        // The next instance before this one is handed on: the name keeps a listening instance of this helper.
        HANDLE next = make_instance(name, security, false);
        if (next == INVALID_HANDLE_VALUE) {
            std::fprintf(stderr, "ac-helper: control.listen could not make another pipe instance (%lu)\n",
                         GetLastError());
            std::fflush(stderr);
        }
        if (connected) {
            admit(pipe);
        } else {
            CloseHandle(pipe);
        }
        pipe = next;
    }
    if (pipe != INVALID_HANDLE_VALUE) CloseHandle(pipe);
    if (event) CloseHandle(event);
}

// control.listen's answer is out: connections are taken from now on, so control.request follows it.
void start_accepting() {
    std::lock_guard<std::mutex> hold(g_lock);
    if (!g_first) return;
    g_live = true;
    try {
        std::thread(accept_loop, g_first, g_name, g_security, g_stop).detach();
        g_first = nullptr;
    } catch (const std::exception&) {
        g_live = false;
        std::fprintf(stderr, "ac-helper: control.listen could not start its accept thread\n");
        std::fflush(stderr);
    }
}

Outcome listen(const std::wstring& name, std::string token) {
    if (!pipe_name(name)) return unavailable("the endpoint is not a name \\\\.\\pipe\\<name>");
    std::vector<BYTE> user = token_user(GetCurrentProcess());
    PSECURITY_DESCRIPTOR security = user.empty() ? nullptr : only_user(user);
    if (!security) return unavailable("no DACL of this user could be made");
    HANDLE stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE pipe = stop ? make_instance(name, security, true) : INVALID_HANDLE_VALUE;
    if (pipe == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        if (stop) CloseHandle(stop);
        LocalFree(security);
        if (error == ERROR_ACCESS_DENIED || error == ERROR_PIPE_BUSY) {
            return failure("already_running", "another process listens on the endpoint");
        }
        return unavailable("the pipe could not be made (" + std::to_string(error) + ")");
    }
    if (!commit(*this_request())) {
        CloseHandle(pipe);
        CloseHandle(stop);
        LocalFree(security);
        return failure("cancelled", "the request was answered before the endpoint took effect");
    }
    std::lock_guard<std::mutex> hold(g_lock);
    g_name = name;
    g_token = std::move(token);
    g_user = std::move(user);
    g_security = security;
    g_first = pipe;
    g_stop = stop;
    return success(json::object());
}

}  // namespace

Outcome control_listen(const json::Value& params) {
    std::string token;
    if (const json::Value* raw_token = params.get("token")) {
        if (raw_token->type != json::Type::Str || raw_token->s.empty()) {
            return failure("bad_request", "token must be a non-empty string");
        }
        token = raw_token->s;
    }
    {
        std::lock_guard<std::mutex> hold(g_lock);
        if (g_taken) return failure("already_running", "this helper listens already");
        g_taken = true;
    }
    const std::string& endpoint = params.get("endpoint")->s;
    Outcome out = listen(wide(endpoint), std::move(token));
    if (!out.ok) {
        std::lock_guard<std::mutex> hold(g_lock);
        g_taken = false;
        return out;
    }
    out.result.set("endpoint", json::str(endpoint));
    out.answered = start_accepting;
    return out;
}

Outcome control_respond(const json::Value& params) {
    int64_t conn = params.get("conn")->i;
    Waiting found{};
    {
        std::lock_guard<std::mutex> hold(g_lock);
        auto it = g_waiting.find(conn);
        if (it == g_waiting.end()) {
            return failure("conn_gone", "connection " + std::to_string(conn) + " is closed or already answered");
        }
        found = it->second;
        g_waiting.erase(it);
    }
    HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    bool wrote = event && write_all(found.pipe, event, json::dump(*params.get("response")) + "\n",
                                    GetTickCount64() + kIoMs);
    if (event) CloseHandle(event);
    SetEvent(found.done);  // the connection's thread closes it
    if (!wrote) return failure("conn_gone", "connection " + std::to_string(conn) + " hung up");
    json::Value result = json::object();
    result.set("sent", json::boolean(true));
    return success(std::move(result));
}

void control_stop() {
    std::lock_guard<std::mutex> hold(g_lock);
    g_live = false;
    g_token.clear();
    if (g_stop) SetEvent(g_stop);
}
