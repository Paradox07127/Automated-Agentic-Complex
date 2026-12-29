// The voice ops. agentd downloads the recognition model (its voice/recognizer_manifest.json).
#define NOMINMAX
#include <windows.h>
#include <mmreg.h>
#include <audioclient.h>
#include <bcrypt.h>
#include <knownfolders.h>
#include <ks.h>
#include <ksmedia.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <shlobj.h>
#include <wrl/client.h>
#include <wrl/implements.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "sherpa-onnx/c-api/c-api.h"
#include "win32.h"

namespace {

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::FileHandle;
using namespace win32;

constexpr int kSampleRate = 16000;
constexpr DWORD kLevelMs = 50;  // at most 20 mic.level a second
constexpr DWORD kVadMs = 200;   // the VAD gets the new audio this often
constexpr DWORD kPartialMs = 600;
constexpr DWORD kRecognizerIdleMs = 10 * 60 * 1000;
constexpr DWORD kStallMs = 1500;  // without samples this long the microphone counts as silent, as on macOS

// SenseVoice-Small int8 (FunASR's model licence, see NOTICE); recognizer_manifest.json holds the same sizes and sha256.
struct ModelFile {
    const wchar_t* name;
    uint64_t size;
    const char* sha256;
};
const ModelFile kModel[] = {
    {L"model.int8.onnx", 239233841, "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"},
    {L"tokens.txt", 315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"},
};

const std::pair<const char*, const char*> kLocales[] = {
    {"zh", "zh-CN"}, {"en", "en-US"}, {"ja", "ja-JP"}, {"ko", "ko-KR"}, {"yue", "yue-HK"}};

std::string ascii_lower(std::string text) {
    for (char& c : text) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return text;
}

std::string hresult_text(HRESULT hr) {
    char text[16];
    std::snprintf(text, sizeof text, "0x%08lX", static_cast<unsigned long>(hr));
    return text;
}

// MARK: sherpa-onnx

// Where build.bat puts the DLLs and the VAD model.
std::wstring helper_dir() {
    std::wstring dir = exe_path();
    dir.resize(dir.find_last_of(L'\\') + 1);
    return dir;
}

// The functions of the DLLs beside ac-helper.exe.
struct Sherpa {
    HMODULE module;
    bool whole = true;  // each function is there

    template <typename Function>
    Function find(const char* name) {
        auto function = reinterpret_cast<Function>(GetProcAddress(module, name));
        whole = whole && function;
        return function;
    }
#define SHERPA(member, function) decltype(&function) member = find<decltype(&function)>(#function);
    SHERPA(create_recognizer, SherpaOnnxCreateOfflineRecognizer)
    SHERPA(destroy_recognizer, SherpaOnnxDestroyOfflineRecognizer)
    SHERPA(create_stream, SherpaOnnxCreateOfflineStream)
    SHERPA(destroy_stream, SherpaOnnxDestroyOfflineStream)
    SHERPA(accept, SherpaOnnxAcceptWaveformOffline)
    SHERPA(decode, SherpaOnnxDecodeOfflineStream)
    SHERPA(result, SherpaOnnxGetOfflineStreamResult)
    SHERPA(destroy_result, SherpaOnnxDestroyOfflineRecognizerResult)
    SHERPA(read_wave, SherpaOnnxReadWave)
    SHERPA(free_wave, SherpaOnnxFreeWave)
    SHERPA(create_vad, SherpaOnnxCreateVoiceActivityDetector)
    SHERPA(destroy_vad, SherpaOnnxDestroyVoiceActivityDetector)
    SHERPA(vad_accept, SherpaOnnxVoiceActivityDetectorAcceptWaveform)
    SHERPA(vad_empty, SherpaOnnxVoiceActivityDetectorEmpty)
    SHERPA(vad_detected, SherpaOnnxVoiceActivityDetectorDetected)
    SHERPA(vad_front, SherpaOnnxVoiceActivityDetectorFront)
    SHERPA(vad_pop, SherpaOnnxVoiceActivityDetectorPop)
    SHERPA(destroy_segment, SherpaOnnxDestroySpeechSegment)
#undef SHERPA
};

// Null when the DLLs are missing or do not load.
const Sherpa* sherpa() {
    static const Sherpa api = [] {
        std::wstring dir = helper_dir();
        DWORD search = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS;
        // Ours first, by its path: sherpa-onnx imports onnxruntime.dll by name, and System32 may hold an older one.
        HMODULE runtime = LoadLibraryExW((dir + L"onnxruntime.dll").c_str(), nullptr, search);
        return Sherpa{runtime ? LoadLibraryExW((dir + L"sherpa-onnx-c-api.dll").c_str(), nullptr, search) : nullptr};
    }();
    return api.module && api.whole ? &api : nullptr;
}

// MARK: the model

// Where agentd downloads it. The shell and the replay name it in AC_HELPER_MODELS_DIR; without that, the installed app's.
std::wstring model_dir() {
    std::wstring base(32768, L'\0');
    DWORD length = GetEnvironmentVariableW(L"AC_HELPER_MODELS_DIR", base.data(), static_cast<DWORD>(base.size()));
    if (length > 0 && length < base.size()) {
        base.resize(length);
    } else {
        PWSTR local = nullptr;
        base = SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local)) ? local : L"";
        CoTaskMemFree(local);
        if (base.empty()) return {};
        base += L"\\Agentic Complex\\voice-models";
    }
    return base + L"\\sensevoice-" + wide(std::string(kModel[0].sha256, 8));
}

// agentd checks size and sha256 before a file gets its name.
bool file_exists(const std::wstring& path) { return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES; }

bool model_present(const std::wstring& dir) {
    for (const ModelFile& file : kModel) {
        if (!file_exists(dir + L"\\" + file.name)) return false;
    }
    return true;
}

class Sha256 {
public:
    Sha256() { BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &hash_, nullptr, 0, nullptr, 0, 0); }
    ~Sha256() { BCryptDestroyHash(hash_); }
    Sha256(const Sha256&) = delete;
    Sha256& operator=(const Sha256&) = delete;
    void add(char* data, DWORD size) { BCryptHashData(hash_, reinterpret_cast<PUCHAR>(data), size, 0); }
    // Lower-case hex, or empty when hashing failed.
    std::string hex() {
        UCHAR digest[32];
        if (!BCRYPT_SUCCESS(BCryptFinishHash(hash_, digest, sizeof digest, 0))) return {};
        std::string out;
        for (UCHAR byte : digest) {
            out += "0123456789abcdef"[byte >> 4];
            out += "0123456789abcdef"[byte & 15];
        }
        return out;
    }

