// Windows.Graphics.Capture; WIC scales and encodes. No pixel leaves the process except in an answer or event.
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
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "scale_corner.h"
#include "scale_mean.h"
#include "win32.h"
#include "window_encoder.h"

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
        _variant_t quality(jpeg_quality);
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
                         INT32 buffers, std::function<void()> arrived, Capture& out, HRESULT& hr) {
    ComPtr<wgc::IDirect3D11CaptureFramePoolStatics2> pools;
    hr = RoGetActivationFactory(
        HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(), IID_PPV_ARGS(&pools));
    if (SUCCEEDED(hr)) hr = pools->CreateFreeThreaded(d3d.direct3d.Get(), kFrameFormat, buffers, size, &out.pool);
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

void fit_side(UINT& width, UINT& height, UINT side);

// Draws a stream's pictures at their size, even for video.
struct Scaler {
    const UINT max_side;
    const bool video;
    ComPtr<ID3D11VertexShader> corner;
    ComPtr<ID3D11PixelShader> mean;
    ComPtr<ID3D11Buffer> ratio;
    ComPtr<ID3D11Texture2D> target;
    ComPtr<ID3D11RenderTargetView> view;

    void side(UINT& width, UINT& height) const {
        fit_side(width, height, max_side);
        if (video) {
            width = std::max(2u, width & ~1u);
            height = std::max(2u, height & ~1u);
        }
    }

    // The top left from_width by from_height of window's texture into target. The caller holds context_lock.
    HRESULT draw(D3DDevice& d3d, ID3D11Texture2D* window, UINT from_width, UINT from_height, UINT width, UINT height) {
        HRESULT hr = S_OK;
        ID3D11Device* device = d3d.device.Get();
        const CD3D11_BUFFER_DESC constants(16, D3D11_BIND_CONSTANT_BUFFER);
        if (!ratio && (FAILED(hr = device->CreateVertexShader(g_corner, sizeof g_corner, nullptr, &corner)) ||
                       FAILED(hr = device->CreatePixelShader(g_mean, sizeof g_mean, nullptr, &mean)) ||
                       FAILED(hr = device->CreateBuffer(&constants, nullptr, &ratio)))) {
            return hr;
        }
        D3D11_TEXTURE2D_DESC now{};
        if (target) target->GetDesc(&now);
        const CD3D11_TEXTURE2D_DESC sized(DXGI_FORMAT_B8G8R8A8_UNORM, width, height, 1, 1, D3D11_BIND_RENDER_TARGET);
        ComPtr<ID3D11ShaderResourceView> source;
        if (((now.Width != width || now.Height != height) &&
             (FAILED(hr = device->CreateTexture2D(&sized, nullptr, target.ReleaseAndGetAddressOf())) ||
              FAILED(hr = device->CreateRenderTargetView(target.Get(), nullptr, view.ReleaseAndGetAddressOf())))) ||
            FAILED(hr = device->CreateShaderResourceView(window, nullptr, &source))) {
            return hr;
        }
        const float ratios[4] = {static_cast<float>(from_width) / width, static_cast<float>(from_height) / height};
        const CD3D11_VIEWPORT port(0.0f, 0.0f, static_cast<float>(width), static_cast<float>(height));
        ID3D11DeviceContext* context = d3d.context.Get();
        context->UpdateSubresource(ratio.Get(), 0, nullptr, ratios, 0, 0);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(corner.Get(), nullptr, 0);
        context->PSSetShader(mean.Get(), nullptr, 0);
        context->PSSetConstantBuffers(0, 1, ratio.GetAddressOf());
        context->PSSetShaderResources(0, 1, source.GetAddressOf());
        context->RSSetViewports(1, &port);
        context->OMSetRenderTargets(1, view.GetAddressOf(), nullptr);
        context->Draw(3, 0);
        context->ClearState();
        return S_OK;
    }
};

// The pool's buffers keep their size: a shrunk window fills part of one; of a grown one (grew) nothing is copied. With a
// scaler staging gets the picture at the stream's size, else at the window's.
std::string stage(D3DDevice& d3d, wgc::IDirect3D11CaptureFrame* frame, ComPtr<ID3D11Texture2D>& staging,
                  ABI::Windows::Graphics::SizeInt32& content, bool& grew, HRESULT& hr, Scaler* scaler = nullptr) {
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
    ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> texture;
    if (FAILED(hr = frame->get_ContentSize(&content)) || FAILED(hr = frame->get_Surface(&surface)) ||
        FAILED(hr = surface.As(&access)) || FAILED(hr = access->GetInterface(IID_PPV_ARGS(&texture)))) {
        return "cannot read the frame's surface";
    }
    D3D11_TEXTURE2D_DESC desc{}, staged{};
    texture->GetDesc(&desc);
    grew = static_cast<UINT>(content.Width) > desc.Width || static_cast<UINT>(content.Height) > desc.Height;
    if (grew) return "the window grew while it was captured";
    desc.Width = std::min(desc.Width, static_cast<UINT>(std::max(content.Width, 1)));
    desc.Height = std::min(desc.Height, static_cast<UINT>(std::max(content.Height, 1)));
    const UINT width = desc.Width, height = desc.Height;
    if (scaler) scaler->side(desc.Width, desc.Height);
    if (staging) staging->GetDesc(&staged);
    if (!staging || staged.Width != desc.Width || staged.Height != desc.Height) {
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        desc.MiscFlags = 0;
        staging.Reset();
        if (FAILED(hr = d3d.device->CreateTexture2D(&desc, nullptr, &staging))) return "cannot create a staging texture";
    }
    D3D11_BOX box{0, 0, 0, desc.Width, desc.Height, 1};
    std::lock_guard<std::mutex> ctx(d3d.context_lock);
    if (desc.Width != width || desc.Height != height) {
        if (FAILED(hr = scaler->draw(d3d, texture.Get(), width, height, desc.Width, desc.Height))) return "cannot scale the frame";
        texture = scaler->target;
    }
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
    std::string problem = open_capture(d3d, item, size, 1, [event] { SetEvent(event->Get()); }, capture, hr);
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
    ABI::Windows::Graphics::SizeInt32 content{};
    ComPtr<ID3D11Texture2D> staging;
    bool grew = false;
    problem = stage(d3d, frame.Get(), staging, content, grew, hr);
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
constexpr const char* kNoEncoder = "this machine has no usable hardware H.264 encoder";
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

namespace limits = c12_generated::limits;

constexpr std::chrono::milliseconds kStreamLook{1000};  // how often a stream without frames looks for its window

// Luma, transparency over white; each cell the mean of its pixels.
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

// 1 when the grids differ in shape.
double grid_change(const Grid& now, const Grid& before) {
    if (now.width != before.width || now.height != before.height || now.cells.empty()) return 1;
    const int delta = static_cast<int>(limits::stream_start_cell_delta);
    size_t moved = 0;
    for (size_t k = 0; k < now.cells.size(); ++k) {
        if (std::abs(static_cast<int>(now.cells[k]) - static_cast<int>(before.cells[k])) > delta) ++moved;
    }
    return static_cast<double>(moved) / now.cells.size();
}

// Lower qualities, then half the size each time, until it fits kImageBytes; false below a long side of 160.
bool stream_jpeg(IWICImagingFactory* factory, const Pixels& sized, float quality, std::vector<BYTE>& bytes,
                 UINT& width, UINT& height, bool& downscaled) {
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
    ComPtr<IWICBitmap> source;
    for (size_t k = 0; k < steps.size(); ++k) {
        Pixels smaller;
        const Pixels* pixels = &sized;
        if (steps[k].side != long_side) {
            UINT w = sized.width, h = sized.height;
            fit_side(w, h, steps[k].side);
            if (!source && !bitmap_of(factory, sized, &source)) return false;
            if (!fit(factory, source.Get(), w, h, smaller)) return false;
            pixels = &smaller;
        }
        if (!encode(factory, *pixels, true, bytes, steps[k].quality)) return false;
        if (bytes.size() <= kImageBytes) {
            width = pixels->width;
            height = pixels->height;
            downscaled = k > 0;
            return true;
        }
    }
    return false;
}

struct Stream {
    HWND hwnd = nullptr;
    DWORD pid = 0;
    UINT max_side = 0;
    float quality = 0;
    bool video = false;
    UINT video_fps = 0;
    std::chrono::milliseconds interval{};
    std::atomic<bool> live{false};  // stream.start has answered; its events go out until the stream stops
    std::atomic<bool> stop{false};
    std::mutex wake_lock;
    std::condition_variable wake;
    bool woken = false;  // under wake_lock: a frame came, or live or stop was set
    std::thread worker;
};

void wake(Stream& s) {
    std::lock_guard<std::mutex> hold(s.wake_lock);
    s.woken = true;
    s.wake.notify_all();
}

// One stream.start or stream.stop at a time; held while the old worker is joined and the new one starts.
std::mutex g_stream_ops;
// g_stream. Never held while an event is written: the answered callback takes it under the session lock.
std::mutex g_stream_lock;
std::shared_ptr<Stream> g_stream;  // the one stream
std::atomic<int64_t> g_stream_seq{0};

// The caller has taken s from g_stream.
void finish(const std::shared_ptr<Stream>& s) {
    s->live = false;
    s->stop = true;
    wake(*s);
    if (s->worker.joinable()) s->worker.join();
}

void nap(Stream& s, std::chrono::steady_clock::duration most) {
    std::unique_lock<std::mutex> hold(s.wake_lock);
    s.wake.wait_for(hold, most, [&] { return s.woken; });
    s.woken = false;
}

// On s's worker, which then ends on its own.
void stream_ended(const std::shared_ptr<Stream>& s, const char* reason) {
    // A stop or start holds g_stream_ops until its answer; finish() joins this worker under it, after setting stop.
    std::unique_lock<std::mutex> ops(g_stream_ops, std::defer_lock);
    while (!ops.try_lock()) {
        if (s->stop) return;
        Sleep(10);
    }
    bool current = false;
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        current = g_stream == s;
        if (current) g_stream.reset();
    }
    if (!current) return;
    s->worker.detach();
    send_event("stream.ended", json::object({{"window_id", win32::handle_id(s->hwnd)}, {"reason", json::str(reason)}}), s->live);
    s->live = false;
}

// False once it is gone.
bool window_seen(HWND hwnd, RECT& bounds, DWORD& pid) {
    if (!IsWindow(hwnd)) return false;
    pid = win32::owner_pid(hwnd);
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof bounds))) return true;
    return GetWindowRect(hwnd, &bounds) != FALSE;
}

