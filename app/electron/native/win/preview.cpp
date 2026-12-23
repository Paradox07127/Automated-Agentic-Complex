// Node-API addon for the Windows shell: the handle, adapter and foreground calls of src/main/preview/pipe.ts's WinAddon, its only
// caller, which has checked every argument.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <delayimp.h>
#include <dxgi.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

namespace {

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

napi_value OpenPid(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  Args(env, info, argv);
  uint32_t pid = 0;
  napi_get_value_uint32(env, argv[0], &pid);
  return HandleValue(env, OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid));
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
    {"openProcess", nullptr, OpenPid, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"duplicate", nullptr, Duplicate, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, Close, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"adapters", nullptr, Adapters, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"watchForeground", nullptr, WatchForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"giveForeground", nullptr, GiveForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof functions / sizeof functions[0], functions);
  return exports;
}