private:
    BCRYPT_HASH_HANDLE hash_ = nullptr;
};

bool damaged(const std::wstring& dir, const ModelFile& file) {
    FileHandle in(CreateFileW((dir + L"\\" + file.name).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
                             OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
    if (!in.IsValid()) return false;
    LARGE_INTEGER size{};
    bool whole = GetFileSizeEx(in.Get(), &size) && static_cast<uint64_t>(size.QuadPart) == file.size;
    Sha256 hash;
    std::vector<char> buffer(1 << 20);
    for (DWORD got = 1; whole && got > 0;) {
        whole = ReadFile(in.Get(), buffer.data(), static_cast<DWORD>(buffer.size()), &got, nullptr) != FALSE;
        hash.add(buffer.data(), got);
    }
    return !whole || hash.hex() != file.sha256;
}

// So that agentd gets them again.
bool drop_damaged(const std::wstring& dir) {
    bool dropped = false;
    for (const ModelFile& file : kModel) {
        if (damaged(dir, file) && DeleteFileW((dir + L"\\" + file.name).c_str())) dropped = true;
    }
    return dropped;
}

using Recognizer = std::shared_ptr<const SherpaOnnxOfflineRecognizer>;

// Held while the recognizer loads, decodes and goes.
std::mutex g_recognizer_lock;
Recognizer g_recognizer;           // each recording's Segments holds it too
ULONGLONG g_recognizer_used = 0;  // the tick it was last asked for or seen in use

void release_idle_recognizer() {
    for (;;) {
        Sleep(kRecognizerIdleMs / 10);
        std::lock_guard<std::mutex> hold(g_recognizer_lock);
        if (g_recognizer.use_count() > 1) g_recognizer_used = GetTickCount64();
        if (GetTickCount64() - g_recognizer_used < kRecognizerIdleMs) continue;
        g_recognizer.reset();
        return;
    }
}

Recognizer load_recognizer(const Sherpa& api, const std::wstring& dir) {
    std::lock_guard<std::mutex> hold(g_recognizer_lock);
    g_recognizer_used = GetTickCount64();
    if (g_recognizer) return g_recognizer;
    std::string model = utf8(dir + L"\\model.int8.onnx"), tokens = utf8(dir + L"\\tokens.txt");
    SherpaOnnxOfflineRecognizerConfig config{};
    config.feat_config.sample_rate = kSampleRate;
    config.feat_config.feature_dim = 80;
    config.model_config.sense_voice.model = model.c_str();
    config.model_config.sense_voice.language = "auto";
    config.model_config.sense_voice.use_itn = 1;
    config.model_config.tokens = tokens.c_str();
    config.model_config.num_threads = static_cast<int32_t>(std::clamp(std::thread::hardware_concurrency() / 2, 1u, 4u));
    config.model_config.provider = "cpu";
    config.decoding_method = "greedy_search";
    const SherpaOnnxOfflineRecognizer* made = api.create_recognizer(&config);
    if (!made) return nullptr;
    g_recognizer = Recognizer(made, api.destroy_recognizer);
    std::thread(release_idle_recognizer).detach();
    return g_recognizer;
}

std::string transcribe(const Sherpa& api, const Recognizer& recognizer, const float* samples, size_t count) {
    std::lock_guard<std::mutex> hold(g_recognizer_lock);
    if (count == 0) return {};
    const SherpaOnnxOfflineStream* stream = api.create_stream(recognizer.get());
    if (!stream) return {};
    api.accept(stream, kSampleRate, samples, static_cast<int32_t>(count));
    api.decode(recognizer.get(), stream);
    const SherpaOnnxOfflineRecognizerResult* result = api.result(stream);
    std::string text = result && result->text ? result->text : "";
    if (result) api.destroy_result(result);
    api.destroy_stream(stream);
    return text;
}

// sherpa-onnx's settings for SenseVoice (vad-sense-voice-c-api.c), but a shorter speech, for one-word commands.
constexpr int32_t kVadWindow = 512;
constexpr float kMinSpeechSeconds = 0.25f;
constexpr float kMinSilenceSeconds = 0.5f;
// Past this the VAD ends a segment at a shorter, quieter pause; it does not cut one there.
constexpr float kMaxSpeechSeconds = 10.0f;
// Seconds. The buffer doubles, with nothing lost, when a segment outgrows it (circular-buffer.cc).
constexpr float kVadBufferSeconds = 2 * kMaxSpeechSeconds;
// Where a segment starts before the VAD reports speech: sherpa-onnx's start, two windows and the shortest speech back.
constexpr size_t kSpeechLead = 2 * kVadWindow + static_cast<size_t>(kMinSpeechSeconds * kSampleRate);
// A part reaches this far into the silence around its speech: the VAD takes softly spoken words for silence.
constexpr size_t kMargin = 2 * kSampleRate;

const SherpaOnnxVoiceActivityDetector* create_vad(const Sherpa& api) {
    std::string model = utf8(helper_dir() + L"silero_vad.onnx");
    SherpaOnnxVadModelConfig config{};
    config.silero_vad.model = model.c_str();
    config.silero_vad.threshold = 0.25f;
    config.silero_vad.min_silence_duration = kMinSilenceSeconds;
    config.silero_vad.min_speech_duration = kMinSpeechSeconds;
    config.silero_vad.max_speech_duration = kMaxSpeechSeconds;
    config.silero_vad.window_size = kVadWindow;
    config.sample_rate = kSampleRate;
    config.num_threads = 1;
    config.provider = "cpu";
    return api.create_vad(&config, kVadBufferSeconds);
}

// The recording in parts, cut in the pauses the VAD finds. Each part is decoded once; the last one again for a partial.
class Segments {
public:
    Segments(const Sherpa& api, Recognizer recognizer, const SherpaOnnxVoiceActivityDetector* vad)
        : api_(api), recognizer_(std::move(recognizer)), vad_(vad) {}
    ~Segments() { api_.destroy_vad(vad_); }
    Segments(const Segments&) = delete;
    Segments& operator=(const Segments&) = delete;

    size_t fed() const { return fed_; }
    bool heard() const { return heard_; }
    // The sample at which the speech heard first starts.
    size_t began() const { return began_; }
    // The samples of silence since the speech heard last; 0 while speech goes on.
    size_t quiet() const { return quiet_; }

    // One window at a time: the VAD takes a whole chunk as speech when any window of it is.
    void feed(const float* samples, size_t count) {
        for (size_t at = 0; at < count; at += kVadWindow) {
            size_t n = std::min<size_t>(kVadWindow, count - at);
            api_.vad_accept(vad_, samples + at, static_cast<int32_t>(n));
            fed_ += n;
            audio_.insert(audio_.end(), samples + at, samples + at + n);
            bool was = speaking_;
            speaking_ = api_.vad_detected(vad_) != 0;
            // The VAD ends speech kMinSilenceSeconds into the silence after it.
            if (speaking_) quiet_ = 0;
            else if (was) quiet_ = static_cast<size_t>(kMinSilenceSeconds * kSampleRate);
            else if (heard_) quiet_ += n;
            read_end();
            if (speaking_ && !was) cut(std::max(before(fed_, kSpeechLead), ended_));
            if (!heard_) drop(before(fed_, kSpeechLead + kMargin));
        }
    }

    std::string partial() {
        if (speaking_ || !settled_) {
            settled_ = !speaking_;
            last_ = decode(fed_);
        }
        std::string text = kept_;
        append(text, last_);
        return text;
    }

    std::string close() {
        if (heard_) append(kept_, decode(speaking_ ? fed_ : std::min(fed_, ended_ + kMargin)));
        return kept_;
    }

private:
    static size_t before(size_t at, size_t samples) { return at - std::min(at, samples); }

    // Speech starts at `start`: the part before it is cut off halfway through the pause.
    void cut(size_t start) {
        size_t from = before(start, kMargin);
        if (heard_) {
            size_t middle = (ended_ + start) / 2;
            append(kept_, decode(std::min(middle, ended_ + kMargin)));
            from = std::max(middle, from);
        } else {
            heard_ = true;
            began_ = start;
        }
        drop(from);
        settled_ = false;
    }

    void drop(size_t sample) {
        size_t first = fed_ - audio_.size();
        if (sample > first) audio_.erase(audio_.begin(), audio_.begin() + static_cast<ptrdiff_t>(sample - first));
    }

    std::string decode(size_t until) {
        return transcribe(api_, recognizer_, audio_.data(), until - (fed_ - audio_.size()));
    }

    void read_end() {
        while (!api_.vad_empty(vad_)) {
            const SherpaOnnxSpeechSegment* segment = api_.vad_front(vad_);
            if (segment) {
                ended_ = static_cast<size_t>(segment->start) + static_cast<size_t>(segment->n);
                api_.destroy_segment(segment);
            }
            api_.vad_pop(vad_);
        }
    }

    // The parts' texts follow each other as SenseVoice writes them, with a space only where Latin text meets Latin.
    static void append(std::string& text, const std::string& more) {
        if (more.empty()) return;
        unsigned char last = text.empty() ? 0 : static_cast<unsigned char>(text.back());
        unsigned char first = static_cast<unsigned char>(more.front());
        if (last && last < 0x80 && last != ' ' && first < 0x80 && std::isalnum(first)) text += ' ';
        text += more;
    }

    const Sherpa& api_;
    const Recognizer recognizer_;
    const SherpaOnnxVoiceActivityDetector* vad_;
    size_t fed_ = 0;
    size_t quiet_ = 0;
    size_t began_ = 0;
    size_t ended_ = 0;          // where the speech heard last ended
    bool heard_ = false;        // the VAD has found speech
    bool speaking_ = false;     // the VAD is inside speech
    bool settled_ = true;       // the last part's speech has ended and last_ holds it
    std::vector<float> audio_;  // from the last part's start on
    std::string kept_;          // the texts of the parts before it
    std::string last_;          // its own, as decoded last
};

// MARK: the microphone

struct Opened {
    std::string code, message;  // empty code: the capture is initialized
    std::string device;         // the endpoint id recording; empty for the WAV
};

// PKEY_Device_FriendlyName; functiondiscoverykeys_devpkey.h defines it only after initguid.h.
const PROPERTYKEY kFriendlyName = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};

std::wstring endpoint_id(IMMDevice* device) {
    LPWSTR raw = nullptr;
    if (FAILED(device->GetId(&raw)) || !raw) return {};
    std::wstring id(raw);
    CoTaskMemFree(raw);
    return id;
}

std::wstring friendly_name(IMMDevice* device) {
    ComPtr<IPropertyStore> store;
    if (FAILED(device->OpenPropertyStore(STGM_READ, &store))) return {};
    PROPVARIANT value;
    PropVariantInit(&value);
    std::wstring name;
    if (SUCCEEDED(store->GetValue(kFriendlyName, &value)) && value.vt == VT_LPWSTR && value.pwszVal) name = value.pwszVal;
    PropVariantClear(&value);
    return name;
}

// asked empty: the default console one. ERROR_NOT_FOUND unless it is active.
HRESULT open_endpoint(IMMDeviceEnumerator* devices, const std::string& asked, IMMDevice** device) {
    if (asked.empty()) return devices->GetDefaultAudioEndpoint(eCapture, eConsole, device);
    ComPtr<IMMDevice> found;
    ComPtr<IMMEndpoint> endpoint;
    EDataFlow flow = eRender;
    DWORD state = 0;
    if (SUCCEEDED(devices->GetDevice(wide(asked).c_str(), &found)) && SUCCEEDED(found.As(&endpoint)) &&
        SUCCEEDED(endpoint->GetDataFlow(&flow)) && flow == eCapture && SUCCEEDED(found->GetState(&state)) &&
        state == DEVICE_STATE_ACTIVE) {
        *device = found.Detach();
        return S_OK;
    }
    return HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
}

struct Session {
    std::string id;
    std::string device;  // mic.start's device param; empty while it follows the default input
    std::shared_ptr<Request> request;  // mic.start's
    std::atomic<bool> committed{false};  // mic.start passed its commit point
    bool transcribe = true, levels = false, preview = false;  // preview: mic.start's live_preview
    bool echo_cancel = false;
    std::atomic<bool> echo_cancelled{false};
    bool reported_echo = false;  // mic.start's until live, then capture_thread's
    size_t end_silence = 0, no_speech = 0;  // mic.start's end_silence_ms and no_speech_ms in samples, 0 without
    bool silence_sent = false;              // hearer's: mic.silence went out
    std::atomic<bool> live{false};  // mic.start has answered; its events go out until mic.stop
    std::atomic<bool> stop{false};
    std::atomic<bool> stream_lost{false};  // capture_thread could not recover the audio device
    Handle go{CreateEventW(nullptr, TRUE, FALSE, nullptr)};    // set when it may record, or with stop to end
    Handle done{CreateEventW(nullptr, TRUE, FALSE, nullptr)};  // set with stop
    std::thread capture, level_sender, hearer;
    std::unique_ptr<Segments> segments;  // with transcribe: hearer's, then mic.stop's once it has ended
    std::mutex lock;  // the fields below
    std::vector<float> audio;  // with transcribe: the samples recorded since the VAD was last given them
    double squares = 0;        // since the last mic.level
    size_t squared = 0;
    bool answered = false;  // guarded by g_mic_lock
};

std::mutex g_mic_lock;
std::shared_ptr<Session> g_current;  // the one session
std::string g_paused;                // the session that records nothing now; mic.pause may come before its mic.start reserves it

// Gives up the reservation at once, while mic_start may still be loading the recognizer.
bool start_cancelled(const std::shared_ptr<Session>& s) {
    if (s->committed || s->request->open) return false;
    std::lock_guard<std::mutex> hold(g_mic_lock);
    if (g_current == s) g_current.reset();
    return true;
}

class DefaultDeviceWatch : public Microsoft::WRL::RuntimeClass<
                              Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IMMNotificationClient> {
public:
    DefaultDeviceWatch(HANDLE changed, bool input, bool output) : changed_(changed), input_(input), output_(output) {}
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
        if (role == eConsole && ((flow == eCapture && input_) || (flow == eRender && output_))) SetEvent(changed_);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }

private:
    HANDLE changed_;
    bool input_, output_;
};