// started gets why the capture did not start, empty when it did.
void stream_worker(std::shared_ptr<Stream> s, std::promise<std::string> started) {
    win32::Com com;
    std::shared_ptr<D3DDevice> d3d;
    std::optional<Capture> capture;
    ABI::Windows::Graphics::SizeInt32 size{};
    ComPtr<wgc::IGraphicsCaptureItem> item = capture_item(s->hwnd, size);
    UINT first_width = static_cast<UINT>(size.Width), first_height = static_cast<UINT>(size.Height);
    Scaler scaler{s->max_side, s->video};
    scaler.side(first_width, first_height);
    ComPtr<IWICImagingFactory> factory = wic_factory();
    std::string problem;
    capture::WindowEncoder encoder(s->video_fps);
    if (win32::capture_protected(s->hwnd)) {
        problem = kProtected;
    } else if (!factory) {
        problem = "cannot create a WIC imaging factory";
    } else if (!(d3d = acquire_d3d_device())) {
        problem = "no Direct3D 11 device for Windows.Graphics.Capture";
    } else if (!item) {
        problem = kNoItem;
    } else if (s->video && !encoder.prepare(first_width, first_height, s->quality)) {
        problem = kNoEncoder;
    } else {
        HRESULT hr = S_OK;
        problem = open_capture(*d3d, item.Get(), size, 2, [s] { wake(*s); }, capture.emplace(), hr);
        if (!problem.empty() && drop_if_lost(d3d, hr)) {
            d3d = acquire_d3d_device();
            problem = d3d ? open_capture(*d3d, item.Get(), size, 2, [s] { wake(*s); }, capture.emplace(), hr)
                          : "no Direct3D 11 device for Windows.Graphics.Capture";
            if (d3d && !problem.empty()) drop_if_lost(d3d, hr);
        }
        if (problem.empty() && FAILED(hr = capture->session->StartCapture())) {
            drop_if_lost(d3d, hr);
            problem = "the capture session did not start";
        }
    }
    auto failed = [&](HRESULT hr) {
        drop_if_lost(d3d, hr);
        stream_ended(s, "failed");
    };
    // Whether this window's frames have the size of its bounds, as its picture's size at the start or a frame since shows.
    RECT at_start{};
    DWORD start_pid = 0;
    bool fitted = window_seen(s->hwnd, at_start, start_pid) && at_start.right - at_start.left == size.Width &&
                  at_start.bottom - at_start.top == size.Height;
    started.set_value(problem);
    if (!problem.empty()) return;
    while (!s->stop && !s->live) nap(*s, kStreamLook);
    ComPtr<ID3D11Texture2D> staging;  // the newest frame not yet decided on, while fresh; size is its window's then
    bool fresh = false;
    double captured_at = 0;
    std::chrono::steady_clock::time_point captured{}, due{};
    bool sent_any = false;
    Grid last_grid;
    while (!s->stop) {
        if (!IsWindow(s->hwnd) || win32::owner_pid(s->hwnd) != s->pid) return stream_ended(s, "window_gone");
        ComPtr<wgc::IDirect3D11CaptureFrame> newest;
        for (;;) {
            ComPtr<wgc::IDirect3D11CaptureFrame> next;
            HRESULT hr = capture->pool->TryGetNextFrame(&next);
            if (FAILED(hr)) return IsWindow(s->hwnd) ? failed(hr) : stream_ended(s, "window_gone");
            if (!next) break;
            Closing older{newest};
            newest = next;
        }
        bool grew = false;
        if (newest) {
            Closing frame_closing{newest};
            ABI::Windows::Graphics::SizeInt32 content{};
            HRESULT hr = S_OK;
            if (!stage(*d3d, newest.Get(), staging, content, grew, hr, &scaler).empty() && !grew) return failed(hr);
            fresh = !grew;
            if (!grew) {
                FILETIME now{};
                GetSystemTimePreciseAsFileTime(&now);
                captured_at = win32::unix_seconds(now);
                captured = std::chrono::steady_clock::now();
            }
            size = content;
        }
        // A window that stays still gives no frame after the pool's Recreate; a new capture always starts with one.
        if (grew) {
            HRESULT hr = S_OK;
            if (!open_capture(*d3d, item.Get(), size, 2, [s] { wake(*s); }, capture.emplace(), hr).empty() ||
                FAILED(hr = capture->session->StartCapture())) {
                return IsWindow(s->hwnd) ? failed(hr) : stream_ended(s, "window_gone");
            }
        }
        const auto now = std::chrono::steady_clock::now();
        if (fresh && s->live && (!sent_any || now >= due)) {
            fresh = false;
            due = now + s->interval;
            Pixels sized;
            HRESULT hr = read_back(*d3d, staging.Get(), sized);
            if (FAILED(hr)) return failed(hr);
            const UINT width = sized.width, height = sized.height;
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
                    || bytes.size() > kImageBytes)) return stream_ended(s, "failed");
                RECT bounds{};
                DWORD pid = 0;
                bool there = seen && window_seen(s->hwnd, bounds, pid);
                bool fits = there && bounds.right - bounds.left == size.Width &&
                            bounds.bottom - bounds.top == size.Height;
                fitted = fitted || fits;
                // A frame of the old size or of another owner does not go, and the next one goes whatever its change.
                if (!there || (fitted && !fits) || before_pid != s->pid || pid != s->pid ||
                    bounds.right - bounds.left != before.right - before.left ||
                    bounds.bottom - bounds.top != before.bottom - before.top) {
                    sent_any = false;
                } else if (s->video || stream_jpeg(factory.Get(), sized, s->quality, bytes, encoded_width, encoded_height, downscaled)) {
                    json::Value data = json::object({
                        {"seq", json::integer(++g_stream_seq)},
                        {"window_id", win32::handle_id(s->hwnd)},
                        {"width", json::integer(encoded_width)},
                        {"height", json::integer(encoded_height)},
                        {"bounds", win32::rect(bounds)},
                        {"captured_at", json::number(captured_at)},
                        {"capture_ms", json::number(std::chrono::duration<double, std::milli>(
                                           std::chrono::steady_clock::now() - captured).count())},
                        {"change_ratio", json::number(change)},
                    });
                    data.set(s->video ? "avc" : "jpeg", json::str(base64(bytes)));
                    if (!s->video) data.set("downscaled", json::boolean(downscaled));
                    send_event(s->video ? "stream.video" : "stream.frame", std::move(data), s->live);
                    sent_any = true;
                    last_grid = std::move(grid);
                } else {
                    std::fprintf(stderr, "ac-helper: dropped a stream frame that no JPEG fits a line for\n");
                    std::fflush(stderr);
                }
            }
        }
        nap(*s, fresh ? due - std::chrono::steady_clock::now() : kStreamLook);
    }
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
    const json::Value* max_bytes = params.get("max_bytes");
    if (static_cast<int64_t>(bytes.size()) > (max_bytes ? max_bytes->i : static_cast<int64_t>(kImageBytes))) {
        return failure("too_large", "the encoded image has " + std::to_string(bytes.size()) + " bytes, over " +
                                        (max_bytes ? "max_bytes" : "the default max_bytes"));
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
    s->interval = std::chrono::milliseconds(std::llround(1000 / max_fps));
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
    s->worker = std::thread(stream_worker, s, std::move(started));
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
        return failure(why == kNoEncoder ? "no_encoder" : IsWindow(hwnd) ? "capture_failed" : "window_gone", why);
    }
    Outcome out = success(json::object({
        {"window_id", win32::handle_id(hwnd)},
        {"capturer_pid", json::integer(GetCurrentProcessId())},
        {"replaced", json::boolean(old != nullptr)},
    }));
    // Under the session lock, right after the answer.
    out.answered = [s] {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        if (g_stream == s) {
            s->live = true;
            wake(*s);
        }
    };
    return out;
}

Outcome stream_stop(const json::Value&) {
    std::lock_guard<std::mutex> ops(g_stream_ops);
    std::shared_ptr<Stream> s;
    {
        std::lock_guard<std::mutex> hold(g_stream_lock);
        s = std::move(g_stream);
    }
    if (s) finish(s);
    return success(json::object({{"stopped", json::boolean(s != nullptr)}}));
}
