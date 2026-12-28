// Node-API addon for the Windows shell: the handle, adapter, foreground and blur calls of src/main/preview/pipe.ts's WinAddon,
// whose callers have checked every argument.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <commctrl.h>
#include <d2d1_1.h>
#include <delayimp.h>
#include <dispatcherqueue.h>
#include <dwmapi.h>
#include <dxgi.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wincodec.h>
#include <windows.graphics.interop.h>
#include <windows.ui.composition.interop.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.System.Power.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <winrt/Windows.UI.ViewManagement.h>
#include <map>
#include <vector>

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

namespace wf = winrt::Windows::Foundation;
namespace wg = winrt::Windows::Graphics;
namespace wuc = winrt::Windows::UI::Composition;
using winrt::Windows::Data::Json::JsonObject;
using winrt::Windows::System::Power::EnergySaverStatus;
using winrt::Windows::System::Power::PowerManager;
using winrt::Windows::UI::ViewManagement::UISettings;

struct Shape : winrt::implements<Shape, wg::IGeometrySource2D, ABI::Windows::Graphics::IGeometrySource2DInterop> {
  winrt::com_ptr<ID2D1Geometry> geometry;
  IFACEMETHODIMP GetGeometry(ID2D1Geometry** value) noexcept override { geometry.copy_to(value); return S_OK; }
  IFACEMETHODIMP TryGetGeometryUsingFactory(ID2D1Factory*, ID2D1Geometry**) noexcept override { return E_NOTIMPL; }
};

/** What every blur is made with, from the first one on. Never freed: a static's destructor would run after COM is gone. */
struct Drawing {
  winrt::Windows::System::DispatcherQueueController queue{nullptr};
  wuc::Compositor compositor{nullptr};
  winrt::com_ptr<ID2D1Factory> shapes;
};

/** The Compositor works through a DispatcherQueue of its thread, whose messages Chromium's loop delivers. */
const Drawing& Draw() {
  static const Drawing* drawing = [] {
    auto d = new Drawing;
    winrt::check_hresult(CreateDispatcherQueueController({sizeof(DispatcherQueueOptions), DQTYPE_THREAD_CURRENT, DQTAT_COM_NONE},
      reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(winrt::put_abi(d->queue))));
    d->compositor = wuc::Compositor();
    winrt::check_hresult(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, d->shapes.put()));
    return d;
  }();
  return *drawing;
}

/** A point of the glass's outline, from the box's left or right and its top or bottom. */
struct Corner { float x, y; bool right, bottom; };

/** The outline of the nine-slice picture of `mask`, at 2x, whose columns are each in one piece; empty without the file. */
std::vector<Corner> Outline(const JsonObject& mask) {
  winrt::com_ptr<IWICBitmapDecoder> decoder;
  if (FAILED(winrt::create_instance<IWICImagingFactory>(CLSID_WICImagingFactory)->CreateDecoderFromFilename(mask.GetNamedString(L"file").c_str(), nullptr,
                                                                                                         GENERIC_READ, WICDecodeMetadataCacheOnDemand, decoder.put()))) return {};
  winrt::com_ptr<IWICBitmapFrameDecode> frame;
  winrt::com_ptr<IWICBitmapSource> picture;
  UINT w = 0, h = 0;
  winrt::check_hresult(decoder->GetFrame(0, frame.put()));
  winrt::check_hresult(WICConvertBitmapSource(GUID_WICPixelFormat32bppBGRA, frame.get(), picture.put()));
  winrt::check_hresult(picture->GetSize(&w, &h));
  std::vector<BYTE> pixels(size_t{4} * w * h);
  winrt::check_hresult(picture->CopyPixels(nullptr, 4 * w, static_cast<UINT>(pixels.size()), pixels.data()));
  const auto filled = [&](UINT x, UINT from, UINT to) {
    float sum = 0;
    for (UINT y = from; y < to; y++) sum += pixels[4 * (size_t{w} * y + x) + 3] / 255.f;
    return sum;
  };
  const auto left = static_cast<UINT>(mask.GetNamedNumber(L"left") * 2), right = w - static_cast<UINT>(mask.GetNamedNumber(L"right") * 2);
  const UINT middle = h / 2;
  std::vector<Corner> outline;
  for (UINT i = 0; i < 2 * w; i++) {
    const bool bottom = i >= w;
    const UINT x = bottom ? 2 * w - 1 - i : i;
    if (x >= left && x < right) continue;
    outline.push_back({x < left ? x / 2.f : (x + 1.f - w) / 2, (bottom ? filled(x, middle, h) - (h - middle) : middle - filled(x, 0, middle)) / 2, x >= right, bottom});
  }
  return outline;
}