// Adds count samples, or silence for null samples.
void record(Session& s, const float* samples, size_t count) {
    {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (g_paused == s.id) return;
    }
    std::lock_guard<std::mutex> hold(s.lock);
    for (size_t k = 0; k < count; ++k) {
        float v = samples ? samples[k] : 0.0f;
        if (s.transcribe) s.audio.push_back(v);
        s.squares += static_cast<double>(v) * v;
    }
    s.squared += count;
}

// AC_HELPER_MIC_WAV, the replay's switch: a 16 kHz WAV plays in real time in place of the microphone.
void play_wav(std::shared_ptr<Session> s, std::promise<Opened> opened, const std::wstring& path) {
    const Sherpa* api = sherpa();
    const SherpaOnnxWave* wave = api ? api->read_wave(utf8(path).c_str()) : nullptr;
    if (!wave || wave->sample_rate != kSampleRate) {
        if (wave) api->free_wave(wave);
        opened.set_value({"no_audio_device", "AC_HELPER_MIC_WAV is not a 16 kHz WAV"});
        return;
    }
    opened.set_value({});
    WaitForSingleObject(s->go.Get(), INFINITE);
    const size_t chunk = kSampleRate / 20, total = static_cast<size_t>(wave->num_samples);
    size_t at = 0;
    while (WaitForSingleObject(s->done.Get(), 50) == WAIT_TIMEOUT && !start_cancelled(s)) {
        size_t take = std::min(chunk, total - at);
        record(*s, wave->samples + at, take);
        at += take;
    }
    api->free_wave(wave);
}

