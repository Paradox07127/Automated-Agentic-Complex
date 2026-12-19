// The capture ops. capture.window takes one frame of the window through Windows.Graphics.Capture; stream.start keeps
// one frame pool and session on a window and sends its frames as stream.frame. WIC scales and encodes; no pixel leaves
// the process except in an answer or event.
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <dxgi.h>
#include <inspectable.h>
#include <roapi.h>
#include <wincodec.h>
#include <windows.foundation.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <wrl/client.h>
#include <wrl/wrappers/corewrappers.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "win32.h"
#include "window_encoder.h"

namespace {

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HStringReference;
namespace wgc = ABI::Windows::Graphics::Capture;

constexpr ULONGLONG kFrameWaitMs = 2000;  // inside capture.window's timeout_ms of 5000
// capture.window's max_bytes when the request gives none: base64 of it leaves 64 KiB of max_line_bytes for the rest.
constexpr int64_t kDefaultMaxBytes = (16777216 - 65536) / 4 * 3;

// COM for one op thread, joined to the multithreaded apartment; declare it before the objects it outlives.
class Com {
public:
    Com() : hr_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
    ~Com() {
        if (SUCCEEDED(hr_)) CoUninitialize();
    }
    Com(const Com&) = delete;
    Com& operator=(const Com&) = delete;

private:
    HRESULT hr_;
};

// Closes a capture object when it goes out of scope, which stops the capture at once.
struct Closing {
    ComPtr<IUnknown> object;
    ~Closing() {
        ComPtr<ABI::Windows::Foundation::IClosable> closable;
        if (object && SUCCEEDED(object.As(&closable))) closable->Close();
    }
};

// Top-down 32-bit pixels, width * 4 bytes a row.
struct Pixels {
    UINT width = 0, height = 0;
    std::vector<BYTE> data;
};

std::string base64(const std::vector<BYTE>& bytes) {
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((bytes.size() + 2) / 3 * 4);
    for (size_t i = 0; i < bytes.size(); i += 3) {
        uint32_t chunk = static_cast<uint32_t>(bytes[i]) << 16;
        if (i + 1 < bytes.size()) chunk |= static_cast<uint32_t>(bytes[i + 1]) << 8;
        if (i + 2 < bytes.size()) chunk |= bytes[i + 2];
        out += digits[(chunk >> 18) & 63];
        out += digits[(chunk >> 12) & 63];
        out += i + 1 < bytes.size() ? digits[(chunk >> 6) & 63] : '=';
        out += i + 2 < bytes.size() ? digits[chunk & 63] : '=';
    }
    return out;
}

ComPtr<IWICImagingFactory> wic_factory() {
    ComPtr<IWICImagingFactory> factory;
    CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    return factory;
}

// source as premultiplied BGRA, scaled to width x height (Fant) when its size differs.
bool fit(IWICImagingFactory* factory, IWICBitmapSource* source, UINT width, UINT height, Pixels& out) {
    ComPtr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(&converter)) ||
        FAILED(converter->Initialize(source, GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0,
                                     WICBitmapPaletteTypeCustom))) {
        return false;
    }
    ComPtr<IWICBitmapSource> sized = converter;
    UINT w = 0, h = 0;
    if (FAILED(converter->GetSize(&w, &h))) return false;
    if (w != width || h != height) {
        ComPtr<IWICBitmapScaler> scaler;
        if (FAILED(factory->CreateBitmapScaler(&scaler)) ||
            FAILED(scaler->Initialize(converter.Get(), width, height, WICBitmapInterpolationModeFant))) {
            return false;
        }
        sized = scaler;
    }
    out.width = width;
    out.height = height;
    out.data.resize(static_cast<size_t>(width) * height * 4);
    return SUCCEEDED(sized->CopyPixels(nullptr, width * 4, static_cast<UINT>(out.data.size()), out.data.data()));
}

// Premultiplied BGRA as PNG (straight BGRA) or JPEG (jpeg_quality, transparency over white).
bool encode(IWICImagingFactory* factory, const Pixels& pixels, bool jpeg, std::vector<BYTE>& bytes, float jpeg_quality = 0.8f) {
    size_t count = static_cast<size_t>(pixels.width) * pixels.height;
    std::vector<BYTE> data(count * (jpeg ? 3 : 4));
    for (size_t p = 0; p < count; ++p) {
        const BYTE* in = &pixels.data[p * 4];
        BYTE alpha = in[3];
        if (jpeg) {
            for (int c = 0; c < 3; ++c) data[p * 3 + c] = static_cast<BYTE>(std::min(255, in[c] + 255 - alpha));
        } else {
            for (int c = 0; c < 3; ++c) {
                data[p * 4 + c] = static_cast<BYTE>(alpha ? std::min(255, (in[c] * 255 + alpha / 2) / alpha) : 0);
            }
            data[p * 4 + 3] = alpha;
        }
    }
    WICPixelFormatGUID format = jpeg ? GUID_WICPixelFormat24bppBGR : GUID_WICPixelFormat32bppBGRA, given = format;
    UINT stride = pixels.width * (jpeg ? 3 : 4);
    ComPtr<IStream> stream;
    ComPtr<IWICBitmapEncoder> encoder;
    ComPtr<IWICBitmapFrameEncode> frame;
    ComPtr<IPropertyBag2> options;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream)) ||
        FAILED(factory->CreateEncoder(jpeg ? GUID_ContainerFormatJpeg : GUID_ContainerFormatPng, nullptr, &encoder)) ||
        FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
        FAILED(encoder->CreateNewFrame(&frame, &options))) {
        return false;
    }
    if (jpeg) {
        PROPBAG2 option{};
        option.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
        VARIANT quality{};
        quality.vt = VT_R4;
        quality.fltVal = jpeg_quality;
        if (FAILED(options->Write(1, &option, &quality))) return false;
    }
    if (FAILED(frame->Initialize(options.Get())) || FAILED(frame->SetSize(pixels.width, pixels.height)) ||
        FAILED(frame->SetPixelFormat(&given)) || given != format ||
        FAILED(frame->WritePixels(pixels.height, stride, static_cast<UINT>(data.size()), data.data())) ||
        FAILED(frame->Commit()) || FAILED(encoder->Commit())) {
        return false;
    }
    STATSTG stat{};
    HGLOBAL memory = nullptr;
    if (FAILED(stream->Stat(&stat, STATFLAG_NONAME)) || FAILED(GetHGlobalFromStream(stream.Get(), &memory))) return false;
    const BYTE* encoded = static_cast<const BYTE*>(GlobalLock(memory));
    if (!encoded) return false;
    bytes.assign(encoded, encoded + stat.cbSize.QuadPart);
    GlobalUnlock(memory);
    return true;
}