/** A window's blur: its tree is over the window's own surface and under Chromium's child window, in the page's points. */
struct Blur {
  wuc::Desktop::DesktopWindowTarget target{nullptr};
  wuc::ContainerVisual page{nullptr};
  std::vector<Corner> outline;
};
auto& blurs = *new std::map<HWND, Blur>;

LRESULT CALLBACK OnBlurred(HWND hwnd, UINT message, WPARAM w, LPARAM l, UINT_PTR, DWORD_PTR) {
  if (message == WM_NCDESTROY) blurs.erase(hwnd);
  if (message == WM_DPICHANGED) blurs[hwnd].page.Scale({HIWORD(w) / 96.f, HIWORD(w) / 96.f, 1});
  return DefSubclassProc(hwnd, message, w, l);
}

Blur MakeBlur(HWND hwnd, const JsonObject& mask) {
  const auto& compositor = Draw().compositor;
  Blur blur{nullptr, compositor.CreateContainerVisual(), Outline(mask)};
  const BOOL on = TRUE;
  winrt::check_hresult(DwmSetWindowAttribute(hwnd, DWMWA_USE_HOSTBACKDROPBRUSH, &on, sizeof on));
  winrt::check_hresult(compositor.as<ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop>()->CreateDesktopWindowTarget(hwnd, FALSE,
    reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(winrt::put_abi(blur.target))));
  // Windows blurs the first brush itself. The second leaves macOS's grey of 150 over white, and 22 over black.
  for (const wuc::CompositionBrush& brush : {wuc::CompositionBrush(compositor.CreateHostBackdropBrush()), wuc::CompositionBrush(compositor.CreateColorBrush({127, 44, 44, 44}))}) {
    const auto sheet = compositor.CreateSpriteVisual();
    sheet.Brush(brush);
    sheet.RelativeSizeAdjustment({1, 1});
    blur.page.Children().InsertAtTop(sheet);
  }
  const float scale = GetDpiForWindow(hwnd) / 96.f;
  blur.page.Scale({scale, scale, 1});
  blur.target.Root(blur.page);
  SetWindowSubclass(hwnd, OnBlurred, 0, 0);
  return blur;
}

D2D1_RECT_F RectOf(const JsonObject& r) {
  const auto x = static_cast<float>(r.GetNamedNumber(L"x")), y = static_cast<float>(r.GetNamedNumber(L"y"));
  return {x, y, x + static_cast<float>(r.GetNamedNumber(L"width")), y + static_cast<float>(r.GetNamedNumber(L"height"))};
}

void ShowBlur(HWND hwnd, const JsonObject& now) {
  auto found = blurs.find(hwnd);
  if (found == blurs.end()) found = blurs.emplace(hwnd, MakeBlur(hwnd, now.GetNamedObject(L"mask"))).first;
  const auto& [target, page, outline] = found->second;
  const auto& [queue, compositor, shapes] = Draw();
  const D2D1_RECT_F box = RectOf(now);
  winrt::com_ptr<ID2D1Geometry> shown;
  const auto draw = [&](auto&& into) {
    winrt::com_ptr<ID2D1PathGeometry> path;
    winrt::com_ptr<ID2D1GeometrySink> sink;
    winrt::check_hresult(shapes->CreatePathGeometry(path.put()));
    winrt::check_hresult(path->Open(sink.put()));
    into(sink.get());
    winrt::check_hresult(sink->Close());
    shown = path;
  };
  const auto cut = [&](D2D1_RECT_F with, float radius, D2D1_COMBINE_MODE mode) {
    winrt::com_ptr<ID2D1RoundedRectangleGeometry> other;
    winrt::check_hresult(shapes->CreateRoundedRectangleGeometry(D2D1::RoundedRect(with, radius, radius), other.put()));
    if (!shown) shown = other;
    else draw([&](ID2D1GeometrySink* sink) { winrt::check_hresult(shown->CombineWithGeometry(other.get(), mode, nullptr, sink)); });
  };
  if (outline.empty()) cut(box, 9, D2D1_COMBINE_MODE_INTERSECT);
  else draw([&](ID2D1GeometrySink* sink) {
    for (size_t i = 0; i < outline.size(); i++) {
      const auto& c = outline[i];
      const D2D1_POINT_2F at{(c.right ? box.right : box.left) + c.x, (c.bottom ? box.bottom : box.top) + c.y};
      if (i == 0) sink->BeginFigure(at, D2D1_FIGURE_BEGIN_FILLED);
      else sink->AddLine(at);
    }
    sink->EndFigure(D2D1_FIGURE_END_CLOSED);
  });
  const JsonObject clip = now.GetNamedObject(L"clip");
  cut(RectOf(clip), static_cast<float>(clip.GetNamedNumber(L"radius")), D2D1_COMBINE_MODE_INTERSECT);
  for (const auto& hole : now.GetNamedArray(L"holes")) cut(RectOf(hole.GetObject()), 0, D2D1_COMBINE_MODE_EXCLUDE);
  const auto shape = winrt::make_self<Shape>();
  shape->geometry = shown;
  page.Clip(compositor.CreateGeometricClip(compositor.CreatePathGeometry(wuc::CompositionPath(shape.as<wg::IGeometrySource2D>()))));
  page.Size({box.right, box.bottom});
  page.Opacity(static_cast<float>(now.GetNamedNumber(L"alpha")));
}