// found: the endpoint, whose id goes to id, is there, whatever fails after.
HRESULT open_capture(IMMDeviceEnumerator* devices, const std::string& asked, HANDLE ready, bool communications,
                     ComPtr<IAudioClient>& client, ComPtr<IAudioCaptureClient>& reader, bool& found, std::string& id) {
    ComPtr<IMMDevice> device;
    HRESULT hr = open_endpoint(devices, asked, &device);
    found = SUCCEEDED(hr);
    if (!found) return hr;
    id = utf8(endpoint_id(device.Get()));
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                          reinterpret_cast<void**>(client.GetAddressOf()));
    if (SUCCEEDED(hr) && communications) {
        ComPtr<IAudioClient2> voice;
        AudioClientProperties properties{};
        properties.cbSize = sizeof(properties);
        properties.eCategory = AudioCategory_Communications;
        hr = client.As(&voice);
        if (SUCCEEDED(hr)) hr = voice->SetClientProperties(&properties);
    }
    const REFERENCE_TIME buffer = 2000000;  // 200 ms in 100 ns
    WAVEFORMATEX format{};
    format.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
    format.nChannels = 1;
    format.nSamplesPerSec = kSampleRate;
    format.wBitsPerSample = 32;
    format.nBlockAlign = 4;
    format.nAvgBytesPerSec = kSampleRate * 4;
    if (SUCCEEDED(hr)) {
        hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                                AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                                    AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                                buffer, 0, &format, nullptr);
    }
    if (SUCCEEDED(hr)) hr = client->SetEventHandle(ready);
    if (SUCCEEDED(hr)) hr = client->GetService(IID_PPV_ARGS(&reader));
    return hr;
}

// The communications category and the ability to set a reference alone do not establish that AEC is on.
bool start_with_echo_cancellation(IMMDeviceEnumerator* devices, IAudioClient* client) {
#ifdef __IAudioEffectsManager_INTERFACE_DEFINED__
    ComPtr<IAudioEffectsManager> manager;
    if (FAILED(client->GetService(IID_PPV_ARGS(&manager)))) return false;
#ifdef __IAcousticEchoCancellationControl_INTERFACE_DEFINED__
    ComPtr<IAcousticEchoCancellationControl> control;
    HRESULT hr = client->GetService(IID_PPV_ARGS(&control));
    if (FAILED(hr) && hr != E_NOINTERFACE) return false;
    if (control) {
        ComPtr<IMMDevice> output;
        if (FAILED(devices->GetDefaultAudioEndpoint(eRender, eConsole, &output))) return false;
        std::wstring id = endpoint_id(output.Get());
        if (id.empty() || FAILED(control->SetEchoCancellationRenderEndpoint(id.c_str()))) return false;
    }
#endif
    auto effect = [&] {
        AUDIO_EFFECT aec{};
        AUDIO_EFFECT* effects = nullptr;
        UINT32 count = 0;
        if (SUCCEEDED(manager->GetAudioEffects(&effects, &count))) {
            for (UINT32 i = 0; i < count; ++i) {
                if (effects[i].id == AUDIO_EFFECT_TYPE_ACOUSTIC_ECHO_CANCELLATION) {
                    aec = effects[i];
                    break;
                }
            }
        }
        CoTaskMemFree(effects);
        return aec;
    };
    AUDIO_EFFECT aec = effect();
    if (aec.state != AUDIO_EFFECT_STATE_ON &&
        (!aec.canSetState || FAILED(manager->SetAudioEffectState(aec.id, AUDIO_EFFECT_STATE_ON)))) return false;
    return SUCCEEDED(client->Start()) && effect().state == AUDIO_EFFECT_STATE_ON;
#else
    return false;
#endif
}

std::wstring test_wav() {
    std::wstring path(32768, L'\0');
    path.resize(GetEnvironmentVariableW(L"AC_HELPER_MIC_WAV", path.data(), static_cast<DWORD>(path.size())));
    return path;
}

