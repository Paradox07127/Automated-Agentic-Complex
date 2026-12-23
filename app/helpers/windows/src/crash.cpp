// The crash report: an unhandled exception, an invalid CRT parameter, a pure virtual call or an abort (std::terminate
// among them) writes one line on stderr and a minidump of the threads' stacks into stderr's folder (helper.log's, when
// the shell started the helper). The process then ends as it would have without it, so Windows Error Reporting still
// sees the exception unless the error mode turned it off (the line says wer=off then).
#define NOMINMAX
#include <windows.h>
#include <dbghelp.h>

#include <atomic>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <intrin.h>

#include "crash.h"
#include "uia.h"

namespace {

using WriteDumpFn = BOOL(WINAPI*)(HANDLE, DWORD, HANDLE, MINIDUMP_TYPE, PMINIDUMP_EXCEPTION_INFORMATION,
                                  PMINIDUMP_USER_STREAM_INFORMATION, PMINIDUMP_CALLBACK_INFORMATION);

constexpr int kKeptDumps = 3;
constexpr DWORD kDumpWaitMs = 15000;
constexpr DWORD kInvalidParameter = 0xC0000417;  // STATUS_INVALID_CRUNTIME_PARAMETER
constexpr DWORD kFatalAppExit = 0x40000015;      // STATUS_FATAL_APP_EXIT, which abort reports
// Stacks, thread times and the names of unloaded modules; no heap. What a thread's stack held is in it.
constexpr auto kDumpType =
    static_cast<MINIDUMP_TYPE>(MiniDumpNormal | MiniDumpWithThreadInfo | MiniDumpWithUnloadedModules);

// Set once before any request runs; the report itself allocates nothing, since the heap may be what broke.
HANDLE g_stderr = nullptr;
WriteDumpFn g_write_dump = nullptr;
wchar_t g_dir[MAX_PATH] = {};  // ends in a backslash; empty when stderr is not a file
std::atomic<DWORD> g_reporter{0};
char g_fault_op[96] = {};  // AC_HELPER_FAULT's op; empty when unset
const char* g_fault_kind = "access_violation";
thread_local const char* t_op = nullptr;

struct Line {
    char text[512];
    size_t used = 0;

