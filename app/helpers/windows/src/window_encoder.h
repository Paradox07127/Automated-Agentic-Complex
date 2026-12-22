// The WGC worker feeds its scaled BGRA crop to a hardware-only asynchronous Media Foundation
// transform. Input/output are independent key pictures, so a slow reader never needs a dropped frame.
#pragma once
#include <windows.h>
#include <strmif.h>
#include <codecapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>
#include <algorithm>
#include <atomic>
#include <memory>
#include <vector>

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "wmcodecdspuuid.lib")
#pragma comment(lib, "strmiids.lib")

namespace capture {
using Microsoft::WRL::ComPtr;

class WindowEncoder {
    bool started_ = false;
    UINT width_ = 0, height_ = 0;
    const UINT fps_;
    ULONGLONG start_ms_ = 0;
    unsigned needed_ = 0;
    ComPtr<IMFActivate> activation_;
    ComPtr<IMFTransform> encoder_;
    ComPtr<IMFMediaEventGenerator> events_;
    ComPtr<ICodecAPI> codec_;
    std::vector<BYTE> prefix_;

    void close() {
        if (encoder_) {
            encoder_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            encoder_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        }
        codec_.Reset();
        events_.Reset();
        encoder_.Reset();
        if (activation_) activation_->ShutdownObject();
        activation_.Reset();
        needed_ = 0;
        prefix_.clear();
    }

    bool type(IMFMediaType* t, GUID subtype) const {
        return SUCCEEDED(t->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video))
            && SUCCEEDED(t->SetGUID(MF_MT_SUBTYPE, subtype))
            && SUCCEEDED(MFSetAttributeSize(t, MF_MT_FRAME_SIZE, width_, height_))
            && SUCCEEDED(MFSetAttributeRatio(t, MF_MT_FRAME_RATE, fps_, 1))
            && SUCCEEDED(MFSetAttributeRatio(t, MF_MT_PIXEL_ASPECT_RATIO, 1, 1))
            && SUCCEEDED(t->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
    }

    void property(const GUID& key, VARTYPE type) {
        VARIANT value{};
        value.vt = type;
        if (type == VT_BOOL) value.boolVal = VARIANT_TRUE;
        else value.ulVal = 1;
        codec_->SetValue(&key, &value);
    }

    bool activate(IMFActivate* factory, float quality) {
        if (FAILED(factory->ActivateObject(IID_PPV_ARGS(&encoder_)))) return false;
        activation_ = factory;
        ComPtr<IMFAttributes> attributes;
        ComPtr<IMFMediaType> input, output;
        if (FAILED(encoder_->GetAttributes(&attributes)) || FAILED(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))
            || FAILED(encoder_.As(&events_)) || FAILED(encoder_.As(&codec_))) return false;
        attributes->SetUINT32(MF_LOW_LATENCY, TRUE);
        property(CODECAPI_AVLowLatencyMode, VT_BOOL);
        property(CODECAPI_AVEncMPVGOPSize, VT_UI4);
        const UINT rate = std::max(1000000u, static_cast<UINT>(width_ * height_ * (14.0 + quality * 30.0)));
        if (FAILED(MFCreateMediaType(&output)) || !type(output.Get(), MFVideoFormat_H264)
            || FAILED(output->SetUINT32(MF_MT_AVG_BITRATE, rate))
            || FAILED(output->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base))
            || FAILED(encoder_->SetOutputType(0, output.Get(), 0))
            || FAILED(MFCreateMediaType(&input)) || !type(input.Get(), MFVideoFormat_NV12)
            || FAILED(encoder_->SetInputType(0, input.Get(), 0))) return false;
        return SUCCEEDED(encoder_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0))
            && SUCCEEDED(encoder_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
    }