// Reopens the input after a change or a loss. All WASAPI calls stay on this thread.
void capture_thread(std::shared_ptr<Session> s, std::promise<Opened> opened) {
    std::wstring wav = test_wav();
    if (!wav.empty()) return play_wav(std::move(s), std::move(opened), wav);
    Com com;
    ComPtr<IMMDeviceEnumerator> devices;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> reader;
    Handle ready(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    Handle changed(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    ComPtr<DefaultDeviceWatch> watch;
    ComPtr<IMMDeviceEnumerator> watched;  // the enumerator watch is registered with
    auto unfollow = [&] {
        if (watched) watched->UnregisterEndpointNotificationCallback(watch.Get());
        watched.Reset();
    };
    // Even a fixed microphone follows the default output for its echo reference.
    auto follow = [&] {
        unfollow();
        if (!s->device.empty() && !s->echo_cancel) return true;
        watch = Microsoft::WRL::Make<DefaultDeviceWatch>(changed.Get(), s->device.empty(), s->echo_cancel);
        if (FAILED(devices->RegisterEndpointNotificationCallback(watch.Get()))) return false;
        watched = devices;
        return true;
    };
    auto drop = [&] {
        if (client) client->Stop();
        reader.Reset();
        client.Reset();
    };
    Opened result;
    bool found = false;
    auto prepare = [&](bool communications) {
        drop();
        return open_capture(devices.Get(), s->device, ready.Get(), communications, client, reader, found, result.device);
    };
    auto open = [&]() -> HRESULT {
        if (s->echo_cancel) {
            HRESULT hr = prepare(true);
            if (!found) return hr;
            if (SUCCEEDED(hr) && start_with_echo_cancellation(devices.Get(), client.Get())) {
                s->echo_cancelled = true;
                return S_OK;
            }
        }
        HRESULT hr = prepare(false);
        if (SUCCEEDED(hr)) hr = client->Start();
        if (s->echo_cancel && SUCCEEDED(hr)) s->echo_cancelled = false;
        return hr;
    };
    HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices));
    if (SUCCEEDED(hr)) {
        hr = open();
        // At the start an asked input that is not there records the default one, as mic.start's result says.
        if (!found && !s->device.empty()) {
            s->device.clear();
            hr = open();
        }
        if (!found) result = {"no_audio_device", "there is no default audio input device"};
        if (SUCCEEDED(hr) && !follow()) result = {"internal", "cannot watch the default audio input"};
    }
    if (FAILED(hr) && result.code.empty()) {
        // The microphone privacy switches make WASAPI refuse with access denied; no dialog is shown.
        if (hr == E_ACCESSDENIED) result = {"permission_denied", "Windows' microphone privacy setting denies access"};
        else if (hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == HRESULT_FROM_WIN32(ERROR_NOT_FOUND))
            result = {"no_audio_device", "the audio input device is gone"};
        else if (hr == AUDCLNT_E_DEVICE_IN_USE)
            result = {"mic_busy", "another program holds the audio input in exclusive mode"};
        else result = {"internal", "WASAPI capture failed with " + hresult_text(hr)};
    }
    const bool usable = result.code.empty();
    opened.set_value(result);
    if (usable) WaitForSingleObject(s->go.Get(), INFINITE);
    constexpr DWORD kReopenDelaysMs[] = {0, 150, 300};
    constexpr int kMaxEmptyReopens = 3;
    int reopens_without_audio = 0;
    while (usable && !s->stop) {
        if (FAILED(hr)) {
            drop();
            if (reopens_without_audio++ < kMaxEmptyReopens) {
                for (DWORD delay : kReopenDelaysMs) {
                    if (WaitForSingleObject(s->done.Get(), delay) != WAIT_TIMEOUT) break;
                    if (hr == AUDCLNT_E_SERVICE_NOT_RUNNING || !devices) {
                        devices.Reset();
                        hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices));
                        if (SUCCEEDED(hr) && !follow()) {
                            std::fprintf(stderr, "ac-helper: cannot watch the default audio input again\n");
                            std::fflush(stderr);
                            devices.Reset();
                            hr = E_FAIL;
                        }
                        if (FAILED(hr)) continue;
                    }
                    ResetEvent(ready.Get());
                    hr = open();
                    if (SUCCEEDED(hr)) break;
                }
            }
            if (FAILED(hr)) {
                if (s->stop) break;
                std::fprintf(stderr, "ac-helper: microphone lost (%s)\n", hresult_text(hr).c_str());
                std::fflush(stderr);
                s->stream_lost = true;
                while (!s->live && WaitForSingleObject(s->done.Get(), 50) == WAIT_TIMEOUT) {}
                send_event("mic.lost", json::object({{"session", json::str(s->id)}}), s->live);
                break;
            }
        }
        if (s->echo_cancel && s->live && s->reported_echo != s->echo_cancelled) {
            s->reported_echo = s->echo_cancelled;
            send_event("mic.echo", json::object({{"session", json::str(s->id)},
                                                  {"echo_cancelled", json::boolean(s->reported_echo)}}), s->live);
        }
        HANDLE waits[3] = {s->done.Get(), ready.Get(), changed.Get()};
        DWORD woke = WaitForMultipleObjects(3, waits, FALSE, 100);
        if (woke == WAIT_OBJECT_0 || start_cancelled(s)) break;
        if (woke == WAIT_OBJECT_0 + 2) {
            // Reopen with the new default device.
            hr = AUDCLNT_E_DEVICE_INVALIDATED;
            continue;
        }
        UINT32 packet = 0;
        while (SUCCEEDED(hr = reader->GetNextPacketSize(&packet)) && packet > 0) {
            BYTE* data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            hr = reader->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
            if (hr != S_OK) break;  // AUDCLNT_S_BUFFER_EMPTY, no failure, too
            record(*s, flags & AUDCLNT_BUFFERFLAGS_SILENT ? nullptr : reinterpret_cast<const float*>(data), frames);
            if (frames > 0) reopens_without_audio = 0;
            if (FAILED(hr = reader->ReleaseBuffer(frames))) break;
        }
    }
    drop();
    unfollow();
}

void send_levels(std::shared_ptr<Session> s) {
    while (WaitForSingleObject(s->done.Get(), kLevelMs) == WAIT_TIMEOUT) {
        double squares = 0;
        size_t squared = 0;
        {
            std::lock_guard<std::mutex> hold(s->lock);
            std::swap(squares, s->squares);
            std::swap(squared, s->squared);
        }
        if (!squared || !s->live) continue;
        double rms = std::sqrt(squares / static_cast<double>(squared));
        send_event("mic.level", json::object({
            {"session", json::str(s->id)},
            {"rms", json::number(std::isfinite(rms) ? std::min(1.0, rms) : 0.0)},
        }), s->live);
    }
}