    void add(const char* s) {
        while (*s && used + 2 < sizeof text) text[used++] = *s++;
    }
    void add(const wchar_t* s) {
        for (; *s && used + 2 < sizeof text; ++s) text[used++] = *s < 0x80 ? static_cast<char>(*s) : '?';
    }
    void hex(ULONG64 v, int digits = 1) {
        char out[19];
        int n = 0;
        do {
            out[n++] = "0123456789ABCDEF"[v & 0xF];
            v >>= 4;
        } while (v || n < digits);
        add("0x");
        while (n && used + 2 < sizeof text) text[used++] = out[--n];
    }
    void dec(ULONG64 v) {
        char out[21];
        int n = 0;
        do {
            out[n++] = static_cast<char>('0' + v % 10);
            v /= 10;
        } while (v);
        while (n && used + 2 < sizeof text) text[used++] = out[--n];
    }
};

void two_digits(wchar_t* at, unsigned v) {
    at[0] = static_cast<wchar_t>(L'0' + v / 10 % 10);
    at[1] = static_cast<wchar_t>(L'0' + v % 10);
}

// ac-helper-YYYYMMDD-HHMMSS-<pid>.dmp, which sorts by time.
void dump_name(wchar_t (&name)[48]) {
    SYSTEMTIME now;
    GetLocalTime(&now);
    std::wmemcpy(name, L"ac-helper-YYYYMMDD-HHMMSS-", 26);
    two_digits(name + 10, now.wYear / 100);
    two_digits(name + 12, now.wYear);
    two_digits(name + 14, now.wMonth);
    two_digits(name + 16, now.wDay);
    two_digits(name + 19, now.wHour);
    two_digits(name + 21, now.wMinute);
    two_digits(name + 23, now.wSecond);
    size_t at = 26;
    wchar_t digits[12];
    int n = 0;
    for (DWORD pid = GetCurrentProcessId(); pid || !n; pid /= 10) digits[n++] = static_cast<wchar_t>(L'0' + pid % 10);
    while (n) name[at++] = digits[--n];
    std::wmemcpy(name + at, L".dmp", 5);
}

// g_dir followed by name; false when it does not fit.
bool in_dir(const wchar_t* name, wchar_t (&path)[MAX_PATH]) {
    size_t dir = std::wcslen(g_dir), length = std::wcslen(name);
    if (dir + length + 1 > MAX_PATH) return false;
    std::wmemcpy(path, g_dir, dir);
    std::wmemcpy(path + dir, name, length + 1);
    return true;
}

// Deletes the oldest dumps until fewer than kKeptDumps are left.
void make_room() {
    wchar_t pattern[MAX_PATH];
    if (!in_dir(L"ac-helper-*.dmp", pattern)) return;
    for (int pass = 0; pass < 64; ++pass) {
        WIN32_FIND_DATAW found;
        HANDLE search = FindFirstFileW(pattern, &found);
        if (search == INVALID_HANDLE_VALUE) return;
        int count = 0;
        wchar_t oldest[MAX_PATH] = {};
        do {
            if (found.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
            ++count;
            if (!oldest[0] || std::wcscmp(found.cFileName, oldest) < 0) wcsncpy_s(oldest, found.cFileName, _TRUNCATE);
        } while (FindNextFileW(search, &found));
        FindClose(search);
        wchar_t path[MAX_PATH];
        if (count < kKeptDumps || !in_dir(oldest, path) || !DeleteFileW(path)) return;
    }
}

struct DumpJob {
    HANDLE file;
    DWORD thread;
    EXCEPTION_POINTERS* pointers;
    BOOL written;
};

DWORD WINAPI write_dump(void* arg) {
    auto* job = static_cast<DumpJob*>(arg);
    MINIDUMP_EXCEPTION_INFORMATION exception{job->thread, job->pointers, FALSE};
    job->written =
        g_write_dump(GetCurrentProcess(), GetCurrentProcessId(), job->file, kDumpType, &exception, nullptr, nullptr);
    return 0;
}

// The dump's name once written, from a thread of its own (the faulting one may have little stack left).
bool dump(EXCEPTION_POINTERS* pointers, wchar_t (&name)[48]) {
    if (!g_dir[0] || !g_write_dump) return false;
    make_room();
    dump_name(name);
    wchar_t path[MAX_PATH];
    if (!in_dir(name, path)) return false;
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    DumpJob job{file, GetCurrentThreadId(), pointers, FALSE};
    HANDLE writer = CreateThread(nullptr, 0, write_dump, &job, 0, nullptr);
    if (writer) {
        WaitForSingleObject(writer, kDumpWaitMs);
        CloseHandle(writer);
    } else {
        write_dump(&job);
    }
    CloseHandle(file);
    if (!job.written) DeleteFileW(path);
    return job.written != FALSE;
}

void module_of(Line& line, void* address) {
    void* base = nullptr;
    wchar_t path[MAX_PATH];
    if (!address || !RtlPcToFileHeader(address, &base) || !base ||
        !GetModuleFileNameW(static_cast<HMODULE>(base), path, MAX_PATH)) {
        line.add(" module=unknown");
        return;
    }
    const wchar_t* name = std::wcsrchr(path, L'\\');
    line.add(" module=");
    line.add(name ? name + 1 : path);
    line.add("+");
    line.hex(static_cast<ULONG64>(static_cast<char*>(address) - static_cast<char*>(base)));
}

void report(const char* reason, EXCEPTION_POINTERS* pointers) {
    DWORD me = GetCurrentThreadId(), reporting = 0;
    if (!g_reporter.compare_exchange_strong(reporting, me)) {
        // Another thread's report ends the process; a fault inside this thread's own report goes on as it would.
        if (reporting != me) Sleep(kDumpWaitMs + 5000);
        return;
    }
    const EXCEPTION_RECORD* record = pointers->ExceptionRecord;
    Line line;
    line.add("ac-helper: crash ");
    line.add(reason);
    line.add(" code=");
    line.hex(record->ExceptionCode, 8);
    line.add(" address=");
    line.hex(reinterpret_cast<ULONG64>(record->ExceptionAddress));
    module_of(line, record->ExceptionAddress);
    if (record->ExceptionCode == EXCEPTION_ACCESS_VIOLATION && record->NumberParameters >= 2) {
        ULONG_PTR how = record->ExceptionInformation[0];
        line.add(how == 0 ? " read=" : how == 8 ? " execute=" : " write=");
        line.hex(record->ExceptionInformation[1]);
    }
    line.add(" thread=");
    line.dec(me);
    line.add(" op=");
    line.add(t_op ? t_op : "none");
    if (GetErrorMode() & SEM_NOGPFAULTERRORBOX) line.add(" wer=off");
    wchar_t name[48];
    line.add(" dump=");
    line.add(dump(pointers, name) ? name : L"none");
    line.text[line.used++] = '\n';
    DWORD wrote = 0;
    if (g_stderr) WriteFile(g_stderr, line.text, static_cast<DWORD>(line.used), &wrote, nullptr);
}

// A report from where the CRT gave up, with this place's context.
__declspec(noinline) void report_here(const char* reason, DWORD code) {
    CONTEXT context = {};
    RtlCaptureContext(&context);
    EXCEPTION_RECORD record = {};
    record.ExceptionCode = code;
    record.ExceptionAddress = _ReturnAddress();
    EXCEPTION_POINTERS pointers{&record, &context};
    report(reason, &pointers);
}

LONG WINAPI unhandled(EXCEPTION_POINTERS* pointers) {
    report("exception", pointers);
    return EXCEPTION_CONTINUE_SEARCH;
}

void invalid_parameter(const wchar_t*, const wchar_t*, const wchar_t*, unsigned, uintptr_t) {
    report_here("invalid_parameter", kInvalidParameter);
    __fastfail(FAST_FAIL_INVALID_ARG);
}

void pure_call() {
    report_here("purecall", kFatalAppExit);
    std::abort();
}

// The CRT goes on to end the process after it.
void aborted(int) { report_here("abort", kFatalAppExit); }

void fault() { *reinterpret_cast<volatile int*>(static_cast<uintptr_t>(0x10)) = 1; }

struct Pure {
    Pure() {
        Pure* volatile self = this;
        self->run();
    }
    virtual ~Pure() = default;
    virtual void run() = 0;
};

struct Impure : Pure {
    void run() override {}
};

}  // namespace

void crash_install() {
    g_stderr = GetStdHandle(STD_ERROR_HANDLE);
    if (g_stderr == INVALID_HANDLE_VALUE) g_stderr = nullptr;
    wchar_t path[MAX_PATH];
    DWORD length = g_stderr && GetFileType(g_stderr) == FILE_TYPE_DISK
                       ? GetFinalPathNameByHandleW(g_stderr, path, MAX_PATH, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS)
                       : 0;
    wchar_t* cut = length && length < MAX_PATH ? std::wcsrchr(path, L'\\') : nullptr;
    if (cut) {
        cut[1] = L'\0';
        wcsncpy_s(g_dir, path, _TRUNCATE);
        HMODULE help = LoadLibraryExW(L"dbghelp.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (help) g_write_dump = reinterpret_cast<WriteDumpFn>(GetProcAddress(help, "MiniDumpWriteDump"));
    }
    DWORD asked = GetEnvironmentVariableA("AC_HELPER_FAULT", g_fault_op, sizeof g_fault_op);
    if (asked >= sizeof g_fault_op) g_fault_op[0] = '\0';
    if (char* kind = std::strchr(g_fault_op, ':')) {
        *kind = '\0';
        g_fault_kind = kind + 1;
    }
    SetUnhandledExceptionFilter(unhandled);
    _set_invalid_parameter_handler(invalid_parameter);
    _set_purecall_handler(pure_call);
    std::signal(SIGABRT, aborted);
}

void crash_set_op(const char* op) { t_op = op; }

const char* crash_op() { return t_op; }

void crash_probe(const char* op) {
    if (!g_fault_op[0] || std::strcmp(g_fault_op, op) != 0) return;
    const char* kind = g_fault_kind;
    if (std::strcmp(kind, "access_violation") == 0) {
        fault();
    } else if (std::strcmp(kind, "uia") == 0) {
        uia::call(5000, 0, [](IUIAutomation*) { fault(); });
    } else if (std::strcmp(kind, "invalid_parameter") == 0) {
        char* volatile none = nullptr;
        strcpy_s(none, 1, "x");
    } else if (std::strcmp(kind, "purecall") == 0) {
        Impure probe;
    } else if (std::strcmp(kind, "throw") == 0) {
        throw 0;
    }
}