public:
    // An encoder for pictures of w by h; false when none is there, as under AC_HELPER_NO_ENCODER, the replay's switch.
    bool prepare(UINT w, UINT h, float quality) {
        if (encoder_ && w == width_ && h == height_) return true;
        close();
        if (GetEnvironmentVariableW(L"AC_HELPER_NO_ENCODER", nullptr, 0)) return false;
        // mfplat.dll is delay-loaded: Windows N editions without the Media Feature Pack have none.
        if (!started_) started_ = LoadLibraryW(L"mfplat.dll") && SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_LITE));
        if (!started_) return false;
        width_ = w;
        height_ = h;
        MFT_REGISTER_TYPE_INFO in = {MFMediaType_Video, MFVideoFormat_NV12};
        MFT_REGISTER_TYPE_INFO out = {MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** found = nullptr;
        UINT32 count = 0;
        if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                             &in, &out, &found, &count))) return false;
        for (UINT32 i = 0; i < count; ++i) {
            if (!encoder_ && !activate(found[i], quality)) close();
            found[i]->Release();
        }
        CoTaskMemFree(found);
        return encoder_ != nullptr;
    }

private:
    // Studio range BT.601, with one interleaved chroma pair per 2x2 cell.
    void convert(const BYTE* bgra, BYTE* nv) const {
        BYTE* uv = nv + width_ * height_;
        for (unsigned y = 0; y < height_; y += 2) {
            for (unsigned x = 0; x < width_; x += 2) {
                int red = 0, green = 0, blue = 0;
                for (unsigned k = 0; k < 4; ++k) {
                    const unsigned at = (y + k / 2) * width_ + x + k % 2;
                    const auto* p = bgra + at * 4;
                    red += p[2]; green += p[1]; blue += p[0];
                    nv[at] = static_cast<BYTE>(16 + ((66 * p[2] + 129 * p[1] + 25 * p[0] + 128) >> 8));
                }
                *uv++ = static_cast<BYTE>(128 + ((-38 * red - 74 * green + 112 * blue + 512) >> 10));
                *uv++ = static_cast<BYTE>(128 + ((112 * red - 94 * green - 18 * blue + 512) >> 10));
            }
        }
    }

    bool input(const BYTE* bgra) {
        ComPtr<IMFSample> sample;
        ComPtr<IMFMediaBuffer> memory;
        const DWORD bytes = width_ * height_ * 3 / 2;
        BYTE* data = nullptr;
        if (FAILED(MFCreateSample(&sample)) || FAILED(MFCreateMemoryBuffer(bytes, &memory))
            || FAILED(memory->Lock(&data, nullptr, nullptr))) return false;
        convert(bgra, data);
        memory->Unlock();
        property(CODECAPI_AVEncVideoForceKeyFrame, VT_UI4);
        const ULONGLONG now = GetTickCount64();
        if (!start_ms_) start_ms_ = now;
        return SUCCEEDED(memory->SetCurrentLength(bytes)) && SUCCEEDED(sample->AddBuffer(memory.Get()))
            && SUCCEEDED(sample->SetSampleTime(static_cast<LONGLONG>(now - start_ms_) * 10000))
            && SUCCEEDED(sample->SetSampleDuration(10000000 / fps_)) && SUCCEEDED(encoder_->ProcessInput(0, sample.Get(), 0));
    }

    // Some devices send parameter sets only on their first sample or as the negotiated sequence header.
    static unsigned nalUnits(const std::vector<BYTE>& data) {
        unsigned units = 0;
        for (size_t i = 0; i + 3 < data.size(); ++i) {
            if (data[i] == 0 && data[i+1] == 0 && data[i+2] == 1) units |= 1u << (data[i+3] & 31);
        }
        return units;
    }

    // The sequence and picture parameter set units of an Annex B stream, each behind a 4-byte start code.
    static std::vector<BYTE> parameterSets(const std::vector<BYTE>& data) {
        std::vector<size_t> starts;
        for (size_t i = 0; i + 3 < data.size(); ++i) {
            if (data[i] == 0 && data[i+1] == 0 && data[i+2] == 1) starts.push_back(i + 3);
        }
        std::vector<BYTE> sets;
        for (size_t k = 0; k < starts.size(); ++k) {
            const unsigned type = data[starts[k]] & 31;
            if (type != 7 && type != 8) continue;
            size_t end = k + 1 < starts.size() ? starts[k + 1] - 3 : data.size();
            while (end > starts[k] && data[end - 1] == 0) --end;
            const BYTE code[] = {0, 0, 0, 1};
            sets.insert(sets.end(), code, code + 4);
            sets.insert(sets.end(), data.begin() + starts[k], data.begin() + end);
        }
        return sets;
    }

    bool output(std::vector<BYTE>& data) {
        MFT_OUTPUT_STREAM_INFO info{};
        if (FAILED(encoder_->GetOutputStreamInfo(0, &info))) return false;
        MFT_OUTPUT_DATA_BUFFER buffer{};
        ComPtr<IMFSample> sample;
        if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
            ComPtr<IMFMediaBuffer> storage;
            if (!info.cbSize || FAILED(MFCreateSample(&sample)) || FAILED(MFCreateMemoryBuffer(info.cbSize, &storage))
                || FAILED(sample->AddBuffer(storage.Get()))) return false;
            buffer.pSample = sample.Get();
        }
        DWORD status = 0;
        const auto result = encoder_->ProcessOutput(0, 1, &buffer, &status);
        if (buffer.pEvents) buffer.pEvents->Release();
        if (!sample) sample.Attach(buffer.pSample);
        if (FAILED(result) || !sample) return false;
        ComPtr<IMFMediaBuffer> memory;
        BYTE* source = nullptr;
        DWORD size = 0;
        if (FAILED(sample->ConvertToContiguousBuffer(&memory)) || FAILED(memory->Lock(&source, nullptr, &size))) return false;
        data.assign(source, source + size);
        memory->Unlock();
        constexpr unsigned sets = (1u << 7) | (1u << 8);
        const unsigned types = nalUnits(data);
        if (!(types & (1u << 5))) return false;
        if ((types & sets) == sets) {
            prefix_ = parameterSets(data);
            return true;
        }
        if (prefix_.empty()) {
            ComPtr<IMFMediaType> config;
            UINT32 length = 0;
            if (FAILED(encoder_->GetOutputCurrentType(0, &config))
                || FAILED(config->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &length)) || !length || length > 65536) return false;
            prefix_.resize(length);
            if (FAILED(config->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, prefix_.data(), length, nullptr))
                || (nalUnits(prefix_) & sets) != sets) return false;
        }
        data.insert(data.begin(), prefix_.begin(), prefix_.end());
        return true;
    }

