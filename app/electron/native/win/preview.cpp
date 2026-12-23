// Node-API addon for the Windows shell: the pipe, handle, adapter and foreground calls of src/main/preview/pipe.ts's PipeAddon, its
// only caller, which has checked every argument.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <delayimp.h>
#include <dxgi.h>
#include <sddl.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <string>
#include <vector>

namespace {

constexpr DWORD kPipeBuffer = 64 * 1024;
constexpr size_t kMaxLine = 8192;
constexpr DWORD kWriteTimeoutMs = 100;

HANDLE pipe = INVALID_HANDLE_VALUE;
// Guards `current` and writes against the I/O thread's disconnect.
SRWLOCK lock = SRWLOCK_INIT;
// The connected client's number; 0 between connections.
uint32_t current = 0;
HANDLE writeDone = nullptr;
napi_threadsafe_function tsfn = nullptr;
napi_ref receiver = nullptr;

struct Delivery {
  uint32_t connection;
  // Empty with `end`: the connection is over.
  bool end;
  std::vector<char> bytes;
};

void CallJS(napi_env env, napi_value, void*, void* data) {
  Delivery* d = static_cast<Delivery*>(data);
  if (env != nullptr && receiver != nullptr) {
    napi_value callback, global, args[2];
    napi_get_reference_value(env, receiver, &callback);
    napi_create_uint32(env, d->connection, &args[0]);
    if (d->end) napi_get_null(env, &args[1]);
    else napi_create_buffer_copy(env, d->bytes.size(), d->bytes.data(), nullptr, &args[1]);
    napi_get_global(env, &global);
    napi_call_function(env, global, callback, 2, args, nullptr);
  }
  delete d;
}

void Post(uint32_t connection, const char* bytes, DWORD length) {
  Delivery* d = new Delivery{connection, bytes == nullptr, std::vector<char>(bytes, bytes + length)};
  if (napi_call_threadsafe_function(tsfn, d, napi_tsfn_blocking) != napi_ok) delete d;
}

// False on an error or EOF.
bool Wait(OVERLAPPED* o, BOOL started, DWORD* bytes) {
  if (!started && GetLastError() != ERROR_IO_PENDING) return false;
  return GetOverlappedResult(pipe, o, bytes, TRUE) != 0;
}

// The I/O thread: one connection at a time, each read handed to JS, then the next connection.
DWORD WINAPI Serve(void*) {
  HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  std::vector<char> buffer(kPipeBuffer);
  uint32_t next = 0;
  for (;;) {
    OVERLAPPED o{};
    o.hEvent = event;
    DWORD n = 0;
    ResetEvent(event);
    BOOL connected = ConnectNamedPipe(pipe, &o);
    if (!connected && GetLastError() != ERROR_PIPE_CONNECTED && !Wait(&o, FALSE, &n)) {
      // A client that went before the connect completed; the pause keeps an unexpected error from spinning.
      DisconnectNamedPipe(pipe);
      Sleep(100);
      continue;
    }
    AcquireSRWLockExclusive(&lock);
    const uint32_t id = current = ++next;
    ReleaseSRWLockExclusive(&lock);
    for (;;) {
      OVERLAPPED r{};
      r.hEvent = event;
      DWORD got = 0;
      ResetEvent(event);
      if (!Wait(&r, ReadFile(pipe, buffer.data(), kPipeBuffer, nullptr, &r), &got)) break;
      if (got > 0) Post(id, buffer.data(), got);
    }
    AcquireSRWLockExclusive(&lock);
    current = 0;
    DisconnectNamedPipe(pipe);
    ReleaseSRWLockExclusive(&lock);
    Post(id, nullptr, 0);
  }
}

// A protected DACL with one ACE, this process's user, with all access; nullptr when it cannot be made.
PSECURITY_DESCRIPTOR OnlyUser() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return nullptr;
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  std::vector<BYTE> user(size);
  const bool ok = size > 0 && GetTokenInformation(token, TokenUser, user.data(), size, &size);
  CloseHandle(token);
  LPWSTR sid = nullptr;
  if (!ok || !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, &sid)) return nullptr;
  const std::wstring sddl = std::wstring(L"D:P(A;;GA;;;") + sid + L")";
  LocalFree(sid);
  PSECURITY_DESCRIPTOR security = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &security, nullptr)) return nullptr;
  return security;
}