constexpr ULONGLONG kAccessMs = 1000;  // the wait for GraphicsCaptureAccess's answer

// Asks GraphicsCaptureAccess.RequestAccessAsync(Borderless) once, before the first capture; true when Windows denied it,
// and captures then keep the yellow border. Where Windows lacks it, or does not answer within kAccessMs, they go on as before.
bool borderless_denied() {
    namespace access = ABI::Windows::Security::Authorization::AppCapabilityAccess;
    static std::once_flag once;
    static bool denied = false;
    std::call_once(once, [] {
        ComPtr<wgc::IGraphicsCaptureAccessStatics> statics;
        ComPtr<__FIAsyncOperation_1_Windows__CSecurity__CAuthorization__CAppCapabilityAccess__CAppCapabilityAccessStatus> asked;
        ComPtr<ABI::Windows::Foundation::IAsyncInfo> info;
        std::string said = "unavailable";
        if (SUCCEEDED(RoGetActivationFactory(
                HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureAccess).Get(), IID_PPV_ARGS(&statics))) &&
            SUCCEEDED(statics->RequestAccessAsync(wgc::GraphicsCaptureAccessKind_Borderless, &asked)) &&
            SUCCEEDED(asked.As(&info))) {
            AsyncStatus status = AsyncStatus::Started;
            for (ULONGLONG until = GetTickCount64() + kAccessMs;
                 SUCCEEDED(info->get_Status(&status)) && status == AsyncStatus::Started && GetTickCount64() < until;) {
                Sleep(10);
            }
            access::AppCapabilityAccessStatus answer = access::AppCapabilityAccessStatus_Allowed;
            if (status == AsyncStatus::Completed && SUCCEEDED(asked->GetResults(&answer))) {
                denied = answer == access::AppCapabilityAccessStatus_DeniedByUser ||
                         answer == access::AppCapabilityAccessStatus_DeniedBySystem;
                said = std::to_string(static_cast<int>(answer));
            } else {
                if (status == AsyncStatus::Started) info->Cancel();
                said = "no answer";
            }
        }
        std::fprintf(stderr, "ac-helper: borderless capture access: %s\n", said.c_str());
        std::fflush(stderr);
    });
    return denied;
}

// Shared Direct3D 11 device and WinRT wrapper reused across captures; context_lock serializes immediate-context use.
struct D3DDevice {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice> direct3d;
    std::mutex context_lock;
};

std::mutex g_d3d_lock;
std::shared_ptr<D3DDevice> g_d3d;

bool is_device_lost(HRESULT hr) {
    return hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET || hr == DXGI_ERROR_DEVICE_HUNG ||
           hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR;
}

bool device_healthy(ID3D11Device* device) {
    return device && SUCCEEDED(device->GetDeviceRemovedReason());
}

std::shared_ptr<D3DDevice> acquire_d3d_device() {
    // Keep the process MTA alive so the cached WinRT IDirect3DDevice stays valid between op threads.
    static std::once_flag mta_once;
    std::call_once(mta_once, [] {
        CO_MTA_USAGE_COOKIE cookie = nullptr;
        CoIncrementMTAUsage(&cookie);
    });
    std::lock_guard<std::mutex> hold(g_d3d_lock);
    if (g_d3d && device_healthy(g_d3d->device.Get())) return g_d3d;
    g_d3d.reset();
    auto created = std::make_shared<D3DDevice>();
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IInspectable> inspectable;
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr,
                                 0, D3D11_SDK_VERSION, &created->device, nullptr, &created->context)) ||
        FAILED(created->device.As(&dxgi)) ||
        FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &inspectable)) ||
        FAILED(inspectable.As(&created->direct3d))) {
        return nullptr;
    }
    ComPtr<ID3D11Multithread> multithread;
    if (SUCCEEDED(created->context.As(&multithread))) multithread->SetMultithreadProtected(TRUE);
    g_d3d = created;
    return g_d3d;
}

void reset_d3d_device(const std::shared_ptr<D3DDevice>& broken) {
    std::lock_guard<std::mutex> hold(g_d3d_lock);
    if (g_d3d == broken) g_d3d.reset();
}

using FrameArrivedInterface =
    ABI::Windows::Foundation::ITypedEventHandler<wgc::Direct3D11CaptureFramePool*, IInspectable*>;

