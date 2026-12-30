#define NOMINMAX
#include <windows.h>
#include <dbghelp.h>

#include <atomic>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <intrin.h>

#include "crash.h"

namespace {

using WriteDumpFn = BOOL(WINAPI*)(HANDLE, DWORD, HANDLE, MINIDUMP_TYPE, PMINIDUMP_EXCEPTION_INFORMATION,
                                  PMINIDUMP_USER_STREAM_INFORMATION, PMINIDUMP_CALLBACK_INFORMATION);

constexpr int kKeptDumps = 3;
constexpr int kFrames = 32;
constexpr wchar_t kWriterFlag[] = L"--write-crash-dump";
// The writer holds the crashed process suspended while it writes; past kWriterMs it ends both.
constexpr DWORD kWriterMs = 10000;
constexpr DWORD kDumpWaitMs = kWriterMs + 5000;
constexpr DWORD kInvalidParameter = 0xC0000417;  // STATUS_INVALID_CRUNTIME_PARAMETER
constexpr DWORD kFatalAppExit = 0x40000015;      // STATUS_FATAL_APP_EXIT, which abort reports
// Stacks, thread times and the names of unloaded modules; no heap. What a thread's stack held is in it.
constexpr auto kDumpType =
    static_cast<MINIDUMP_TYPE>(MiniDumpNormal | MiniDumpWithThreadInfo | MiniDumpWithUnloadedModules);

// The report allocates nothing, so it formats with wsprintf: the heap may be what broke.
HANDLE g_stderr = nullptr;
wchar_t g_exe[MAX_PATH] = {};
wchar_t g_dir[MAX_PATH] = {};  // ends in a backslash; empty when stderr is not a file
std::atomic<DWORD> g_reporter{0};
const char* g_name = nullptr;
int (*g_extra)(char*) = nullptr;

bool in_dir(const wchar_t* name, wchar_t (&path)[MAX_PATH]) {
    if (std::wcslen(g_dir) + std::wcslen(name) + 1 > MAX_PATH) return false;
    wsprintfW(path, L"%s%s", g_dir, name);
    return true;
}

void make_room() {
    wchar_t dumps[48], pattern[MAX_PATH];
    wsprintfW(dumps, L"%S-*.dmp", g_name);
    if (!in_dir(dumps, pattern)) return;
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
    wchar_t command[2 * MAX_PATH + 100];
    bool written;
};

DWORD WINAPI run_writer(void* arg) {
    auto* job = static_cast<DumpJob*>(arg);
    STARTUPINFOW startup{sizeof startup};
    PROCESS_INFORMATION writer;
    if (!CreateProcessW(g_exe, job->command, nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &writer)) {
        return 0;
    }
    DWORD code = 1;
    job->written = WaitForSingleObject(writer.hProcess, kDumpWaitMs) == WAIT_OBJECT_0 &&
                   GetExitCodeProcess(writer.hProcess, &code) && code == 0;
    CloseHandle(writer.hThread);
    CloseHandle(writer.hProcess);
    return 0;
}

// From a thread of its own: the faulting one may have little stack left.
bool dump(EXCEPTION_POINTERS* pointers, wchar_t (&name)[48]) {
    static DumpJob job;  // one report per process
    if (!g_dir[0] || !g_exe[0]) return false;
    make_room();
    SYSTEMTIME now;
    GetLocalTime(&now);
    wsprintfW(name, L"%S-%04u%02u%02u-%02u%02u%02u-%lu.dmp", g_name, now.wYear, now.wMonth, now.wDay, now.wHour,
              now.wMinute, now.wSecond, GetCurrentProcessId());
    wchar_t path[MAX_PATH];
    if (!in_dir(name, path)) return false;
    wsprintfW(job.command, L"\"%s\" %s %lu %lu %Iu \"%s\"", g_exe, kWriterFlag, GetCurrentProcessId(), GetCurrentThreadId(),
              reinterpret_cast<ULONG_PTR>(pointers), path);
    HANDLE runner = CreateThread(nullptr, 0, run_writer, &job, 0, nullptr);
    if (!runner) return false;
    WaitForSingleObject(runner, kDumpWaitMs);
    CloseHandle(runner);
    return job.written;
}

DWORD WINAPI end_both(void* crashed) {
    Sleep(kWriterMs);
    TerminateProcess(crashed, 1);
    TerminateProcess(GetCurrentProcess(), 1);
    return 0;
}

// The writer: <program> --write-crash-dump <process id> <thread id> <address of its EXCEPTION_POINTERS> <path>.
bool write_dump(wchar_t** argv) {
    const DWORD id = std::wcstoul(argv[2], nullptr, 10);
    HANDLE crashed = OpenProcess(PROCESS_ALL_ACCESS, FALSE, id);
    HMODULE help = LoadLibraryExW(L"dbghelp.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    auto write = help ? reinterpret_cast<WriteDumpFn>(GetProcAddress(help, "MiniDumpWriteDump")) : nullptr;
    HANDLE watch = crashed && write ? CreateThread(nullptr, 0, end_both, crashed, 0, nullptr) : nullptr;
    if (!watch) return false;
    HANDLE file = CreateFileW(argv[5], GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    MINIDUMP_EXCEPTION_INFORMATION exception{
        std::wcstoul(argv[3], nullptr, 10), reinterpret_cast<EXCEPTION_POINTERS*>(std::wcstoull(argv[4], nullptr, 10)), TRUE};
    const bool written = write(crashed, id, file, kDumpType, &exception, nullptr, nullptr) != FALSE;
    CloseHandle(file);
    if (!written) DeleteFileW(argv[5]);
    return written;
}

void say(const char* line, int length) {
    DWORD wrote = 0;
    if (g_stderr) WriteFile(g_stderr, line, static_cast<DWORD>(length), &wrote, nullptr);
}

// `<module>+0x<offset>` of a code address.
int place_of(char* text, void* address) {
    void* base = nullptr;
    wchar_t path[MAX_PATH];
    if (!RtlPcToFileHeader(address, &base) || !GetModuleFileNameW(static_cast<HMODULE>(base), path, MAX_PATH)) {
        return wsprintfA(text, "unknown");
    }
    const wchar_t* name = std::wcsrchr(path, L'\\');
    return wsprintfA(text, "%.60S+0x%IX", name ? name + 1 : path,
                     static_cast<char*>(address) - static_cast<char*>(base));
}

// The stack may be what broke: a fault while it is walked ends the walk.
void say_stack(const CONTEXT* from) {
    static CONTEXT context;  // one report per process
    static char line[kFrames * 100];
    context = *from;
    int used = wsprintfA(line, "%s: crash stack=", g_name);
    __try {
        for (int i = 0; i < kFrames && (i == 0 || context.Rip); ++i) {
            // A name takes at most 60 characters of 3 bytes each.
            if (used + 210 > static_cast<int>(sizeof line)) break;
            if (i) line[used++] = ' ';
            // A caller's is the address after its call, which may end the function.
            const DWORD64 at = i ? context.Rip - 1 : context.Rip;
            used += place_of(line + used, reinterpret_cast<void*>(at));
            DWORD64 base = 0, frame = 0;
            void* handler = nullptr;
            if (PRUNTIME_FUNCTION entry = RtlLookupFunctionEntry(at, &base, nullptr)) {
                RtlVirtualUnwind(UNW_FLAG_NHANDLER, base, at, entry, &context, &handler, &frame, nullptr);
            } else {  // a leaf function, or a call to nowhere: only its return address is on the stack
                context.Rip = *reinterpret_cast<DWORD64*>(context.Rsp);
                context.Rsp += 8;
            }
        }
    } __except (EXCEPTION_EXECUTE_HANDLER) {
    }
    line[used++] = '\n';
    say(line, used);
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
    int used = wsprintfA(line, "%s: crash %s code=0x%08X address=0x%IX", g_name, reason, record->ExceptionCode,
                         record->ExceptionAddress);
    used += wsprintfA(line + used, " module=");
    used += place_of(line + used, record->ExceptionAddress);
    if (record->ExceptionCode == EXCEPTION_ACCESS_VIOLATION) {
        ULONG_PTR how = record->ExceptionInformation[0];
        used += wsprintfA(line + used, " %s=0x%IX", how == 0 ? "read" : how == 8 ? "execute" : "write",
                          record->ExceptionInformation[1]);
    }
    used += wsprintfA(line + used, " thread=%lu", me);
    if (g_extra) used += g_extra(line + used);
    used += wsprintfA(line + used, "%s\n", GetErrorMode() & SEM_NOGPFAULTERRORBOX ? " wer=off" : "");
    say(line, used);  // before the dump, which may end the process
    say_stack(pointers->ContextRecord);
    wchar_t name[48];
    if (dump(pointers, name)) say(line, wsprintfA(line, "%s: crash dump=%S\n", g_name, name));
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

void crash_install(int argc, wchar_t** argv, const char* name, int (*extra)(char*)) {
    if (argc == 6 && std::wcscmp(argv[1], kWriterFlag) == 0) ExitProcess(write_dump(argv) ? 0 : 1);
    g_name = name;
    g_extra = extra;
    g_stderr = GetStdHandle(STD_ERROR_HANDLE);
    if (g_stderr == INVALID_HANDLE_VALUE) g_stderr = nullptr;
    if (GetModuleFileNameW(nullptr, g_exe, MAX_PATH) >= MAX_PATH) g_exe[0] = L'\0';
    wchar_t path[MAX_PATH];
    DWORD length = g_stderr && GetFileType(g_stderr) == FILE_TYPE_DISK
                       ? GetFinalPathNameByHandleW(g_stderr, path, MAX_PATH, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS)
                       : 0;
    wchar_t* cut = length && length < MAX_PATH ? std::wcsrchr(path, L'\\') : nullptr;
    if (cut) {
        cut[1] = L'\0';
        wcsncpy_s(g_dir, path, _TRUNCATE);
    }
    SetUnhandledExceptionFilter(unhandled);
    _set_invalid_parameter_handler(invalid_parameter);
    _set_purecall_handler(pure_call);
    std::signal(SIGABRT, aborted);
}