void send_silence(Session& s, const Segments& segments) {
    if (s.silence_sent) return;
    bool heard = segments.heard();
    bool due = heard ? s.end_silence && segments.quiet() >= s.end_silence
                     : s.no_speech && segments.fed() >= s.no_speech;
    if (!due) return;
    s.silence_sent = true;
    send_event("mic.silence", json::object({{"session", json::str(s.id)}, {"heard", json::boolean(heard)}}), s.live);
}

// The voice activity and, with live_preview, the last part decoded again for a partial:
// SenseVoice does not stream.
void hear(std::shared_ptr<Session> s) {
    Segments& segments = *s->segments;
    std::string said;
    bool started = false;  // speech.started went out
    ULONGLONG decoded = 0, sampled = GetTickCount64();  // sampled: when samples last came
    std::vector<float> audio;  // swapped with the session's, so both keep their capacity
    while (WaitForSingleObject(s->done.Get(), kVadMs) == WAIT_TIMEOUT) {
        if (!s->live) {
            sampled = GetTickCount64();
            continue;
        }
        if (s->stream_lost) break;  // mic.stop decodes what is left in audio
        audio.clear();
        FILETIME taken{};
        {
            std::lock_guard<std::mutex> hold(s->lock);
            audio.swap(s->audio);
            GetSystemTimePreciseAsFileTime(&taken);
        }
        if (!audio.empty()) {
            sampled = GetTickCount64();
        } else if ((s->end_silence || s->no_speech) && GetTickCount64() - sampled >= kStallMs) {
            audio.assign(kSampleRate * kVadMs / 1000, 0.0f);
        }
        if (!audio.empty()) {
            segments.feed(audio.data(), audio.size());
            if (segments.heard() && !started) {
                started = true;
                const double ago = static_cast<double>(segments.fed() - segments.began()) / kSampleRate;
                send_event("speech.started", json::object({{"session", json::str(s->id)},
                                                           {"began_at", json::number(win32::unix_seconds(taken) - ago)}}), s->live);
            }
            send_silence(*s, segments);
        }
        if (audio.empty() || !s->preview) continue;
        ULONGLONG now = GetTickCount64();
        if (now - decoded < kPartialMs) continue;
        decoded = now;
        std::string text = segments.partial();
        if (text == said || s->stop) continue;
        said = text;
        send_event("speech.partial", json::object({{"session", json::str(s->id)}, {"text", json::str(text)}}), s->live);
    }
}

// The audio the VAD has not been given stays.
void finish(const std::shared_ptr<Session>& s) {
    s->live = false;
    s->stop = true;
    SetEvent(s->done.Get());
    SetEvent(s->go.Get());
    for (std::thread* t : {&s->capture, &s->level_sender, &s->hearer}) {
        if (t->joinable()) t->join();
    }
}

// A mic.start that failed after reserving its session.
Outcome abandon(const std::shared_ptr<Session>& s, Outcome out) {
    {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (g_current == s) g_current.reset();
    }
    finish(s);
    return out;
}

// Empty for a language SenseVoice does not cover.
std::string match_locale(const std::string& asked) {
    std::string language = ascii_lower(asked.substr(0, asked.find_first_of("-_")));
    for (const auto& locale : kLocales) {
        if (language == locale.first) return locale.second;
    }
    return {};
}

// MARK: the hot key

enum Modifier : unsigned { kControl = 1, kAlt = 2, kShift = 4, kWin = 8 };

struct Combo {
    unsigned lone = 0;  // VK_MENU or VK_CONTROL: the right one of that key alone; 0 for a key with modifiers
    unsigned key = 0;   // a virtual-key code
    unsigned modifiers = 0;
    bool operator==(const Combo& other) const {
        return lone == other.lone && key == other.key && modifiers == other.modifiers;
    }
};

// Empty when combo is set, else why not.
std::string parse_combo(const std::string& text, Combo& combo) {
    std::string name = ascii_lower(text);
    if (name == "right_option" || name == "right_control") {
        combo.lone = name == "right_option" ? VK_MENU : VK_CONTROL;
        return {};
    }
    std::vector<std::string> parts;
    for (size_t start = 0;;) {
        size_t plus = name.find('+', start);
        parts.push_back(name.substr(start, plus == std::string::npos ? std::string::npos : plus - start));
        if (plus == std::string::npos) break;
        start = plus + 1;
    }
    const std::string& key = parts.back();
    int function = key.size() >= 2 && key.size() <= 3 && key[0] == 'f' &&
                           key.find_first_not_of("0123456789", 1) == std::string::npos
                       ? std::stoi(key.substr(1))
                       : 0;
    if (key == "space") combo.key = VK_SPACE;
    else if (key.size() == 1 && key[0] >= 'a' && key[0] <= 'z') combo.key = static_cast<unsigned>('A' + (key[0] - 'a'));
    else if (key.size() == 1 && key[0] >= '0' && key[0] <= '9') combo.key = static_cast<unsigned>(key[0]);
    else if (function >= 1 && function <= 12) combo.key = static_cast<unsigned>(VK_F1 + function - 1);
    else return "the combo has a part this helper does not know";
    for (size_t k = 0; k + 1 < parts.size(); ++k) {
        const std::string& part = parts[k];
        if (part == "control" || part == "ctrl") combo.modifiers |= kControl;
        else if (part == "option" || part == "alt") combo.modifiers |= kAlt;
        else if (part == "shift") combo.modifiers |= kShift;
        else if (part == "command" || part == "cmd") return "the Windows key is reserved for the system";
        else return "the combo has a part this helper does not know";
    }
    return {};
}

// The watch thread and the ptt ops.
std::mutex g_ptt_lock;
bool g_ptt_registered = false, g_ptt_down = false;
bool g_ptt_typed = false;  // ptt.typed went out for this hold
Combo g_combo;
// The current registration's: each ptt.register replaces it, so an event chosen before then never goes out after.
std::shared_ptr<std::atomic<bool>> g_ptt_live = std::make_shared<std::atomic<bool>>(false);

unsigned held_modifiers(unsigned held) {
    unsigned out = 0;
    if (held & 0x03) out |= kControl;
    if (held & 0x0C) out |= kAlt;
    if (held & 0x30) out |= kShift;
    if (held & 0xC0) out |= kWin;
    return out;
}

// Whether a hold is down after it.
bool end_hold(bool (*ended)()) {
    std::shared_ptr<std::atomic<bool>> live;
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        if (!g_ptt_down || !ended()) return g_ptt_down;
        g_ptt_down = false;
        live = g_ptt_live;
    }
    send_event("ptt.up", json::object(), *live);
    return false;
}