// Signals an auto-reset Win32 event when a WGC frame arrives; owns the event handle until COM refcount reaches zero,
// so an in-flight callback can never signal a closed handle.
class FrameArrivedHandler final : public FrameArrivedInterface, public IAgileObject {
public:
    explicit FrameArrivedHandler(HANDLE event) : event_(event) {}
    ~FrameArrivedHandler() {
        if (event_) CloseHandle(event_);
    }
    FrameArrivedHandler(const FrameArrivedHandler&) = delete;
    FrameArrivedHandler& operator=(const FrameArrivedHandler&) = delete;

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG left = --refs_;
        if (!left) delete this;
        return left;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
        if (!out) return E_POINTER;
        if (iid == __uuidof(IUnknown) || iid == __uuidof(FrameArrivedInterface)) {
            *out = static_cast<FrameArrivedInterface*>(this);
        } else if (iid == __uuidof(IAgileObject)) {
            *out = static_cast<IAgileObject*>(this);
        } else {
            *out = nullptr;
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Invoke(wgc::IDirect3D11CaptureFramePool*, IInspectable*) override {
        if (event_) SetEvent(event_);
        return S_OK;
    }

private:
    std::atomic<ULONG> refs_{1};
    HANDLE event_ = nullptr;
};

// One frame capture attempt on d3d; sets device_lost when a D3D11/DXGI device reset or removal occurred.
std::string grab_item_once(const std::shared_ptr<D3DDevice>& d3d, wgc::IGraphicsCaptureItem* item,
                           ABI::Windows::Graphics::SizeInt32 size, Pixels& out, bool& device_lost) {
    device_lost = false;
    ComPtr<wgc::IDirect3D11CaptureFramePoolStatics2> pools;
    ComPtr<wgc::IDirect3D11CaptureFramePool> pool;
    ComPtr<wgc::IGraphicsCaptureSession> session;
    Closing pool_closing, session_closing;
    ComPtr<FrameArrivedInterface> arrived_handler;
    // Destroyed before session_closing and pool_closing so the callback is revoked before closing the session or pool.
    struct TokenGuard {
        ComPtr<wgc::IDirect3D11CaptureFramePool> pool;
        EventRegistrationToken token{};
        bool registered = false;
        ~TokenGuard() {
            if (registered && pool) pool->remove_FrameArrived(token);
        }
    } arrived_guard;

    HRESULT hr = RoGetActivationFactory(
        HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(), IID_PPV_ARGS(&pools));
    if (SUCCEEDED(hr)) {
        hr = pools->CreateFreeThreaded(
            d3d->direct3d.Get(),
            ABI::Windows::Graphics::DirectX::DirectXPixelFormat::DirectXPixelFormat_B8G8R8A8UIntNormalized, 1, size,
            &pool);
    }
    if (FAILED(hr) || !pool) {
        device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
        return "cannot create a capture frame pool";
    }
    pool_closing.object = pool;

    HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!event) return "cannot create a capture frame pool";
    arrived_handler.Attach(static_cast<FrameArrivedInterface*>(new FrameArrivedHandler(event)));
    hr = pool->add_FrameArrived(arrived_handler.Get(), &arrived_guard.token);
    if (FAILED(hr)) {
        device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
        return "cannot create a capture frame pool";
    }
    arrived_guard.pool = pool;
    arrived_guard.registered = true;

    hr = pool->CreateCaptureSession(item, &session);
    if (FAILED(hr) || !session) {
        device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
        return "cannot create a capture session";
    }
    session_closing.object = session;
    ComPtr<wgc::IGraphicsCaptureSession2> cursor;
    if (SUCCEEDED(session.As(&cursor))) cursor->put_IsCursorCaptureEnabled(false);
    // Where the OS lacks IsBorderRequired or refuses it, the yellow border stays.
    ComPtr<wgc::IGraphicsCaptureSession3> border;
    if (!borderless_denied() && SUCCEEDED(session.As(&border))) border->put_IsBorderRequired(false);
    hr = session->StartCapture();
    if (FAILED(hr)) {
        device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
        return "the capture session did not start";
    }
    ComPtr<wgc::IDirect3D11CaptureFrame> frame;
    const ULONGLONG until = GetTickCount64() + kFrameWaitMs;
    for (;;) {
        hr = pool->TryGetNextFrame(&frame);
        if (FAILED(hr)) {
            device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
            return "no frame came within the wait";
        }
        if (frame) break;
        ULONGLONG now = GetTickCount64();
        if (now >= until) break;
        DWORD wait_ms = static_cast<DWORD>(until - now);
        if (WaitForSingleObject(event, wait_ms) != WAIT_OBJECT_0) break;
    }
    if (!frame) {
        device_lost = !device_healthy(d3d->device.Get());
        return "no frame came within the wait";
    }
    Closing frame_closing{frame};
    ABI::Windows::Graphics::SizeInt32 content{};
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
    ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> texture;
    if (FAILED(frame->get_ContentSize(&content)) || FAILED(frame->get_Surface(&surface)) ||
        FAILED(surface.As(&access)) || FAILED(access->GetInterface(IID_PPV_ARGS(&texture)))) {
        device_lost = !device_healthy(d3d->device.Get());
        return "cannot read the frame's surface";
    }
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    // The pool's buffer keeps the size at the start; a window that has shrunk since fills only part of it.
    RECT cut{0, 0, static_cast<LONG>(std::min(desc.Width, static_cast<UINT>(std::max(content.Width, 1)))),
             static_cast<LONG>(std::min(desc.Height, static_cast<UINT>(std::max(content.Height, 1))))};
    UINT width = static_cast<UINT>(cut.right - cut.left);
    UINT height = static_cast<UINT>(cut.bottom - cut.top);
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.MiscFlags = 0;
    ComPtr<ID3D11Texture2D> staging;
    hr = d3d->device->CreateTexture2D(&desc, nullptr, &staging);
    if (FAILED(hr)) {
        device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
        return "cannot create a staging texture";
    }
    D3D11_BOX box{static_cast<UINT>(cut.left), static_cast<UINT>(cut.top), 0, static_cast<UINT>(cut.right),
                  static_cast<UINT>(cut.bottom), 1};
    {
        std::lock_guard<std::mutex> ctx(d3d->context_lock);
        d3d->context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        hr = d3d->context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
        if (FAILED(hr)) {
            device_lost = is_device_lost(hr) || !device_healthy(d3d->device.Get());
            return "cannot map the staging texture";
        }
        out.width = width;
        out.height = height;
        out.data.resize(static_cast<size_t>(width) * height * 4);
        for (UINT y = 0; y < height; ++y) {
            const BYTE* row = static_cast<const BYTE*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
            std::copy(row, row + static_cast<size_t>(width) * 4,
                      out.data.begin() + static_cast<ptrdiff_t>(y) * static_cast<ptrdiff_t>(width) * 4);
        }
        d3d->context->Unmap(staging.Get(), 0);
    }
    return {};
}

