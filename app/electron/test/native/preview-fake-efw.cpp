// A stand-in efw for preview-addon-win.test.ts, which builds it with MSVC.
//   preview-fake-efw --share: makes a shared BGRA texture of one colour (B 32, G 128, R 224, A 255) on the first hardware adapter,
//     prints `<luid> <handle>` and exits at stdin's end.
//   preview-fake-efw --read <pid> <handle>: duplicates <handle> out of process <pid>, opens it as a texture on that adapter and
//     prints its centre pixel as `<r>,<g>,<b>,<a>`.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <vector>

namespace {

const uint32_t kColor = 0xffe08020;  // A R G B as a little-endian BGRA pixel.

int Fail(const char* what, long code = 0) {
  fprintf(stderr, "preview-fake-efw: %s (0x%08lx)\n", what, static_cast<unsigned long>(code));
  return 1;
}

// The first hardware adapter's device and context; false without one.
bool MakeDevice(ID3D11Device1** device, ID3D11DeviceContext** context, LUID* luid) {
  IDXGIFactory1* factory = nullptr;
  if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory)))) return false;
  IDXGIAdapter1* adapter = nullptr;
  bool ok = false;
  for (UINT i = 0; !ok && factory->EnumAdapters1(i, &adapter) != DXGI_ERROR_NOT_FOUND; i++) {
    DXGI_ADAPTER_DESC1 d{};
    if (SUCCEEDED(adapter->GetDesc1(&d)) && !(d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
      ID3D11Device* base = nullptr;
      const D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
      if (SUCCEEDED(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 2,
                                      D3D11_SDK_VERSION, &base, nullptr, context))) {
        ok = SUCCEEDED(base->QueryInterface(__uuidof(ID3D11Device1), reinterpret_cast<void**>(device)));
        base->Release();
        *luid = d.AdapterLuid;
      }
    }
    adapter->Release();
  }
  factory->Release();
  return ok;
}

int Share() {
  ID3D11Device1* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  LUID luid{};
  if (!MakeDevice(&device, &context, &luid)) return Fail("no hardware D3D11 device");
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = 256;
  desc.Height = 240;
  desc.MipLevels = 1;
  desc.ArraySize = 1;
  desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
  desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
  // Fill an ordinary texture and GPU-copy it to the shared one, as efw does.
  const std::vector<uint32_t> pixels(size_t(desc.Width) * desc.Height, kColor);
  const D3D11_SUBRESOURCE_DATA data{pixels.data(), desc.Width * 4, 0};
  ID3D11Texture2D *upload = nullptr, *shared = nullptr;
  if (FAILED(device->CreateTexture2D(&desc, &data, &upload))) return Fail("upload");
  desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
  IDXGIResource1* resource = nullptr;
  HANDLE handle = nullptr;
  if (FAILED(device->CreateTexture2D(&desc, nullptr, &shared)) || FAILED(shared->QueryInterface(__uuidof(IDXGIResource1), reinterpret_cast<void**>(&resource))) ||
      FAILED(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, &handle))) return Fail("shared");
  context->CopyResource(shared, upload);
  D3D11_QUERY_DESC q{D3D11_QUERY_EVENT, 0};
  ID3D11Query* query = nullptr;
  if (FAILED(device->CreateQuery(&q, &query))) return Fail("query");
  context->End(query);
  while (context->GetData(query, nullptr, 0, 0) == S_FALSE) Sleep(1);
  printf("%08lx:%08lx %llu\n", static_cast<unsigned long>(static_cast<uint32_t>(luid.HighPart)), static_cast<unsigned long>(luid.LowPart),
         static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(handle)));
  fflush(stdout);
  getchar();
  return 0;
}

int Read(DWORD pid, HANDLE source) {
  ID3D11Device1* device = nullptr;
  ID3D11DeviceContext* context = nullptr;
  LUID luid{};
  if (!MakeDevice(&device, &context, &luid)) return Fail("no hardware D3D11 device");
  HANDLE process = OpenProcess(PROCESS_DUP_HANDLE, FALSE, pid);
  HANDLE handle = nullptr;
  if (!process || !DuplicateHandle(process, source, GetCurrentProcess(), &handle, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
    return Fail("duplicate", long(GetLastError()));
  }
  ID3D11Texture2D* texture = nullptr;
  HRESULT hr = device->OpenSharedResource1(handle, __uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&texture));
  if (FAILED(hr)) return Fail("open shared resource", hr);
  D3D11_TEXTURE2D_DESC desc{};
  texture->GetDesc(&desc);
  desc.Usage = D3D11_USAGE_STAGING;
  desc.BindFlags = 0;
  desc.MiscFlags = 0;
  desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  ID3D11Texture2D* staging = nullptr;
  if (FAILED(hr = device->CreateTexture2D(&desc, nullptr, &staging))) return Fail("staging", hr);
  context->CopyResource(staging, texture);
  D3D11_MAPPED_SUBRESOURCE map{};
  if (FAILED(hr = context->Map(staging, 0, D3D11_MAP_READ, 0, &map))) return Fail("map", hr);
  const uint8_t* p = static_cast<const uint8_t*>(map.pData) + size_t(desc.Height / 2) * map.RowPitch + size_t(desc.Width / 2) * 4;
  printf("%u,%u,%u,%u\n", p[2], p[1], p[0], p[3]);
  context->Unmap(staging, 0);
  return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && wcscmp(argv[1], L"--share") == 0) return Share();
  if (argc == 4 && wcscmp(argv[1], L"--read") == 0) {
    return Read(DWORD(wcstoul(argv[2], nullptr, 10)), reinterpret_cast<HANDLE>(static_cast<uintptr_t>(_wcstoui64(argv[3], nullptr, 10))));
  }
  return Fail("usage: --share | --read <pid> <handle>");
}
