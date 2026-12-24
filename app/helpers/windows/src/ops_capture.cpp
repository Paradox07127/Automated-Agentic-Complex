// Windows.Graphics.Capture; WIC scales and encodes. No pixel leaves the process except in an answer.
#define NOMINMAX
#include <windows.h>
#include <comdef.h>
#include <d3d11.h>
#include <d3d11_4.h>
#include <dxgi.h>
#include <inspectable.h>
#include <roapi.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <windows.foundation.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/wrappers/corewrappers.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "win32.h"

#pragma comment(lib, "crypt32.lib")

namespace {

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HStringReference;
namespace wgc = ABI::Windows::Graphics::Capture;

constexpr ULONGLONG kFrameWaitMs = 2000;  // inside capture.window's timeout_ms of 5000
// Their base64 leaves 64 KiB of max_line_bytes for the rest of the line.
constexpr size_t kImageBytes = (c12_generated::max_line_bytes - 65536) / 4 * 3;

// Closes a capture object when it goes out of scope, which stops the capture at once.
struct Closing {
    ComPtr<IUnknown> object;
    ~Closing() {
        ComPtr<ABI::Windows::Foundation::IClosable> closable;
        if (object && SUCCEEDED(object.As(&closable))) closable->Close();
    }
};

std::string base64(const std::vector<BYTE>& bytes) {
    DWORD size = static_cast<DWORD>((bytes.size() + 2) / 3 * 4 + 1);  // with a NUL
    std::string out(size, '\0');
    CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()), CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF,
                         out.data(), &size);
    out.pop_back();
    return out;
}

ComPtr<IWICImagingFactory> wic_factory() {
    ComPtr<IWICImagingFactory> factory;
    CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    return factory;
}

}  // namespace

bool bitmap_of(IWICImagingFactory* factory, const Pixels& pixels, IWICBitmap** out) {
    return SUCCEEDED(factory->CreateBitmapFromMemory(pixels.width, pixels.height, GUID_WICPixelFormat32bppPBGRA,
                                                     pixels.width * 4, static_cast<UINT>(pixels.data.size()),
                                                     const_cast<BYTE*>(pixels.data.data()), out));
}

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