// One frame of item (size big) without the cursor, premultiplied BGRA; empty on success, else why not.
std::string grab_item(wgc::IGraphicsCaptureItem* item, ABI::Windows::Graphics::SizeInt32 size, Pixels& out) {
    std::string problem;
    for (int attempt = 0; attempt < 2; ++attempt) {
        std::shared_ptr<D3DDevice> d3d = acquire_d3d_device();
        if (!d3d) return "no Direct3D 11 device for Windows.Graphics.Capture";
        bool device_lost = false;
        problem = grab_item_once(d3d, item, size, out, device_lost);
        if (problem.empty() || !device_lost) return problem;
        reset_d3d_device(d3d);
    }
    return problem;
}

// One frame of the window without the cursor, premultiplied BGRA; empty on success, else why not.
std::string grab_window(HWND hwnd, Pixels& out) {
    ComPtr<IGraphicsCaptureItemInterop> interop;
    ComPtr<wgc::IGraphicsCaptureItem> item;
    ABI::Windows::Graphics::SizeInt32 size{};
    if (FAILED(RoGetActivationFactory(HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem).Get(),
                                      IID_PPV_ARGS(&interop))) ||
        FAILED(interop->CreateForWindow(hwnd, IID_PPV_ARGS(&item))) || FAILED(item->get_Size(&size)) ||
        size.Width <= 0 || size.Height <= 0) {
        return "Windows.Graphics.Capture cannot capture the window";
    }
    return grab_item(item.Get(), size, out);
}

// The long side scaled down to max_long_side when it is longer, the other side rounded to nearest (as on macOS).
void scaled_size(UINT& width, UINT& height, const json::Value* max_long_side) {
    UINT long_side = std::max(width, height);
    if (!max_long_side || max_long_side->i >= static_cast<int64_t>(long_side)) return;
    double scale = static_cast<double>(max_long_side->i) / long_side;
    width = std::max(1u, static_cast<UINT>(std::lround(width * scale)));
    height = std::max(1u, static_cast<UINT>(std::lround(height * scale)));
}

// The long side scaled down to side when it is longer, as scaled_size.
void fit_side(UINT& width, UINT& height, UINT side) {
    UINT long_side = std::max(width, height);
    if (side >= long_side) return;
    double scale = static_cast<double>(side) / long_side;
    width = std::max(1u, static_cast<UINT>(std::lround(width * scale)));
    height = std::max(1u, static_cast<UINT>(std::lround(height * scale)));
}

namespace limits = c12_generated::limits;

constexpr ULONGLONG kStreamPollMs = 12;  // how often the stream drains its pool and looks for its window
// The most JPEG bytes of a frame: its base64 leaves 64 KiB of max_line_bytes for the rest of the event.
constexpr size_t kStreamMaxBytes = (c12_generated::max_line_bytes - 65536) / 4 * 3;

// A frame's luma on a grid grid_width cells wide, its rows keeping the frame's aspect, transparency over white; each
// cell the mean of its pixels.
struct Grid {
    UINT width = 0, height = 0;
    std::vector<BYTE> cells;
};

Grid luma_grid(const Pixels& pixels) {
    Grid grid;
    grid.width = static_cast<UINT>(limits::stream_start_grid_width);
    grid.height = std::max(1u, static_cast<UINT>(std::lround(static_cast<double>(pixels.height) * grid.width / pixels.width)));
    std::vector<double> sums(static_cast<size_t>(grid.width) * grid.height, 0);
    std::vector<uint32_t> counts(sums.size(), 0);
    for (UINT y = 0; y < pixels.height; ++y) {
        UINT gy = std::min(grid.height - 1, static_cast<UINT>(static_cast<uint64_t>(y) * grid.height / pixels.height));
        const BYTE* row = &pixels.data[static_cast<size_t>(y) * pixels.width * 4];
        for (UINT x = 0; x < pixels.width; ++x) {
            UINT gx = static_cast<UINT>(static_cast<uint64_t>(x) * grid.width / pixels.width);
            const BYTE* p = row + static_cast<size_t>(x) * 4;
            int white = 255 - p[3];
            size_t k = static_cast<size_t>(gy) * grid.width + gx;
            sums[k] += 0.114 * (p[0] + white) + 0.587 * (p[1] + white) + 0.299 * (p[2] + white);
            ++counts[k];
        }
    }
    grid.cells.resize(sums.size());
    for (size_t k = 0; k < sums.size(); ++k) {
        grid.cells[k] = static_cast<BYTE>(counts[k] ? std::min(255.0, sums[k] / counts[k] + 0.5) : 0.0);
    }
    return grid;
}