public:
    explicit WindowEncoder(UINT fps) : fps_(fps) {}
    WindowEncoder(const WindowEncoder&) = delete;
    WindowEncoder& operator=(const WindowEncoder&) = delete;
    ~WindowEncoder() {
        close();
        if (started_) MFShutdown();
    }

    bool encode(const BYTE* bgra, UINT width, UINT height, float quality, const std::atomic<bool>& stop,
                std::vector<BYTE>& bytes) {
        if (!prepare(width, height, quality)) return false;
        bool sent = false;
        const ULONGLONG deadline = GetTickCount64() + 2000;
        while (!stop && GetTickCount64() < deadline) {
            if (!sent && needed_) {
                if (!input(bgra)) return false;
                --needed_;
                sent = true;
            }
            ComPtr<IMFMediaEvent> event;
            const HRESULT hr = events_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &event);
            if (hr == MF_E_NO_EVENTS_AVAILABLE) {
                Sleep(1);
                continue;
            }
            MediaEventType kind;
            HRESULT state = S_OK;
            if (FAILED(hr) || FAILED(event->GetType(&kind)) || FAILED(event->GetStatus(&state)) || FAILED(state)) return false;
            if (kind == METransformNeedInput) ++needed_;
            else if (kind == METransformHaveOutput) return sent && output(bytes);
            else if (kind == MEError) return false;
        }
        return false;
    }
};
} // namespace capture