namespace {

// Premultiplied BGRA as PNG (straight BGRA) or JPEG (quality 0.8, transparency over white).
bool encode(IWICImagingFactory* factory, const Pixels& pixels, bool jpeg, std::vector<BYTE>& bytes) {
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
        _variant_t quality(0.8f);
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

// Asked once, before the first capture; when it is denied captures keep the yellow border.
bool borderless_denied() {
    namespace access = ABI::Windows::Security::Authorization::AppCapabilityAccess;
    static const bool denied = [] {
        bool refused = false;
        ComPtr<wgc::IGraphicsCaptureAccessStatics> statics;
        ComPtr<__FIAsyncOperation_1_Windows__CSecurity__CAuthorization__CAppCapabilityAccess__CAppCapabilityAccessStatus> asked;
        std::string said = "unavailable";
        if (SUCCEEDED(RoGetActivationFactory(
                HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureAccess).Get(), IID_PPV_ARGS(&statics))) &&
            SUCCEEDED(statics->RequestAccessAsync(wgc::GraphicsCaptureAccessKind_Borderless, &asked))) {
            access::AppCapabilityAccessStatus answer = access::AppCapabilityAccessStatus_Allowed;
            if (win32::await(asked.Get(), GetTickCount64() + kAccessMs) && SUCCEEDED(asked->GetResults(&answer))) {
                refused = answer == access::AppCapabilityAccessStatus_DeniedByUser ||
                          answer == access::AppCapabilityAccessStatus_DeniedBySystem;
                said = std::to_string(static_cast<int>(answer));
            } else {
                said = "no answer";
            }
        }
        std::fprintf(stderr, "ac-helper: borderless capture access: %s\n", said.c_str());
        std::fflush(stderr);
        return refused;
    }();
    return denied;
}

// context_lock serializes the immediate context.
struct D3DDevice {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice> direct3d;
    std::mutex context_lock;
};

std::mutex g_d3d_lock;
std::shared_ptr<D3DDevice> g_d3d;

bool lost(const D3DDevice& d3d, HRESULT hr) {
    return hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET || hr == DXGI_ERROR_DEVICE_HUNG ||
           hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR || FAILED(d3d.device->GetDeviceRemovedReason());
}

std::shared_ptr<D3DDevice> acquire_d3d_device() {
    // Keep the process MTA alive so the cached WinRT IDirect3DDevice stays valid between op threads.
    static CO_MTA_USAGE_COOKIE cookie = nullptr;
    std::lock_guard<std::mutex> hold(g_d3d_lock);
    if (!cookie) CoIncrementMTAUsage(&cookie);
    if (g_d3d && !lost(*g_d3d, S_OK)) return g_d3d;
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

// Whether hr or the device says that it is lost; the next acquire_d3d_device then makes a new one.
bool drop_if_lost(const std::shared_ptr<D3DDevice>& d3d, HRESULT hr) {
    if (!lost(*d3d, hr)) return false;
    std::lock_guard<std::mutex> hold(g_d3d_lock);
    if (g_d3d == d3d) g_d3d.reset();
    return true;
}

using FrameArrivedInterface =
    ABI::Windows::Foundation::ITypedEventHandler<wgc::Direct3D11CaptureFramePool*, IInspectable*>;

constexpr auto kFrameFormat =
    ABI::Windows::Graphics::DirectX::DirectXPixelFormat::DirectXPixelFormat_B8G8R8A8UIntNormalized;

// A frame pool and its session, closed at the end of the scope: the callback is revoked first, then the session closes.
struct Capture {
    Closing pool_closing, session_closing;
    ComPtr<wgc::IDirect3D11CaptureFramePool> pool;
    ComPtr<wgc::IGraphicsCaptureSession> session;
    struct Arrived {
        wgc::IDirect3D11CaptureFramePool* pool = nullptr;
        EventRegistrationToken token{};
        ~Arrived() {
            if (pool) pool->remove_FrameArrived(token);
        }
    } arrived;
};

// Not started, without the cursor. arrived runs on the pool's thread, and a frame may still be calling it after the
// capture is gone. Empty on success, else why not.
std::string open_capture(const D3DDevice& d3d, wgc::IGraphicsCaptureItem* item, ABI::Windows::Graphics::SizeInt32 size,
                         std::function<void()> arrived, Capture& out, HRESULT& hr) {
    ComPtr<wgc::IDirect3D11CaptureFramePoolStatics2> pools;
    hr = RoGetActivationFactory(
        HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(), IID_PPV_ARGS(&pools));
    if (SUCCEEDED(hr)) hr = pools->CreateFreeThreaded(d3d.direct3d.Get(), kFrameFormat, 1, size, &out.pool);
    if (FAILED(hr) || !out.pool) return "cannot create a capture frame pool";
    out.pool_closing.object = out.pool;
    using Microsoft::WRL::ClassicCom;
    auto handler = Microsoft::WRL::Callback<Microsoft::WRL::Implements<
        Microsoft::WRL::RuntimeClassFlags<ClassicCom>, FrameArrivedInterface, Microsoft::WRL::FtmBase>>(
        [arrived = std::move(arrived)](wgc::IDirect3D11CaptureFramePool*, IInspectable*) {
            arrived();
            return S_OK;
        });
    if (FAILED(hr = out.pool->add_FrameArrived(handler.Get(), &out.arrived.token))) return "cannot create a capture frame pool";
    out.arrived.pool = out.pool.Get();
    hr = out.pool->CreateCaptureSession(item, &out.session);
    if (FAILED(hr) || !out.session) return "cannot create a capture session";
    out.session_closing.object = out.session;
    ComPtr<wgc::IGraphicsCaptureSession2> cursor;
    if (SUCCEEDED(out.session.As(&cursor))) cursor->put_IsCursorCaptureEnabled(false);
    // Where the OS lacks IsBorderRequired or refuses it, the yellow border stays.
    ComPtr<wgc::IGraphicsCaptureSession3> border;
    if (!borderless_denied() && SUCCEEDED(out.session.As(&border))) border->put_IsBorderRequired(false);
    return {};
}

// The pool's buffers keep their size: a shrunk window fills part of one; of a grown one nothing is copied.
std::string stage(D3DDevice& d3d, wgc::IDirect3D11CaptureFrame* frame, ComPtr<ID3D11Texture2D>& staging,
                  HRESULT& hr) {
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
    ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> texture;
    ABI::Windows::Graphics::SizeInt32 content{};
    if (FAILED(hr = frame->get_ContentSize(&content)) || FAILED(hr = frame->get_Surface(&surface)) ||
        FAILED(hr = surface.As(&access)) || FAILED(hr = access->GetInterface(IID_PPV_ARGS(&texture)))) {
        return "cannot read the frame's surface";
    }
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    if (static_cast<UINT>(content.Width) > desc.Width || static_cast<UINT>(content.Height) > desc.Height) {
        return "the window grew while it was captured";
    }
    desc.Width = std::min(desc.Width, static_cast<UINT>(std::max(content.Width, 1)));
    desc.Height = std::min(desc.Height, static_cast<UINT>(std::max(content.Height, 1)));
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.MiscFlags = 0;
    if (FAILED(hr = d3d.device->CreateTexture2D(&desc, nullptr, &staging))) return "cannot create a staging texture";
    D3D11_BOX box{0, 0, 0, desc.Width, desc.Height, 1};
    std::lock_guard<std::mutex> ctx(d3d.context_lock);
    d3d.context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
    return {};
}

HRESULT read_back(D3DDevice& d3d, ID3D11Texture2D* staging, Pixels& out) {
    D3D11_TEXTURE2D_DESC desc{};
    staging->GetDesc(&desc);
    std::lock_guard<std::mutex> ctx(d3d.context_lock);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    HRESULT hr = d3d.context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) return hr;
    out.width = desc.Width;
    out.height = desc.Height;
    const size_t row = static_cast<size_t>(out.width) * 4;
    out.data.resize(row * out.height);
    for (size_t y = 0; y < out.height; ++y) {
        const BYTE* from = static_cast<const BYTE*>(mapped.pData) + y * mapped.RowPitch;
        std::copy(from, from + row, out.data.data() + y * row);
    }
    d3d.context->Unmap(staging, 0);
    return hr;
}

std::string grab_item_once(D3DDevice& d3d, wgc::IGraphicsCaptureItem* item, ABI::Windows::Graphics::SizeInt32 size,
                           Pixels& out, HRESULT& hr) {
    auto event = std::make_shared<win32::Handle>(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    Capture capture;
    std::string problem = open_capture(d3d, item, size, [event] { SetEvent(event->Get()); }, capture, hr);
    if (!problem.empty()) return problem;
    hr = capture.session->StartCapture();
    if (FAILED(hr)) return "the capture session did not start";
    ComPtr<wgc::IDirect3D11CaptureFrame> frame;
    const ULONGLONG until = GetTickCount64() + kFrameWaitMs;
    for (;;) {
        hr = capture.pool->TryGetNextFrame(&frame);
        if (FAILED(hr) || frame) break;
        ULONGLONG now = GetTickCount64();
        if (now >= until || WaitForSingleObject(event->Get(), static_cast<DWORD>(until - now)) != WAIT_OBJECT_0) break;
    }
    if (!frame) return "no frame came within the wait";
    Closing frame_closing{frame};
    ComPtr<ID3D11Texture2D> staging;
    problem = stage(d3d, frame.Get(), staging, hr);
    if (!problem.empty()) return problem;
    return FAILED(hr = read_back(d3d, staging.Get(), out)) ? "cannot map the staging texture" : "";
}

std::string grab_item(wgc::IGraphicsCaptureItem* item, ABI::Windows::Graphics::SizeInt32 size, Pixels& out) {
    std::string problem;
    for (int attempt = 0; attempt < 2; ++attempt) {
        std::shared_ptr<D3DDevice> d3d = acquire_d3d_device();
        if (!d3d) return "no Direct3D 11 device for Windows.Graphics.Capture";
        HRESULT hr = S_OK;
        problem = grab_item_once(*d3d, item, size, out, hr);
        if (problem.empty() || !drop_if_lost(d3d, hr)) return problem;
    }
    return problem;
}

constexpr const char* kProtected = "the window's display affinity keeps it out of captures";
constexpr const char* kNoItem = "Windows.Graphics.Capture cannot capture the window";

// Null when the window cannot be captured.
ComPtr<wgc::IGraphicsCaptureItem> capture_item(HWND hwnd, ABI::Windows::Graphics::SizeInt32& size) {
    ComPtr<IGraphicsCaptureItemInterop> interop;
    ComPtr<wgc::IGraphicsCaptureItem> item;
    if (FAILED(RoGetActivationFactory(HStringReference(RuntimeClass_Windows_Graphics_Capture_GraphicsCaptureItem).Get(),
                                      IID_PPV_ARGS(&interop))) ||
        FAILED(interop->CreateForWindow(hwnd, IID_PPV_ARGS(&item))) || FAILED(item->get_Size(&size)) ||
        size.Width <= 0 || size.Height <= 0) {
        return nullptr;
    }
    return item;
}

}  // namespace

std::string grab_window(void* window, Pixels& out) {
    HWND hwnd = static_cast<HWND>(window);
    if (win32::capture_protected(hwnd)) return kProtected;
    ABI::Windows::Graphics::SizeInt32 size{};
    ComPtr<wgc::IGraphicsCaptureItem> item = capture_item(hwnd, size);
    return item ? grab_item(item.Get(), size, out) : kNoItem;
}

namespace {

// As on macOS: the other side rounded to nearest.
void fit_side(UINT& width, UINT& height, UINT side) {
    UINT long_side = std::max(width, height);
    if (side >= long_side) return;
    double scale = static_cast<double>(side) / long_side;
    width = std::max(1u, static_cast<UINT>(std::lround(width * scale)));
    height = std::max(1u, static_cast<UINT>(std::lround(height * scale)));
}

}  // namespace

Outcome capture_window(const json::Value& params) {
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(params.get("window_id")->i));
    if (!IsWindow(hwnd) || IsIconic(hwnd)) return failure("window_gone", "the window is gone or minimized");
    const json::Value* format = params.get("format");
    bool jpeg = format && format->s == "jpeg";
    win32::Com com;
    ComPtr<IWICImagingFactory> factory = wic_factory();
    if (!factory) return failure("internal", "cannot create a WIC imaging factory");
    Pixels frame;
    std::string problem = grab_window(hwnd, frame);
    if (!problem.empty()) return failure(IsWindow(hwnd) ? "capture_failed" : "window_gone", problem);
    UINT width = frame.width, height = frame.height;
    if (const json::Value* side = params.get("max_long_side")) {
        fit_side(width, height, static_cast<UINT>(std::min<int64_t>(side->i, UINT_MAX)));
    }
    ComPtr<IWICBitmap> bitmap;
    Pixels sized;
    std::vector<BYTE> bytes;
    if (!bitmap_of(factory.Get(), frame, &bitmap) || !fit(factory.Get(), bitmap.Get(), width, height, sized) ||
        !encode(factory.Get(), sized, jpeg, bytes)) {
        return failure("capture_failed", "the frame could not be scaled or encoded");
    }
    if (bytes.size() > kImageBytes) {
        return failure("too_large", "the encoded image has " + std::to_string(bytes.size()) + " bytes, over " +
                                        std::to_string(kImageBytes));
    }
    json::Value image = json::object({
        {"format", json::str(jpeg ? "jpeg" : "png")},
        {"width", json::integer(width)},
        {"height", json::integer(height)},
        {"data", json::str(base64(bytes))},
    });
    UINT dpi = GetDpiForWindow(hwnd);
    return success(json::object({{"image", std::move(image)}, {"scale", json::number((dpi ? dpi : 96) / 96.0)}}));
}
