// control.listen, control.respond and control.request: a named pipe for local processes of this user alone.
#define NOMINMAX
#include <windows.h>
#include <sddl.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "win32.h"

namespace {

constexpr size_t kMaxLineBytes = c12_generated::limits::control_listen_line_bytes;
constexpr int kMaxReading = 4;
constexpr ULONGLONG kIoMs = 1500;  // under control.respond's timeout_ms, so that a stuck client answers conn_gone
constexpr DWORD kPipeBuffer = 65536;
constexpr wchar_t kPipePrefix[] = L"\\\\.\\pipe\\";

using win32::Handle;
using Microsoft::WRL::Wrappers::FileHandle;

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
FileHandle g_first;                         // control.listen's instance until the accept thread takes it
Handle g_stop;                              // set by control_stop
int g_reading = 0;
int64_t g_last_conn = 0;
std::map<int64_t, Waiting> g_waiting;

Outcome unavailable(std::string why) { return failure("endpoint_unavailable", std::move(why)); }

// \\.\pipe\ and a name without a backslash, 256 characters in all (CreateNamedPipe's rules).
bool pipe_name(const std::wstring& name) {
    size_t prefix = std::wcslen(kPipePrefix);
    return name.size() > prefix && name.size() <= 256 && _wcsnicmp(name.c_str(), kPipePrefix, prefix) == 0 &&
           name.find(L'\\', prefix) == std::wstring::npos && name.find(L'\0') == std::wstring::npos;
}

std::vector<BYTE> token_user(HANDLE process) {
    std::vector<BYTE> user;
    Handle token;
    if (!OpenProcessToken(process, TOKEN_QUERY, token.GetAddressOf())) return user;
    DWORD size = 0;
    GetTokenInformation(token.Get(), TokenUser, nullptr, 0, &size);
    user.resize(size);
    if (!GetTokenInformation(token.Get(), TokenUser, user.data(), size, &size)) user.clear();
    return user;
}

PSID sid_of(const std::vector<BYTE>& user) {
    return reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid;
}

PSECURITY_DESCRIPTOR only_user(const std::vector<BYTE>& user) {
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(sid_of(user), &sid)) return nullptr;
    std::wstring sddl = std::wstring(L"D:P(A;;GA;;;") + sid + L")";
    LocalFree(sid);
    PSECURITY_DESCRIPTOR security = nullptr;
    ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &security, nullptr);
    return security;
}

HANDLE make_instance(const std::wstring& name, PSECURITY_DESCRIPTOR security, bool first) {
    SECURITY_ATTRIBUTES attributes{sizeof attributes, security, FALSE};
    return CreateNamedPipeW(name.c_str(),
                            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                            PIPE_UNLIMITED_INSTANCES, kPipeBuffer, kPipeBuffer, 0, &attributes);
}

// False on failure or at deadline (a GetTickCount64 tick), which cancels it.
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
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(bytes.size() - offset, kPipeBuffer));
        DWORD wrote = 0;
        if (!transfer(pipe, event, true, bytes.data() + offset, chunk, deadline, wrote) || wrote == 0) return false;
        offset += wrote;
    }
    return true;
}

// False on a line over kMaxLineBytes, after kIoMs or at the end of the stream.
bool read_line(HANDLE pipe, HANDLE event, std::string& line) {
    ULONGLONG deadline = GetTickCount64() + kIoMs;
    std::string data;
    char buffer[4096];
    for (;;) {
        size_t newline = data.find('\n');
        if (std::min(newline, data.size()) > kMaxLineBytes) return false;
        if (newline != std::string::npos) {
            line = data.substr(0, newline);
            return true;
        }
        DWORD got = 0;
        if (!transfer(pipe, event, false, buffer, sizeof buffer, deadline, got) || got == 0) return false;
        data.append(buffer, got);
    }
}

bool same_user(HANDLE pipe, const std::vector<BYTE>& user) {
    ULONG pid = 0;
    if (!GetNamedPipeClientProcessId(pipe, &pid)) return false;
    std::vector<BYTE> theirs = token_user(win32::open_process(pid).Get());
    return !theirs.empty() && EqualSid(sid_of(theirs), sid_of(user));
}

// In constant time.
bool constant_time_equal(const std::string& expected, const std::string& actual) {
    volatile int diff = expected.size() != actual.size();
    for (size_t i = 0; i < expected.size(); ++i) diff = diff | (expected[i] ^ (i < actual.size() ? actual[i] : 0));
    return diff == 0;
}

// The last value of key, as json::Value::get gives it; every occurrence goes.
bool take_field(json::Value& obj, const std::string& key, json::Value& out) {
    bool found = false;
    for (auto at = obj.keys.begin(); (at = std::find(at, obj.keys.end(), key)) != obj.keys.end(); found = true) {
        auto value = obj.values.begin() + (at - obj.keys.begin());
        out = std::move(*value);
        obj.values.erase(value);
        at = obj.keys.erase(at);
    }
    return found;
}

// Until control.respond has answered conn or the client hangs up; more bytes from the client are dropped.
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
                return;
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
        return;
    }
}

