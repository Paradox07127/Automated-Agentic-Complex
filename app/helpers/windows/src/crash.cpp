// The process ends as it would without the report, so Windows Error Reporting still sees the exception.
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

// The report allocates nothing, so it formats with wsprintf: the heap may be what broke.
HANDLE g_stderr = nullptr;
WriteDumpFn g_write_dump = nullptr;
wchar_t g_dir[MAX_PATH] = {};  // ends in a backslash; empty when stderr is not a file
std::atomic<DWORD> g_reporter{0};
thread_local const char* t_op = nullptr;

bool in_dir(const wchar_t* name, wchar_t (&path)[MAX_PATH]) {
    if (std::wcslen(g_dir) + std::wcslen(name) + 1 > MAX_PATH) return false;
    wsprintfW(path, L"%s%s", g_dir, name);
    return true;
}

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

// From a thread of its own: the faulting one may have little stack left.
bool dump(EXCEPTION_POINTERS* pointers, wchar_t (&name)[48]) {
    if (!g_dir[0] || !g_write_dump) return false;
    make_room();
    SYSTEMTIME now;
    GetLocalTime(&now);
    wsprintfW(name, L"ac-helper-%04u%02u%02u-%02u%02u%02u-%lu.dmp", now.wYear, now.wMonth, now.wDay, now.wHour,
              now.wMinute, now.wSecond, GetCurrentProcessId());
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

int module_of(char* text, void* address) {
    void* base = nullptr;
    wchar_t path[MAX_PATH];
    if (!RtlPcToFileHeader(address, &base) || !GetModuleFileNameW(static_cast<HMODULE>(base), path, MAX_PATH)) {
        return wsprintfA(text, " module=unknown");
    }
    const wchar_t* name = std::wcsrchr(path, L'\\');
    return wsprintfA(text, " module=%S+0x%IX", name ? name + 1 : path,
                     static_cast<char*>(address) - static_cast<char*>(base));
}

void report(const char* reason, EXCEPTION_POINTERS* pointers) {
    DWORD me = GetCurrentThreadId(), reporting = 0;
    if (!g_reporter.compare_exchange_strong(reporting, me)) {
        // Another thread's report ends the process; a fault inside this thread's own report goes on as it would.
        if (reporting != me) Sleep(kDumpWaitMs + 5000);
        return;
    }
    const EXCEPTION_RECORD* record = pointers->ExceptionRecord;
    char line[1024];
    int used = wsprintfA(line, "ac-helper: crash %s code=0x%08X address=0x%IX", reason, record->ExceptionCode,
                         record->ExceptionAddress);
    used += module_of(line + used, record->ExceptionAddress);
    if (record->ExceptionCode == EXCEPTION_ACCESS_VIOLATION) {
        ULONG_PTR how = record->ExceptionInformation[0];
        used += wsprintfA(line + used, " %s=0x%IX", how == 0 ? "read" : how == 8 ? "execute" : "write",
                          record->ExceptionInformation[1]);
    }
    wchar_t name[48];
    used += wsprintfA(line + used, " thread=%lu op=%s%s", me, t_op ? t_op : "none",
                      GetErrorMode() & SEM_NOGPFAULTERRORBOX ? " wer=off" : "");
    used += wsprintfA(line + used, " dump=%S\n", dump(pointers, name) ? name : L"none");
    DWORD wrote = 0;
    if (g_stderr) WriteFile(g_stderr, line, static_cast<DWORD>(used), &wrote, nullptr);
}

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
    SetUnhandledExceptionFilter(unhandled);
    _set_invalid_parameter_handler(invalid_parameter);
    _set_purecall_handler(pure_call);
    std::signal(SIGABRT, aborted);
}

void crash_set_op(const char* op) { t_op = op; }

const char* crash_op() { return t_op; }

void crash_probe(const char* op) {
    char asked[96];
    const DWORD length = GetEnvironmentVariableA("AC_HELPER_FAULT", asked, sizeof asked);
    if (length && length < sizeof asked && std::strcmp(asked, op) == 0) *reinterpret_cast<volatile int*>(0x10ull) = 1;
}
