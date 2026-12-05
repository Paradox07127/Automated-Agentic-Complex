// The capture op. capture.window takes one frame of the window through Windows.Graphics.Capture; WIC scales and
// encodes; no pixel leaves the process except in the answer.
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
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
#include <cmath>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"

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
        VARIANT quality{};
        quality.vt = VT_R4;
        quality.fltVal = 0.8f;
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

// One frame of item (size big) without the cursor, premultiplied BGRA; empty on success, else why not.
std::string grab_item(wgc::IGraphicsCaptureItem* item, ABI::Windows::Graphics::SizeInt32 size, Pixels& out) {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IInspectable> inspectable;
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice> direct3d;
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr,
                                 0, D3D11_SDK_VERSION, &device, nullptr, &context)) ||
        FAILED(device.As(&dxgi)) || FAILED(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &inspectable)) ||
        FAILED(inspectable.As(&direct3d))) {
        return "no Direct3D 11 device for Windows.Graphics.Capture";
    }
    ComPtr<wgc::IDirect3D11CaptureFramePoolStatics2> pools;
    ComPtr<wgc::IDirect3D11CaptureFramePool> pool;
    ComPtr<wgc::IGraphicsCaptureSession> session;
    Closing pool_closing, session_closing;
    if (FAILED(RoGetActivationFactory(
            HStringReference(RuntimeClass_Windows_Graphics_Capture_Direct3D11CaptureFramePool).Get(),
            IID_PPV_ARGS(&pools))) ||
        FAILED(pools->CreateFreeThreaded(
            direct3d.Get(),
            ABI::Windows::Graphics::DirectX::DirectXPixelFormat::DirectXPixelFormat_B8G8R8A8UIntNormalized, 1, size,
            &pool))) {
        return "cannot create a capture frame pool";
    }
    pool_closing.object = pool;
    if (FAILED(pool->CreateCaptureSession(item, &session))) return "cannot create a capture session";
    session_closing.object = session;
    ComPtr<wgc::IGraphicsCaptureSession2> cursor;
    if (SUCCEEDED(session.As(&cursor))) cursor->put_IsCursorCaptureEnabled(false);
    // Where the OS lacks IsBorderRequired or refuses it, the yellow border stays.
    ComPtr<wgc::IGraphicsCaptureSession3> border;
    if (SUCCEEDED(session.As(&border))) border->put_IsBorderRequired(false);
    if (FAILED(session->StartCapture())) return "the capture session did not start";
    ComPtr<wgc::IDirect3D11CaptureFrame> frame;
    ULONGLONG until = GetTickCount64() + kFrameWaitMs;
    while (SUCCEEDED(pool->TryGetNextFrame(&frame)) && !frame && GetTickCount64() < until) Sleep(10);
    if (!frame) return "no frame came within the wait";
    Closing frame_closing{frame};
    ABI::Windows::Graphics::SizeInt32 content{};
    ComPtr<ABI::Windows::Graphics::DirectX::Direct3D11::IDirect3DSurface> surface;
    ComPtr<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess> access;
    ComPtr<ID3D11Texture2D> texture;
    if (FAILED(frame->get_ContentSize(&content)) || FAILED(frame->get_Surface(&surface)) ||
        FAILED(surface.As(&access)) || FAILED(access->GetInterface(IID_PPV_ARGS(&texture)))) {
        return "cannot read the frame's surface";
    }
    D3D11_TEXTURE2D_DESC desc{};
    texture->GetDesc(&desc);
    // The pool's buffer keeps the size at the start; a window that has shrunk since fills only part of it.
    RECT cut{0, 0, static_cast<LONG>(std::min(desc.Width, static_cast<UINT>(std::max(content.Width, 1)))),
             static_cast<LONG>(std::min(desc.Height, static_cast<UINT>(std::max(content.Height, 1))))};
    UINT width = cut.right - cut.left, height = cut.bottom - cut.top;
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.MiscFlags = 0;
    ComPtr<ID3D11Texture2D> staging;
    if (FAILED(device->CreateTexture2D(&desc, nullptr, &staging))) return "cannot create a staging texture";
    D3D11_BOX box{static_cast<UINT>(cut.left), static_cast<UINT>(cut.top), 0, static_cast<UINT>(cut.right),
                  static_cast<UINT>(cut.bottom), 1};
    context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return "cannot map the staging texture";
    out.width = width;
    out.height = height;
    out.data.resize(static_cast<size_t>(width) * height * 4);
    for (UINT y = 0; y < height; ++y) {
        const BYTE* row = static_cast<const BYTE*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
        std::copy(row, row + width * 4, out.data.begin() + static_cast<ptrdiff_t>(y) * width * 4);
    }
    context->Unmap(staging.Get(), 0);
    return {};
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

std::string grab_window_frame(void* hwnd, unsigned& width, unsigned& height, std::vector<unsigned char>& bgra) {
    Pixels frame;
    std::string problem = grab_window(static_cast<HWND>(hwnd), frame);
    width = frame.width;
    height = frame.height;
    bgra = std::move(frame.data);
    return problem;
}