// A hold Raw Input has not started by now starts here, and lasts while the key is down.
void ptt_hotkey(const Combo& combo) {
    auto unheard = [&combo] {
        return g_ptt_registered && g_combo == combo && !g_ptt_down && key_down(static_cast<int>(combo.key));
    };
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        if (!unheard()) return;
    }
    Sleep(50);  // the watch thread may be a moment behind
    std::shared_ptr<std::atomic<bool>> live;
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        if (!unheard()) return;
        g_ptt_down = true;
        live = g_ptt_live;
    }
    send_event("ptt.down", json::object(), *live);
    while (ptt_holding()) Sleep(20);
}

// Windows gives the combo's presses to no other program meanwhile. A hot key belongs to its thread, so it has one.
class HotKey {
public:
    explicit HotKey(const Combo& combo) {
        std::promise<DWORD> registered;
        std::future<DWORD> error = registered.get_future();
        thread_ = std::thread([combo, registered = std::move(registered)]() mutable {
            constexpr int kId = 1;
            UINT modifiers = ((combo.modifiers & kControl) ? MOD_CONTROL : 0) |
                             ((combo.modifiers & kAlt) ? MOD_ALT : 0) | ((combo.modifiers & kShift) ? MOD_SHIFT : 0);
            MSG message;
            PeekMessageW(&message, nullptr, WM_USER, WM_USER, PM_NOREMOVE);  // makes the queue ~HotKey posts to
            BOOL owned = RegisterHotKey(nullptr, kId, modifiers, combo.key);
            registered.set_value(owned ? ERROR_SUCCESS : GetLastError());
            if (!owned) return;
            while (GetMessageW(&message, nullptr, 0, 0) > 0) {
                if (message.message == WM_HOTKEY) ptt_hotkey(combo);
            }
            UnregisterHotKey(nullptr, kId);
        });
        error_ = error.get();
    }
    ~HotKey() {
        PostThreadMessageW(GetThreadId(thread_.native_handle()), WM_QUIT, 0, 0);
        thread_.join();
    }
    HotKey(const HotKey&) = delete;
    HotKey& operator=(const HotKey&) = delete;
    // Another program holds the combo. One that takes the keys in a keyboard hook does not show.
    bool taken() const { return error_ == ERROR_HOTKEY_ALREADY_REGISTERED; }

private:
    std::thread thread_;
    DWORD error_ = ERROR_SUCCESS;
};

// One op at a time, taken before g_ptt_lock. g_hotkey's thread takes that, so g_hotkey changes outside it.
std::mutex g_ptt_ops;
std::unique_ptr<HotKey> g_hotkey;  // the registered combo's; none for right Alt or right Ctrl alone

void ptt_answered() {
    std::lock_guard<std::mutex> hold(g_ptt_lock);
    *g_ptt_live = true;
}

}  // namespace

Outcome speech_model(const json::Value& params) {
    std::wstring dir = model_dir();
    if (dir.empty()) return failure("internal", "there is no local application data directory for the model");
    uint64_t missing = 0;
    for (const ModelFile& file : kModel) {
        if (!file_exists(dir + L"\\" + file.name)) missing += file.size;
    }
    bool covered = !match_locale(params.get("locale")->s).empty();
    return success(json::object({
        {"state", json::str(!covered ? "unsupported" : missing ? "missing" : "ready")},
        {"bytes", covered && missing ? json::integer(static_cast<int64_t>(missing)) : json::null()},
        {"source", json::str("huggingface.co, hf-mirror.com")},
    }));
}

Outcome mic_start(const json::Value& params) {
    const json::Value* transcribe_param = params.get("transcribe");
    auto s = std::make_shared<Session>();
    s->id = params.get("session")->s;
    s->transcribe = !transcribe_param || transcribe_param->b;
    s->levels = flag(params, "level_events");
    s->preview = flag(params, "live_preview");
    s->echo_cancel = flag(params, "echo_cancel");
    if (const json::Value* device = params.get("device")) s->device = device->s;
    if (const json::Value* ms = params.get("end_silence_ms")) s->end_silence = static_cast<size_t>(ms->i * kSampleRate / 1000);
    if (const json::Value* ms = params.get("no_speech_ms")) s->no_speech = static_cast<size_t>(ms->i * kSampleRate / 1000);
    std::string locale = match_locale(params.get("locale")->s);
    if (locale.empty()) return failure("locale_unsupported", "SenseVoice has no language like the locale");
    const Sherpa* api = nullptr;
    std::wstring dir;
    if (s->transcribe) {
        api = sherpa();
        if (!api) return failure("asr_unavailable", "the sherpa-onnx DLLs beside ac-helper.exe are missing or do not load");
        dir = model_dir();
        if (dir.empty()) return failure("asr_unavailable", "there is no local application data directory for the model");
        if (!model_present(dir)) return failure("model_missing", "the model is not downloaded");
    }
    s->request = this_request();
    {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (g_current) return failure("mic_busy", "another session is recording");
        g_current = s;
    }
    std::promise<Opened> promise;
    std::future<Opened> opened = promise.get_future();
    try {
        s->capture = std::thread(capture_thread, s, std::move(promise));
    } catch (const std::exception&) {
        return abandon(s, failure("internal", "cannot start the capture thread"));
    }
    Opened open = opened.get();
    if (!open.code.empty()) return abandon(s, failure(open.code, open.message));
    // Recording starts before the recognizer's first load, which takes seconds.
    SetEvent(s->go.Get());
    // onnxruntime throws on some model files; a session left with a running thread would end the helper.
    try {
        if (s->transcribe) {
            Recognizer recognizer = load_recognizer(*api, dir);
            const SherpaOnnxVoiceActivityDetector* vad = recognizer ? create_vad(*api) : nullptr;
            if (!vad) {
                return abandon(s, drop_damaged(dir)
                                      ? failure("model_missing", "a damaged model file is deleted")
                                      : failure("asr_unavailable", recognizer
                                                                       ? "sherpa-onnx could not load the Silero VAD model"
                                                                       : "sherpa-onnx could not load the SenseVoice model"));
            }
            s->segments = std::make_unique<Segments>(*api, std::move(recognizer), vad);
            s->hearer = std::thread(hear, s);
        }
        if (s->levels) s->level_sender = std::thread(send_levels, s);
    } catch (const std::exception& e) {
        return abandon(s, failure("internal", std::string("cannot start the session: ") + e.what()));
    }
    if (!commit(*s->request)) return abandon(s, failure("cancelled", "the request was answered before it started"));
    s->committed = true;
    s->reported_echo = s->echo_cancelled;
    Outcome out = success(json::object({
        {"session", json::str(s->id)},
        {"locale", json::str(locale)},
        {"device", open.device.empty() ? json::null() : json::str(open.device)},
        {"echo_cancelled", json::boolean(s->reported_echo)},
    }));
    // Under the session lock, right after the answer.
    out.answered = [s] {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (g_current == s) {
            s->answered = true;
            s->live = true;
        }
    };
    return out;
}