// The share of cells whose luma moved more than cell_delta from before's; 1 when the grids differ in shape.
double grid_change(const Grid& now, const Grid& before) {
    if (now.width != before.width || now.height != before.height || now.cells.empty()) return 1;
    const int delta = static_cast<int>(limits::stream_start_cell_delta);
    size_t moved = 0;
    for (size_t k = 0; k < now.cells.size(); ++k) {
        if (std::abs(static_cast<int>(now.cells[k]) - static_cast<int>(before.cells[k])) > delta) ++moved;
    }
    return static_cast<double>(moved) / now.cells.size();
}

// sized (source scaled within max_side) as a JPEG at quality; over kStreamMaxBytes, encoded again at 0.5 and 0.3, then
// from source at half the size each time, and downscaled then. False when it cannot be encoded or no long side of 160
// fits.
bool stream_jpeg(IWICImagingFactory* factory, IWICBitmapSource* source, const Pixels& sized, float quality,
                 std::vector<BYTE>& bytes, UINT& width, UINT& height, bool& downscaled) {
    struct Step {
        UINT side;
        float quality;
    };
    UINT long_side = std::max(sized.width, sized.height);
    std::vector<Step> steps = {{long_side, quality}};
    for (float lower : {0.5f, 0.3f}) {
        if (lower < quality) steps.push_back({long_side, lower});
    }
    for (UINT side = long_side / 2; side >= 160; side /= 2) steps.push_back({side, std::min(quality, 0.3f)});
    for (size_t k = 0; k < steps.size(); ++k) {
        Pixels smaller;
        const Pixels* pixels = &sized;
        if (steps[k].side != long_side) {
            UINT w = sized.width, h = sized.height;
            fit_side(w, h, steps[k].side);
            if (!fit(factory, source, w, h, smaller)) return false;
            pixels = &smaller;
        }
        if (!encode(factory, *pixels, true, bytes, steps[k].quality)) return false;
        if (bytes.size() <= kStreamMaxBytes) {
            width = pixels->width;
            height = pixels->height;
            downscaled = k > 0;
            return true;
        }
    }
    return false;
}

// The stream of one window: its worker thread owns the frame pool and the session.
struct Stream {
    HWND hwnd = nullptr;
    DWORD pid = 0;
    UINT max_side = 0;
    float quality = 0;
    bool video = false;
    UINT video_fps = 0;
    ULONGLONG interval_ms = 0;
    std::atomic<bool> live{false};  // stream.start has answered; its events go out until the stream stops
    std::atomic<bool> stop{false};
    std::mutex wake_lock;
    std::condition_variable wake;
    std::thread worker;
};

// One stream.start or stream.stop at a time; held while the old worker is joined and the new one starts.
std::mutex g_stream_ops;
// g_stream and g_stream_answering. Never held while an event is written: the answered callback takes it under the
// session lock.
std::mutex g_stream_lock;
std::shared_ptr<Stream> g_stream;            // the one stream
std::shared_ptr<Stream> g_stream_answering;  // the stream whose stream.start success is being written
std::atomic<int64_t> g_stream_seq{0};

// Stops s and waits for its worker; the caller has taken s from g_stream.
void finish(const std::shared_ptr<Stream>& s) {
    s->live = false;
    {
        std::lock_guard<std::mutex> hold(s->wake_lock);
        s->stop = true;
    }
    s->wake.notify_all();
    if (s->worker.joinable()) s->worker.join();
}

// Waits up to kStreamPollMs, less once s is stopped or goes live.
void nap(Stream& s) {
    std::unique_lock<std::mutex> hold(s.wake_lock);
    s.wake.wait_for(hold, std::chrono::milliseconds(kStreamPollMs), [&] { return s.stop.load(); });
}

// On s's worker: its window went or its capture failed. stream.ended goes when s is still the stream; the worker then
// ends on its own.
void stream_ended(const std::shared_ptr<Stream>& s, const char* reason) {
    bool current = false;
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        current = g_stream == s;
        if (current) g_stream.reset();
    }
    if (!current) return;
    s->worker.detach();
    json::Value data = json::object();
    data.set("window_id", win32::handle_id(s->hwnd));
    data.set("reason", json::str(reason));
    send_event("stream.ended", std::move(data), s->live);
    s->live = false;
}

// Runs under the session lock right after stream.start's success is written: the stream's frames go out from now on.
void stream_answered() {
    std::lock_guard<std::mutex> hold(g_stream_lock);
    if (g_stream_answering && g_stream_answering == g_stream) {
        g_stream->live = true;
        g_stream->wake.notify_all();
    }
    g_stream_answering.reset();
}

// hwnd's DWM bounds, else its window rect, and its owner; false once it is gone or neither rect can be read.
bool window_seen(HWND hwnd, RECT& bounds, DWORD& pid) {
    if (!IsWindow(hwnd)) return false;
    pid = win32::owner_pid(hwnd);
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof bounds))) return true;
    return GetWindowRect(hwnd, &bounds) != FALSE;
}