void serve(FileHandle pipe) {
    std::vector<BYTE> user;
    std::string expected_token;
    {
        std::lock_guard<std::mutex> hold(g_lock);
        user = g_user;
        expected_token = g_token;
    }
    Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr)), done(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    std::string line;
    json::Value request, provided;
    bool taken = same_user(pipe.Get(), user) && read_line(pipe.Get(), event.Get(), line) &&
                 json::parse(line, request) && request.type == json::Type::Obj;
    const bool has_token = taken && take_field(request, "token", provided);
    if (taken && !expected_token.empty() &&
        (!has_token || provided.type != json::Type::Str || !constant_time_equal(expected_token, provided.s))) {
        taken = false;
        const json::Value* id = request.get("id");
        json::Value error = json::object({
            {"code", json::str("unauthorized")},
            {"message", json::str("Desktop control authentication failed")},
            {"retryable", json::boolean(false)},
        });
        json::Value reply = json::object({{"id", id ? *id : json::null()}, {"error", std::move(error)}});
        write_all(pipe.Get(), event.Get(), json::dump(reply) + "\n", GetTickCount64() + kIoMs);
    }
    int64_t conn = 0;
    {
        // The slot is for reading: the main process bounds the requests it runs and lets desktop_cancel past them.
        std::lock_guard<std::mutex> hold(g_lock);
        --g_reading;
        if (!taken || !g_live) return;
        conn = ++g_last_conn;
        g_waiting[conn] = Waiting{pipe.Get(), done.Get()};
    }
    send_event("control.request", json::object({{"conn", json::integer(conn)}, {"request", std::move(request)}}), g_live);
    wait_answer(conn, pipe.Get(), done.Get(), event.Get());
}

void admit(FileHandle pipe) {
    {
        std::lock_guard<std::mutex> hold(g_lock);
        if (!g_live || g_reading >= kMaxReading) return;
        ++g_reading;
    }
    std::thread(serve, std::move(pipe)).detach();
}

void accept_loop(FileHandle pipe, std::wstring name, PSECURITY_DESCRIPTOR security, HANDLE stop) {
    Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    while (pipe.IsValid()) {
        OVERLAPPED io{};
        io.hEvent = event.Get();
        ResetEvent(event.Get());
        bool connected = ConnectNamedPipe(pipe.Get(), &io) || GetLastError() == ERROR_PIPE_CONNECTED;
        if (!connected && GetLastError() == ERROR_IO_PENDING) {
            HANDLE either[2] = {event.Get(), stop};
            DWORD moved = 0;
            if (WaitForMultipleObjects(2, either, FALSE, INFINITE) != WAIT_OBJECT_0) {
                CancelIoEx(pipe.Get(), &io);
                GetOverlappedResult(pipe.Get(), &io, &moved, TRUE);
                return;
            }
            connected = GetOverlappedResult(pipe.Get(), &io, &moved, FALSE) != 0;
        }
        // The next instance before this one is handed on: the name keeps a listening instance of this helper.
        FileHandle next(make_instance(name, security, false));
        if (!next.IsValid()) {
            std::fprintf(stderr, "ac-helper: control.listen could not make another pipe instance (%lu)\n",
                         GetLastError());
            std::fflush(stderr);
        }
        if (connected) admit(std::move(pipe));
        pipe = std::move(next);
    }
}

// control.listen's answer is out: connections are taken from now on, so control.request follows it.
void start_accepting() {
    std::lock_guard<std::mutex> hold(g_lock);
    g_live = true;
    std::thread(accept_loop, std::move(g_first), g_name, g_security, g_stop.Get()).detach();
}

Outcome listen(const std::wstring& name, std::string token) {
    if (!pipe_name(name)) return unavailable("the endpoint is not a name \\\\.\\pipe\\<name>");
    std::vector<BYTE> user = token_user(GetCurrentProcess());
    std::unique_ptr<void, decltype(&LocalFree)> security(user.empty() ? nullptr : only_user(user), LocalFree);
    if (!security) return unavailable("no DACL of this user could be made");
    Handle stop(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    FileHandle pipe(make_instance(name, security.get(), true));
    if (!pipe.IsValid()) {
        DWORD error = GetLastError();
        if (error == ERROR_ACCESS_DENIED || error == ERROR_PIPE_BUSY) {
            return failure("already_running", "another process listens on the endpoint");
        }
        return unavailable("the pipe could not be made (" + std::to_string(error) + ")");
    }
    if (!commit(*this_request())) {
        return failure("cancelled", "the request was answered before the endpoint took effect");
    }
    std::lock_guard<std::mutex> hold(g_lock);
    g_name = name;
    g_token = std::move(token);
    g_user = std::move(user);
    g_security = security.release();
    g_first = std::move(pipe);
    g_stop = std::move(stop);
    return success(json::object());
}

}  // namespace

Outcome control_listen(const json::Value& params) {
    std::string token = params.get("token") ? params.get("token")->s : std::string();
    {
        std::lock_guard<std::mutex> hold(g_lock);
        if (g_taken) return failure("already_running", "this helper listens already");
        g_taken = true;
    }
    const std::string& endpoint = params.get("endpoint")->s;
    Outcome out = listen(win32::wide(endpoint), std::move(token));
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
    Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    bool wrote = write_all(found.pipe, event.Get(), json::dump(*params.get("response")) + "\n",
                           GetTickCount64() + kIoMs);
    SetEvent(found.done);  // the connection's thread closes it
    if (!wrote) return failure("conn_gone", "connection " + std::to_string(conn) + " hung up");
    return success(json::object({{"sent", json::boolean(true)}}));
}

void control_stop() {
    std::lock_guard<std::mutex> hold(g_lock);
    g_live = false;
    g_token.clear();
    if (g_stop.IsValid()) SetEvent(g_stop.Get());
}