// The active capture endpoints, the default console one marked; none opened.
static Outcome audio_devices(EDataFlow flow) {
    Com com;
    json::Value list = json::array();
    {
        ComPtr<IMMDeviceEnumerator> devices;
        ComPtr<IMMDevice> fallback;
        ComPtr<IMMDeviceCollection> all;
        UINT count = 0;
        std::wstring default_id;
        if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)))) {
            if (SUCCEEDED(devices->GetDefaultAudioEndpoint(flow, eConsole, &fallback))) {
                default_id = endpoint_id(fallback.Get());
            }
            if (FAILED(devices->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &all)) || FAILED(all->GetCount(&count))) {
                count = 0;
            }
        }
        for (UINT k = 0; k < count; ++k) {
            ComPtr<IMMDevice> device;
            if (FAILED(all->Item(k, &device))) continue;
            std::wstring id = endpoint_id(device.Get());
            if (id.empty()) continue;
            json::Value entry = json::object();
            entry.set("id", json::str(utf8(id)));
            entry.set("name", json::str(utf8(friendly_name(device.Get()))));
            entry.set("default", json::boolean(id == default_id));
            list.push(std::move(entry));
        }
    }
    json::Value result = json::object();
    result.set("devices", std::move(list));
    return success(std::move(result));
}

Outcome mic_devices(const json::Value&) {
    if (test_wav().empty()) return audio_devices(eCapture);
    json::Value wav = json::object({{"id", json::str("wav")}, {"name", json::str("AC_HELPER_MIC_WAV")}, {"default", json::boolean(true)}});
    json::Value list = json::array();
    list.push(std::move(wav));
    return success(json::object({{"devices", std::move(list)}}));
}

Outcome audio_outputs(const json::Value&) { return audio_devices(eRender); }

Outcome mic_pause(const json::Value& params) {
    const std::string& id = params.get("session")->s;
    const bool on = flag(params, "on");
    std::lock_guard<std::mutex> hold(g_mic_lock);
    if (on) g_paused = id;
    else if (g_paused == id) g_paused.clear();
    return success(json::object({{"paused", json::boolean(on)}}));
}

Outcome mic_stop(const json::Value& params) {
    const std::string& id = params.get("session")->s;
    std::shared_ptr<Session> s;
    {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (!g_current || g_current->id != id || !g_current->answered) {
            return failure("not_recording", "no session with that id is recording");
        }
        s = std::move(g_current);
        if (g_paused == id) g_paused.clear();
    }
    finish(s);
    std::string text;
    if (s->segments && !flag(params, "discard")) {
        Segments& segments = *s->segments;
        segments.feed(s->audio.data(), s->audio.size());
        text = segments.close();
    }
    return success(json::object({
        {"session", json::str(id)},
        {"text", json::str(std::move(text))},
    }));
}

bool ptt_key(unsigned vkey, unsigned flags, bool modifier, unsigned held) {
    bool up = (flags & RI_KEY_BREAK) != 0, extended = (flags & RI_KEY_E0) != 0;
    const char* event = nullptr;
    bool holding = false;
    std::shared_ptr<std::atomic<bool>> live;
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        live = g_ptt_live;
        if (!g_ptt_registered) return false;
        // A key typed while right Alt or right Ctrl is held means AltGr typing or a Ctrl shortcut, not speaking.
        if (g_combo.lone && g_ptt_down && !up && !modifier && !g_ptt_typed) {
            g_ptt_typed = true;
            event = "ptt.typed";
        }
        // AltGr's synthetic left Ctrl is another key: right_option watches right Alt alone.
        bool hit = g_combo.lone ? vkey == g_combo.lone && extended : vkey == g_combo.key;
        if (hit && !up && !g_ptt_down && (g_combo.lone || held_modifiers(held) == g_combo.modifiers)) {
            g_ptt_down = true;
            g_ptt_typed = false;
            event = "ptt.down";
        } else if (hit && up && g_ptt_down) {
            g_ptt_down = false;
            event = "ptt.up";
        }
        holding = g_ptt_down;
    }
    if (event) send_event(event, json::object(), *live);
    return holding;
}

bool ptt_holding() {
    return end_hold([] {
        return !key_down(g_combo.lone == VK_MENU ? VK_RMENU : g_combo.lone ? VK_RCONTROL : static_cast<int>(g_combo.key));
    });
}

void ptt_lock() { end_hold([] { return true; }); }

Outcome ptt_register(const json::Value& params) {
    Combo wanted;
    std::string problem = parse_combo(params.get("combo")->s, wanted);
    if (!problem.empty()) return failure("bad_hotkey", problem);
    if (!keyboard_watched()) return failure("internal", "Raw Input could not be registered");
    Outcome out = success(json::object({{"registered", json::boolean(true)}}));
    std::lock_guard<std::mutex> ops(g_ptt_ops);
    if (g_ptt_registered && g_combo == wanted) return out;
    std::unique_ptr<HotKey> hotkey = wanted.lone ? nullptr : std::make_unique<HotKey>(wanted);
    if (hotkey && hotkey->taken()) return failure("hotkey_taken", "another program holds the combo");
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        // No event of the old combo follows, and none of the new one before this answer.
        *g_ptt_live = false;
        g_ptt_live = std::make_shared<std::atomic<bool>>(false);
        g_combo = wanted;
        g_ptt_registered = true;
        g_ptt_down = false;
    }
    g_hotkey = std::move(hotkey);
    out.answered = ptt_answered;
    return out;
}

Outcome ptt_unregister(const json::Value&) {
    std::lock_guard<std::mutex> ops(g_ptt_ops);
    bool had = g_ptt_registered;
    {
        std::lock_guard<std::mutex> hold(g_ptt_lock);
        *g_ptt_live = false;
        g_ptt_registered = g_ptt_down = false;
    }
    g_hotkey.reset();
    return success(json::object({{"unregistered", json::boolean(had)}}));
}

bool ptt_is(unsigned vk, bool ctrl, bool alt, bool shift) {
    std::lock_guard<std::mutex> hold(g_ptt_lock);
    unsigned modifiers = (ctrl ? kControl : 0) | (alt ? kAlt : 0) | (shift ? kShift : 0);
    return g_ptt_registered && !g_combo.lone && g_combo.key == vk && g_combo.modifiers == modifiers;
}