// The worker of s: sets up the capture and hands started its problem (empty when it runs), then, once stream.start has
// answered, drains the pool every kStreamPollMs into a staging copy of the newest frame and sends that frame when
// interval_ms has passed since the last one sent and its grid changed enough.
void stream_worker(std::shared_ptr<Stream> s, std::promise<std::string> started) {
    Com com;
    std::shared_ptr<D3DDevice> d3d;
    ComPtr<IGraphicsCaptureItemInterop> interop;
    ComPtr<wgc::IGraphicsCaptureItem> item;
    ComPtr<wgc::IDirect3D11CaptureFramePoolStatics2> pools;
    ComPtr<wgc::IDirect3D11CaptureFramePool> pool;
    ComPtr<wgc::IGraphicsCaptureSession> session;
    Closing pool_closing, session_closing;
    ABI::Windows::Graphics::SizeInt32 size{};
    const auto format = ABI::Windows::Graphics::DirectX::DirectXPixelFormat::DirectXPixelFormat_B8G8R8A8UIntNormalized;
    ComPtr<IWICImagingFactory> factory = wic_factory();
    std::string problem;
    if (!factory) {
        problem = "cannot create a WIC imaging factory";
    } else if (!(d3d = acquire_d3d_device())) {
        problem = "no Direct3D 11 device for Windows.Graphics.Capture";
    } else if (FAILED(RoGetActivationFactory(
                   HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem).Get(), IID_PPV_ARGS(&interop))) ||
               FAILED(interop->CreateForWindow(s->hwnd, IID_PPV_ARGS(&item))) || FAILED(item->get_Size(&size)) ||
               size.Width <= 0 || size.Height <= 0) {
        problem = "Windows.Graphics.Capture cannot capture the window";
    } else if (FAILED(RoGetActivationFactory(
                   HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(),
                   IID_PPV_ARGS(&pools)))) {
        problem = "cannot create a capture frame pool";
    } else {
        for (int attempt = 0; attempt < 2; ++attempt) {
            if (!d3d && !(d3d = acquire_d3d_device())) {
                problem = "no Direct3D 11 device for Windows.Graphics.Capture";
                break;
            }
            HRESULT hr = pools->CreateFreeThreaded(d3d->direct3d.Get(), format, 2, size, &pool);
            if (SUCCEEDED(hr) && pool) {
                problem.clear();
                break;
            }
            pool.Reset();
            problem = "cannot create a capture frame pool";
            if (!(is_device_lost(hr) || !device_healthy(d3d->device.Get()))) break;
            reset_d3d_device(d3d);
            d3d.reset();
        }
        if (problem.empty()) {
            pool_closing.object = pool;
            if (FAILED(pool->CreateCaptureSession(item.Get(), &session))) {
                problem = "cannot create a capture session";
            } else {
                session_closing.object = session;
                ComPtr<wgc::IGraphicsCaptureSession2> cursor;
                if (SUCCEEDED(session.As(&cursor))) cursor->put_IsCursorCaptureEnabled(false);
                ComPtr<wgc::IGraphicsCaptureSession3> border;
                if (!borderless_denied() && SUCCEEDED(session.As(&border))) border->put_IsBorderRequired(false);
                HRESULT hr = session->StartCapture();
                if (FAILED(hr)) {
                    if (is_device_lost(hr) || !device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                    problem = "the capture session did not start";
                }
            }
        }
    }
    started.set_value(problem);
    if (!problem.empty()) return;
    while (!s->stop && !s->live) nap(*s);
    ComPtr<ID3D11Texture2D> staging;  // the newest frame not yet decided on, while fresh
    bool fresh = false;
    double captured_at = 0;
    std::chrono::steady_clock::time_point captured{};
    bool sent_any = false;
    ULONGLONG last_sent = 0;
    Grid last_grid;
    capture::WindowEncoder encoder(s->video_fps);
    while (!s->stop) {
        if (!IsWindow(s->hwnd) || win32::owner_pid(s->hwnd) != s->pid) return stream_ended(s, "window_gone");
        ComPtr<wgc::IDirect3D11CaptureFrame> newest;
        for (;;) {
            ComPtr<wgc::IDirect3D11CaptureFrame> next;
            HRESULT hr = pool->TryGetNextFrame(&next);
            if (FAILED(hr)) {
                if (is_device_lost(hr) || !device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                return stream_ended(s, IsWindow(s->hwnd) ? "failed" : "window_gone");
            }
            if (!next) break;
            Closing older{newest};
            newest = next;
        }
        bool resized = false;
        if (newest) {
            Closing frame_closing{newest};
            ABI::Windows::Graphics::SizeInt32 content{};
            ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
            ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
            ComPtr<ID3D11Texture2D> texture;
            if (FAILED(newest->get_ContentSize(&content)) || FAILED(newest->get_Surface(&surface)) ||
                FAILED(surface.As(&access)) || FAILED(access->GetInterface(IID_PPV_ARGS(&texture)))) {
                if (!device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                return stream_ended(s, "failed");
            }
            D3D11_TEXTURE2D_DESC desc{};
            texture->GetDesc(&desc);
            UINT width = std::min(desc.Width, static_cast<UINT>(std::max(content.Width, 1)));
            UINT height = std::min(desc.Height, static_cast<UINT>(std::max(content.Height, 1)));
            D3D11_TEXTURE2D_DESC staged{};
            if (staging) staging->GetDesc(&staged);
            if (!staging || staged.Width != width || staged.Height != height) {
                desc.Width = width;
                desc.Height = height;
                desc.MipLevels = 1;
                desc.ArraySize = 1;
                desc.Usage = D3D11_USAGE_STAGING;
                desc.BindFlags = 0;
                desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                desc.MiscFlags = 0;
                staging.Reset();
                HRESULT hr = d3d->device->CreateTexture2D(&desc, nullptr, &staging);
                if (FAILED(hr)) {
                    if (is_device_lost(hr) || !device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                    return stream_ended(s, "failed");
                }
            }
            D3D11_BOX box{0, 0, 0, width, height, 1};
            {
                std::lock_guard<std::mutex> ctx(d3d->context_lock);
                d3d->context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
            }
            FILETIME now{};
            GetSystemTimePreciseAsFileTime(&now);
            captured_at = win32::unix_seconds(now);
            captured = std::chrono::steady_clock::now();
            fresh = true;
            resized = content.Width != size.Width || content.Height != size.Height;
            if (resized) size = content;
        }
        // The pool's buffers keep the size they were made with; a resized window gets buffers of its new size.
        if (resized) {
            HRESULT hr = pool->Recreate(d3d->direct3d.Get(), format, 2, size);
            if (FAILED(hr)) {
                if (is_device_lost(hr) || !device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                return stream_ended(s, "failed");
            }
        }
        ULONGLONG now = GetTickCount64();
        if (fresh && s->live && (!sent_any || now - last_sent >= s->interval_ms)) {
            fresh = false;
            D3D11_TEXTURE2D_DESC staged{};
            staging->GetDesc(&staged);
            Pixels frame;
            {
                std::lock_guard<std::mutex> ctx(d3d->context_lock);
                D3D11_MAPPED_SUBRESOURCE mapped{};
                HRESULT hr = d3d->context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
                if (FAILED(hr)) {
                    if (is_device_lost(hr) || !device_healthy(d3d->device.Get())) reset_d3d_device(d3d);
                    return stream_ended(s, "failed");
                }
                frame.width = staged.Width;
                frame.height = staged.Height;
                frame.data.resize(static_cast<size_t>(frame.width) * frame.height * 4);
                for (UINT y = 0; y < frame.height; ++y) {
                    const BYTE* row = static_cast<const BYTE*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
                    std::copy(row, row + static_cast<size_t>(frame.width) * 4,
                              frame.data.begin() + static_cast<ptrdiff_t>(y) * static_cast<ptrdiff_t>(frame.width) * 4);
                }
                d3d->context->Unmap(staging.Get(), 0);
            }
            UINT width = frame.width, height = frame.height;
            fit_side(width, height, s->max_side);
            if (s->video) {
                width = std::max(2u, width & ~1u);
                height = std::max(2u, height & ~1u);
            }
            ComPtr<IWICBitmap> bitmap;
            Pixels sized;
            if (FAILED(factory->CreateBitmapFromMemory(frame.width, frame.height, GUID_WICPixelFormat32bppPBGRA,
                                                       frame.width * 4, static_cast<UINT>(frame.data.size()),
                                                       frame.data.data(), &bitmap)) ||
                !fit(factory.Get(), bitmap.Get(), width, height, sized)) {
                return stream_ended(s, "failed");
            }
            Grid grid = luma_grid(sized);
            double change = sent_any ? grid_change(grid, last_grid) : 1;
            if (!sent_any || change > 0) {
                RECT before{};
                DWORD before_pid = 0;
                bool seen = window_seen(s->hwnd, before, before_pid);
                std::vector<BYTE> bytes;
                UINT encoded_width = width, encoded_height = height;
                bool downscaled = false;
                if (s->video && (!encoder.encode(sized.data.data(), width, height, s->quality, s->stop, bytes)
                    || bytes.size() > kStreamMaxBytes)) return stream_ended(s, "failed");
                RECT bounds{};
                DWORD pid = 0;
                // A move keeps the window's content; a frame of its old size or of another owner does not go, and the
                // next one goes whatever its change.
                if (!seen || !window_seen(s->hwnd, bounds, pid) || before_pid != s->pid || pid != s->pid ||
                    bounds.right - bounds.left != before.right - before.left ||
                    bounds.bottom - bounds.top != before.bottom - before.top) {
                    sent_any = false;
                } else if (s->video || stream_jpeg(factory.Get(), bitmap.Get(), sized, s->quality, bytes, encoded_width, encoded_height, downscaled)) {
                    json::Value data = json::object();
                    data.set("seq", json::integer(++g_stream_seq));
                    data.set("window_id", win32::handle_id(s->hwnd));
                    data.set("width", json::integer(encoded_width));
                    data.set("height", json::integer(encoded_height));
                    data.set("bounds", win32::rect(bounds));
                    data.set("captured_at", json::number(captured_at));
                    data.set("capture_ms", json::number(std::chrono::duration<double, std::milli>(
                        std::chrono::steady_clock::now() - captured).count()));
                    data.set("change_ratio", json::number(change));
                    data.set(s->video ? "avc" : "jpeg", json::str(base64(bytes)));
                    if (!s->video) data.set("downscaled", json::boolean(downscaled));
                    send_event(s->video ? "stream.video" : "stream.frame", std::move(data), s->live);
                    sent_any = true;
                    last_sent = now;
                    last_grid = std::move(grid);
                } else {
                    std::fprintf(stderr, "ac-helper: dropped a stream frame that no JPEG fits a line for\n");
                    std::fflush(stderr);
                }
            }
        }
        nap(*s);
    }
}

}  // namespace

Outcome capture_window(const json::Value& params) {
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(params.get("window_id")->i));
    if (!IsWindow(hwnd) || IsIconic(hwnd)) return failure("window_gone", "the window is gone or minimized");
    const json::Value* format = params.get("format");
    bool jpeg = format && format->s == "jpeg";
    Com com;
    ComPtr<IWICImagingFactory> factory = wic_factory();
    if (!factory) return failure("internal", "cannot create a WIC imaging factory");
    Pixels frame;
    std::string problem = grab_window(hwnd, frame);
    if (!problem.empty()) return failure(IsWindow(hwnd) ? "capture_failed" : "window_gone", problem);
    UINT width = frame.width, height = frame.height;
    scaled_size(width, height, params.get("max_long_side"));
    ComPtr<IWICBitmap> bitmap;
    Pixels sized;
    std::vector<BYTE> bytes;
    if (FAILED(factory->CreateBitmapFromMemory(frame.width, frame.height, GUID_WICPixelFormat32bppPBGRA,
                                               frame.width * 4, static_cast<UINT>(frame.data.size()),
                                               frame.data.data(), &bitmap)) ||
        !fit(factory.Get(), bitmap.Get(), width, height, sized) || !encode(factory.Get(), sized, jpeg, bytes)) {
        return failure("capture_failed", "the frame could not be scaled or encoded");
    }
    const json::Value* max_bytes = params.get("max_bytes");
    if (static_cast<int64_t>(bytes.size()) > (max_bytes ? max_bytes->i : kDefaultMaxBytes)) {
        return failure("too_large", "the encoded image has " + std::to_string(bytes.size()) + " bytes, over " +
                                        (max_bytes ? "max_bytes" : "the default max_bytes"));
    }
    json::Value image = json::object();
    image.set("format", json::str(jpeg ? "jpeg" : "png"));
    image.set("width", json::integer(width));
    image.set("height", json::integer(height));
    image.set("data", json::str(base64(bytes)));
    UINT dpi = GetDpiForWindow(hwnd);
    json::Value result = json::object();
    result.set("image", std::move(image));
    result.set("scale", json::number((dpi ? dpi : 96) / 96.0));
    return success(std::move(result));
}

Outcome stream_start(const json::Value& params) {
    const json::Value* fps = params.get("max_fps");
    double max_fps = fps ? fps->n : static_cast<double>(limits::stream_start_max_fps);
    if (!(max_fps > 0) || max_fps > static_cast<double>(limits::stream_start_max_fps)) {
        return failure("bad_request", "max_fps must be above 0 and at most " + std::to_string(limits::stream_start_max_fps));
    }
    const json::Value* side = params.get("max_side");
    int64_t max_side = side ? side->i : static_cast<int64_t>(limits::stream_start_max_side);
    if (max_side > static_cast<int64_t>(limits::stream_start_max_side)) {
        return failure("bad_request", "max_side must be at most " + std::to_string(limits::stream_start_max_side));
    }
    const json::Value* given = params.get("quality");
    double quality = given ? given->n : limits::stream_start_quality_percent / 100.0;
    if (!(quality > 0) || quality > 1) return failure("bad_request", "quality must be above 0 and at most 1");
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(params.get("window_id")->i));
    int64_t pid = params.get("pid")->i;
    if (!IsWindow(hwnd) || IsIconic(hwnd) || static_cast<int64_t>(win32::owner_pid(hwnd)) != pid) {
        return failure("window_gone", "window " + std::to_string(params.get("window_id")->i) + " is not a window of process " +
                                          std::to_string(pid));
    }
    std::lock_guard<std::mutex> ops(g_stream_ops);
    if (!commit(*this_request())) return failure("cancelled", "the request was answered before it started");
    auto s = std::make_shared<Stream>();
    s->hwnd = hwnd;
    s->pid = static_cast<DWORD>(pid);
    s->max_side = static_cast<UINT>(max_side);
    s->quality = static_cast<float>(quality);
    s->video = win32::flag(params, "video");
    s->video_fps = static_cast<UINT>(std::max(1LL, std::llround(max_fps)));
    s->interval_ms = static_cast<ULONGLONG>(std::llround(1000 / max_fps));
    std::shared_ptr<Stream> old;
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        old = std::move(g_stream);
        g_stream = s;
    }
    if (old) finish(old);
    std::promise<std::string> started;
    std::future<std::string> problem = started.get_future();
    auto drop = [&s] {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        if (g_stream == s) g_stream.reset();
    };
    try {
        s->worker = std::thread(stream_worker, s, std::move(started));
    } catch (const std::exception&) {
        drop();
        return failure("internal", "cannot start the stream's thread");
    }
    if (problem.wait_for(std::chrono::milliseconds(limits::stream_start_start_ms)) != std::future_status::ready) {
        drop();
        s->stop = true;
        s->worker.detach();  // it ends once its setup returns
        return failure("timeout", "the capture did not start within " + std::to_string(limits::stream_start_start_ms) + " ms");
    }
    std::string why = problem.get();
    if (!why.empty()) {
        drop();
        finish(s);
        return failure(IsWindow(hwnd) ? "capture_failed" : "window_gone", why);
    }
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        g_stream_answering = s;
    }
    json::Value result = json::object();
    result.set("window_id", win32::handle_id(hwnd));
    result.set("capturer_pid", json::integer(GetCurrentProcessId()));
    result.set("replaced", json::boolean(old != nullptr));
    Outcome out = success(std::move(result));
    out.answered = stream_answered;
    return out;
}

Outcome stream_stop(const json::Value&) {
    std::lock_guard<std::mutex> ops(g_stream_ops);
    std::shared_ptr<Stream> s;
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        s = std::move(g_stream);
        g_stream.reset();
    }
    if (s) finish(s);
    json::Value result = json::object();
    result.set("stopped", json::boolean(s != nullptr));
    return success(std::move(result));
}

std::string grab_window_frame(void* hwnd, unsigned& width, unsigned& height, std::vector<unsigned char>& bgra) {
    Pixels frame;
    std::string problem = grab_window(static_cast<HWND>(hwnd), frame);
    width = frame.width;
    height = frame.height;
    bgra = std::move(frame.data);
    return problem;
}