template <size_t N>
void Args(napi_env env, napi_callback_info info, napi_value (&argv)[N]) {
  size_t argc = N;
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
}

HANDLE HandleArg(napi_env env, napi_value value) {
  int64_t v = 0;
  napi_get_value_int64(env, value, &v);
  return reinterpret_cast<HANDLE>(static_cast<uintptr_t>(v));
}

uint32_t ConnectionArg(napi_env env, napi_value value) {
  uint32_t v = 0;
  napi_get_value_uint32(env, value, &v);
  return v;
}

napi_value HandleValue(napi_env env, HANDLE handle) {
  napi_value result;
  if (handle == nullptr) napi_get_null(env, &result);
  else napi_create_int64(env, static_cast<int64_t>(reinterpret_cast<uintptr_t>(handle)), &result);
  return result;
}

napi_value Bool(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

// One instance, this user only, and the first of its name: no other process may own or join the pipe.
napi_value Listen(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  Args(env, info, argv);
  char name[512];
  size_t length = 0;
  napi_get_value_string_utf8(env, argv[0], name, sizeof name, &length);
  wchar_t wide[512];
  const int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name, int(length), wide, 511);
  if (chars <= 0) return Bool(env, false);
  wide[chars] = L'\0';
  PSECURITY_DESCRIPTOR security = OnlyUser();
  if (security == nullptr) return Bool(env, false);
  SECURITY_ATTRIBUTES attributes{sizeof attributes, security, FALSE};
  pipe = CreateNamedPipeW(wide, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                          PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, kPipeBuffer, kPipeBuffer, 0,
                          &attributes);
  LocalFree(security);
  if (pipe == INVALID_HANDLE_VALUE) return Bool(env, false);
  writeDone = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  napi_create_reference(env, argv[1], 1, &receiver);
  napi_value resource;
  napi_create_string_utf8(env, "preview", NAPI_AUTO_LENGTH, &resource);
  napi_create_threadsafe_function(env, nullptr, nullptr, resource, 0, 1, nullptr, nullptr, nullptr, CallJS, &tsfn);
  // The pipe alone must not keep Node's event loop alive.
  napi_unref_threadsafe_function(env, tsfn);
  HANDLE thread = CreateThread(nullptr, 0, Serve, nullptr, 0, nullptr);
  if (thread != nullptr) CloseHandle(thread);
  return Bool(env, thread != nullptr);
}

napi_value Write(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  Args(env, info, argv);
  const uint32_t connection = ConnectionArg(env, argv[0]);
  static char line[kMaxLine + 2];
  size_t length = 0;
  napi_get_value_string_utf8(env, argv[1], line, sizeof line, &length);
  line[length] = '\n';
  const DWORD size = DWORD(length + 1);
  bool ok = false;
  AcquireSRWLockExclusive(&lock);
  if (connection != 0 && connection == current) {
    OVERLAPPED o{};
    o.hEvent = writeDone;
    ResetEvent(writeDone);
    DWORD n = 0;
    if (WriteFile(pipe, line, size, nullptr, &o) || GetLastError() == ERROR_IO_PENDING) {
      if (WaitForSingleObject(writeDone, kWriteTimeoutMs) != WAIT_OBJECT_0) CancelIoEx(pipe, &o);
      ok = GetOverlappedResult(pipe, &o, &n, TRUE) && n == size;
    }
  }
  ReleaseSRWLockExclusive(&lock);
  return Bool(env, ok);
}

napi_value OpenClient(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  Args(env, info, argv);
  const uint32_t connection = ConnectionArg(env, argv[0]);
  ULONG pid = 0;
  AcquireSRWLockShared(&lock);
  const bool ok = connection != 0 && connection == current && GetNamedPipeClientProcessId(pipe, &pid);
  ReleaseSRWLockShared(&lock);
  return HandleValue(env, ok ? OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid) : nullptr);
}

napi_value Duplicate(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  Args(env, info, argv);
  HANDLE out = nullptr;
  if (!DuplicateHandle(HandleArg(env, argv[0]), HandleArg(env, argv[1]), GetCurrentProcess(), &out, 0, FALSE, DUPLICATE_SAME_ACCESS)) out = nullptr;
  return HandleValue(env, out);
}

napi_value Close(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  Args(env, info, argv);
  CloseHandle(HandleArg(env, argv[0]));
  return nullptr;
}

void SetNumber(napi_env env, napi_value object, const char* name, double value) {
  napi_value n;
  napi_create_double(env, value, &n);
  napi_set_named_property(env, object, name, n);
}