// setBlur(handle: Buffer, json: string): void, with native/mac/preview.m's json. Main thread only.
napi_value SetBlur(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  Args(env, info, argv);
  void* handle = nullptr;
  size_t length = 0;
  napi_get_buffer_info(env, argv[0], &handle, &length);
  const HWND hwnd = *static_cast<HWND*>(handle);
  napi_get_value_string_utf16(env, argv[1], nullptr, 0, &length);
  std::wstring json(length, 0);
  napi_get_value_string_utf16(env, argv[1], reinterpret_cast<char16_t*>(json.data()), length + 1, &length);
  try {
    JsonObject blur{nullptr};
    if (JsonObject::TryParse(json, blur)) ShowBlur(hwnd, blur);
    else if (blurs.erase(hwnd)) RemoveWindowSubclass(hwnd, OnBlurred, 0);
  } catch (const winrt::hresult_error& e) {
    napi_throw_error(env, nullptr, winrt::to_string(e.message()).c_str());
  }
  return nullptr;
}

napi_threadsafe_function blurWatch = nullptr;

void TellBlur(napi_env env, napi_value onChange, void*, void*) {
  if (env == nullptr) return;
  napi_value self, can = Bool(env, UISettings().AdvancedEffectsEnabled() && PowerManager::EnergySaverStatus() != EnergySaverStatus::On);
  napi_get_undefined(env, &self);
  napi_call_function(env, self, onChange, 1, &can, nullptr);
}

// The host backdrop came with Windows 11 (build 22000), which has version 14 of this contract; before it nothing is told.
napi_value WatchBlur(napi_env env, napi_callback_info info) {
  napi_value argv[1], name;
  Args(env, info, argv);
  if (!wf::Metadata::ApiInformation::IsApiContractPresent(L"Windows.Foundation.UniversalApiContract", 14)) return nullptr;
  napi_create_string_utf8(env, "watchBlur", NAPI_AUTO_LENGTH, &name);
  napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, TellBlur, &blurWatch);
  napi_unref_threadsafe_function(env, blurWatch);
  const auto changed = [](auto&&...) { napi_call_threadsafe_function(blurWatch, nullptr, napi_tsfn_nonblocking); };
  UISettings settings;
  settings.AdvancedEffectsEnabledChanged(changed);
  PowerManager::EnergySaverStatusChanged(changed);
  // Kept for good: its event ends with it.
  winrt::detach_abi(settings);
  changed();
  return nullptr;
}

// node.exe is delay-loaded (build.mjs): the Node-API symbols resolve in the process that loads the addon, Electron or Node.
FARPROC WINAPI LoadHost(unsigned event, PDelayLoadInfo info) {
  if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0) return nullptr;
  return reinterpret_cast<FARPROC>(GetModuleHandleW(nullptr));
}

// Same clock as the helper's extended WM_INPUT message time.
napi_value InputTime(napi_env env, napi_callback_info) {
  napi_value seconds;
  napi_create_double(env, static_cast<double>(GetTickCount64()) / 1000.0, &seconds);
  return seconds;
}

}  // namespace

extern "C" const PfnDliHook __pfnDliNotifyHook2 = LoadHost;

NAPI_MODULE_INIT() {
  const napi_property_descriptor functions[] = {
    {"inputTime", nullptr, InputTime, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openProcess", nullptr, OpenPid, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"duplicate", nullptr, Duplicate, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, Close, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"adapters", nullptr, Adapters, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"watchForeground", nullptr, WatchForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"giveForeground", nullptr, GiveForeground, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"watchBlur", nullptr, WatchBlur, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"setBlur", nullptr, SetBlur, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof functions / sizeof functions[0], functions);
  return exports;
}