napi_value Adapters(napi_env env, napi_callback_info) {
  napi_value result;
  napi_create_array(env, &result);
  IDXGIFactory1* factory = nullptr;
  if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory)))) return result;
  IDXGIAdapter1* adapter = nullptr;
  uint32_t count = 0;
  for (UINT i = 0; factory->EnumAdapters1(i, &adapter) != DXGI_ERROR_NOT_FOUND; i++) {
    DXGI_ADAPTER_DESC1 d{};
    if (SUCCEEDED(adapter->GetDesc1(&d))) {
      char luid[18];
      snprintf(luid, sizeof luid, "%08lx:%08lx", static_cast<unsigned long>(static_cast<uint32_t>(d.AdapterLuid.HighPart)),
               static_cast<unsigned long>(d.AdapterLuid.LowPart));
      napi_value item, v;
      napi_create_object(env, &item);
      napi_create_string_utf8(env, luid, NAPI_AUTO_LENGTH, &v);
      napi_set_named_property(env, item, "luid", v);
      SetNumber(env, item, "vendorId", d.VendorId);
      SetNumber(env, item, "deviceId", d.DeviceId);
      SetNumber(env, item, "subSysId", d.SubSysId);
      SetNumber(env, item, "revision", d.Revision);
      napi_set_named_property(env, item, "software", Bool(env, (d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0));
      napi_set_element(env, result, count++, item);
    }
    adapter->Release();
  }
  factory->Release();
  return result;
}

// The last window of another process that took the foreground, as watchForeground's hook saw it; main thread only.
HWND otherFront = nullptr;
HWINEVENTHOOK frontHook = nullptr;

bool Others(HWND hwnd) {
  DWORD pid = 0;
  return hwnd != nullptr && GetWindowThreadProcessId(hwnd, &pid) != 0 && pid != GetCurrentProcessId();
}

// While `from` holds the foreground, to otherFront when that one is still shown and not minimized; this process holds the
// foreground, so the foreground lock lets it. Whether it did.
bool GiveFrom(HWND from) {
  HWND to = otherFront;
  return GetForegroundWindow() == from && to != nullptr && IsWindow(to) && IsWindowVisible(to) && !IsIconic(to) &&
         SetForegroundWindow(to) && GetForegroundWindow() == to;
}

void CALLBACK OnForeground(HWINEVENTHOOK, DWORD, HWND hwnd, LONG object, LONG child, DWORD, DWORD) {
  if (object != OBJID_WINDOW || child != CHILDID_SELF || hwnd == nullptr) return;
  if (Others(hwnd)) otherFront = hwnd;
  // An overlay of ours made unfocusable never takes the foreground on its own: Chromium's Deactivate and a closing active
  // window hand it to the next visible window down the z-order, whatever its style.
  else if (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_NOACTIVATE) GiveFrom(hwnd);
}

// The hook is delivered by the calling thread's message loop: Electron's main thread.
napi_value WatchForeground(napi_env env, napi_callback_info) {
  if (frontHook == nullptr) {
    HWND front = GetForegroundWindow();
    if (Others(front)) otherFront = front;
    frontHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, OnForeground, 0, 0, WINEVENT_OUTOFCONTEXT);
  }
  return Bool(env, frontHook != nullptr);
}

napi_value GiveForeground(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  Args(env, info, argv);
  return Bool(env, GiveFrom(static_cast<HWND>(HandleArg(env, argv[0]))));
}

// node.exe is delay-loaded (build.mjs): the Node-API symbols resolve in the process that loads the addon, Electron or Node.
FARPROC WINAPI LoadHost(unsigned event, PDelayLoadInfo info) {
  if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0) return nullptr;
  return reinterpret_cast<FARPROC>(GetModuleHandleW(nullptr));
}

}  // namespace

extern "C" const PfnDliHook __pfnDliNotifyHook2 = LoadHost;

NAPI_MODULE_INIT() {
  const napi_property_descriptor functions[] = {
    {"listen", nullptr, Listen, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"write", nullptr, Write, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openClient", nullptr, OpenClient, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"duplicate", nullptr, Duplicate, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, Close, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"adapters", nullptr, Adapters, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"watchForeground", nullptr, WatchForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"giveForeground", nullptr, GiveForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof functions / sizeof functions[0], functions);
  return exports;
}
