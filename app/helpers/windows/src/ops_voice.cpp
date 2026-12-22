// The voice ops (speech.model, speech.fetch, mic.start, mic.stop, ptt.register, ptt.unregister) and their events.
// The hot key reads the keyboard Raw Input of ops_attention.cpp's watch window, and a combo is a RegisterHotKey besides,
// which keeps it from the program in front; the microphone is a WASAPI
// shared-mode capture that Windows converts to 16 kHz mono float; recognition is sherpa-onnx's offline SenseVoice
// recognizer from the DLLs beside ac-helper.exe (third_party.ps1) on the speech segments its Silero VAD cuts, with
// models only speech.fetch downloads.
#define NOMINMAX
#include <windows.h>
#include <mmreg.h>
#include <audioclient.h>
#include <bcrypt.h>
#include <knownfolders.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <shlobj.h>
#include <winhttp.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <type_traits>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "sherpa-onnx/c-api/c-api.h"
#include "win32.h"

namespace {

using Microsoft::WRL::ComPtr;
using namespace win32;

constexpr int kSampleRate = 16000;
constexpr DWORD kLevelMs = 50;  // at most 20 mic.level a second
constexpr DWORD kVadMs = 200;   // the VAD gets the new audio this often
constexpr DWORD kPartialMs = 600;
constexpr DWORD kDownloadMs = 250;
constexpr DWORD kRecognizerIdleMs = 10 * 60 * 1000;
constexpr DWORD kStallMs = 1500;  // without samples this long the microphone counts as silent, as on macOS

// SenseVoice-Small int8, sherpa-onnx's export of FunAudioLLM/SenseVoice (sense-voice-zh-en-ja-ko-yue-2024-07-17),
// at a fixed revision. Its licence is FunASR's model licence, as NOTICE says. Silero VAD (MIT) from sherpa-onnx's
// asr-models release, which has no revision: its sha256 pins it.
struct ModelFile {
    const wchar_t* name;
    const wchar_t* url;  // a path is one of kHuggingFace's
    uint64_t size;
    const char* sha256;
};
const ModelFile kModel[] = {
    {L"model.int8.onnx",
     L"/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/"
     L"2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx",
     239233841, "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"},
    {L"tokens.txt",
     L"/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/"
     L"2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt",
     315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"},
    {L"silero_vad.onnx", L"https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
     643854, "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"},
};

// Hugging Face, then its mirror, which takes over where the first cannot be reached.
const wchar_t* const kHuggingFace[] = {L"https://huggingface.co", L"https://hf-mirror.com"};

// The languages SenseVoice covers, and the language subtag each stands for.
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

// The C API functions this file calls, from the DLL beside ac-helper.exe; nullptr when it is missing or does not load.
struct Sherpa {
    decltype(&SherpaOnnxCreateOfflineRecognizer) create_recognizer = nullptr;
    decltype(&SherpaOnnxDestroyOfflineRecognizer) destroy_recognizer = nullptr;
    decltype(&SherpaOnnxCreateOfflineStream) create_stream = nullptr;
    decltype(&SherpaOnnxDestroyOfflineStream) destroy_stream = nullptr;
    decltype(&SherpaOnnxAcceptWaveformOffline) accept = nullptr;
    decltype(&SherpaOnnxDecodeOfflineStream) decode = nullptr;
    decltype(&SherpaOnnxGetOfflineStreamResult) result = nullptr;
    decltype(&SherpaOnnxDestroyOfflineRecognizerResult) destroy_result = nullptr;
    decltype(&SherpaOnnxReadWave) read_wave = nullptr;
    decltype(&SherpaOnnxFreeWave) free_wave = nullptr;
    decltype(&SherpaOnnxCreateVoiceActivityDetector) create_vad = nullptr;
    decltype(&SherpaOnnxDestroyVoiceActivityDetector) destroy_vad = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorAcceptWaveform) vad_accept = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorEmpty) vad_empty = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorDetected) vad_detected = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorFront) vad_front = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorPop) vad_pop = nullptr;
    decltype(&SherpaOnnxDestroySpeechSegment) destroy_segment = nullptr;
    decltype(&SherpaOnnxVoiceActivityDetectorFlush) vad_flush = nullptr;
};

std::wstring helper_dir() {
    std::wstring path = exe_path();
    return path.substr(0, path.find_last_of(L'\\'));
}

const Sherpa* sherpa() {
    static std::once_flag once;
    static Sherpa api;
    static bool loaded = false;
    std::call_once(once, [] {
        std::wstring dir = helper_dir();
        DWORD search = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS;
        // Ours first, by its path: sherpa-onnx imports onnxruntime.dll by name, and System32 may hold an older one.
        HMODULE runtime = LoadLibraryExW((dir + L"\\onnxruntime.dll").c_str(), nullptr, search);
        HMODULE module = runtime ? LoadLibraryExW((dir + L"\\sherpa-onnx-c-api.dll").c_str(), nullptr, search) : nullptr;
        if (!module) return;
        auto find = [module](auto& function, const char* name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(GetProcAddress(module, name));
            return function != nullptr;
        };
        loaded = find(api.create_recognizer, "SherpaOnnxCreateOfflineRecognizer") &&
                 find(api.destroy_recognizer, "SherpaOnnxDestroyOfflineRecognizer") &&
                 find(api.create_stream, "SherpaOnnxCreateOfflineStream") &&
                 find(api.destroy_stream, "SherpaOnnxDestroyOfflineStream") &&
                 find(api.accept, "SherpaOnnxAcceptWaveformOffline") &&
                 find(api.decode, "SherpaOnnxDecodeOfflineStream") &&
                 find(api.result, "SherpaOnnxGetOfflineStreamResult") &&
                 find(api.destroy_result, "SherpaOnnxDestroyOfflineRecognizerResult") &&
                 find(api.read_wave, "SherpaOnnxReadWave") && find(api.free_wave, "SherpaOnnxFreeWave") &&
                 find(api.create_vad, "SherpaOnnxCreateVoiceActivityDetector") &&
                 find(api.destroy_vad, "SherpaOnnxDestroyVoiceActivityDetector") &&
                 find(api.vad_accept, "SherpaOnnxVoiceActivityDetectorAcceptWaveform") &&
                 find(api.vad_empty, "SherpaOnnxVoiceActivityDetectorEmpty") &&
                 find(api.vad_detected, "SherpaOnnxVoiceActivityDetectorDetected") &&
                 find(api.vad_front, "SherpaOnnxVoiceActivityDetectorFront") &&
                 find(api.vad_pop, "SherpaOnnxVoiceActivityDetectorPop") &&
                 find(api.destroy_segment, "SherpaOnnxDestroySpeechSegment") &&
                 find(api.vad_flush, "SherpaOnnxVoiceActivityDetectorFlush");
    });
    return loaded ? &api : nullptr;
}

// MARK: the model

// AC_HELPER_MODELS_DIR (the replay's empty directory) or %LOCALAPPDATA%\AgenticComplex\models, then the model's own
// directory named by its sha256's start.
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
        base += L"\\AgenticComplex\\models";
    }
    return base + L"\\sensevoice-" + wide(std::string(kModel[0].sha256, 8));
}

// The file's URLs in the order they are tried. AC_HELPER_MODEL_HOSTS, the replay's switch, names the two origins that
// stand in for kHuggingFace, separated by a space.
std::vector<std::wstring> model_urls(const ModelFile& file) {
    if (file.url[0] != L'/') return {file.url};
    wchar_t hosts[256] = {};
    if (!GetEnvironmentVariableW(L"AC_HELPER_MODEL_HOSTS", hosts, 256)) {
        return {std::wstring(kHuggingFace[0]) + file.url, std::wstring(kHuggingFace[1]) + file.url};
    }
    std::wstring both(hosts);
    size_t space = both.find(L' ');
    return {both.substr(0, space) + file.url, both.substr(space + 1) + file.url};
}

// fetch checks a file's size and sha256 before it gives the file its name.
bool file_exists(const std::wstring& path) { return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES; }

bool model_present(const std::wstring& dir) {
    for (const ModelFile& file : kModel) {
        if (!file_exists(dir + L"\\" + file.name)) return false;
    }
    return true;
}

class Sha256 {
public:
    Sha256() {
        if (BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&algorithm_, BCRYPT_SHA256_ALGORITHM, nullptr, 0)) &&
            !BCRYPT_SUCCESS(BCryptCreateHash(algorithm_, &hash_, nullptr, 0, nullptr, 0, 0))) {
            hash_ = nullptr;
        }
    }
    ~Sha256() {
        if (hash_) BCryptDestroyHash(hash_);
        if (algorithm_) BCryptCloseAlgorithmProvider(algorithm_, 0);
    }
    Sha256(const Sha256&) = delete;
    Sha256& operator=(const Sha256&) = delete;
    void add(const void* data, size_t size) {
        if (hash_) BCryptHashData(hash_, static_cast<PUCHAR>(const_cast<void*>(data)), static_cast<ULONG>(size), 0);
    }
    // Lower-case hex, or empty when hashing failed.
    std::string hex() {
        UCHAR digest[32];
        if (!hash_ || !BCRYPT_SUCCESS(BCryptFinishHash(hash_, digest, sizeof digest, 0))) return {};
        static const char* digits = "0123456789abcdef";
        std::string out;
        for (UCHAR byte : digest) {
            out += digits[byte >> 4];
            out += digits[byte & 15];
        }
        return out;
    }

private:
    BCRYPT_ALG_HANDLE algorithm_ = nullptr;
    BCRYPT_HASH_HANDLE hash_ = nullptr;
};

// The file is there and has not its size and sha256.
bool damaged(const std::wstring& dir, const ModelFile& file) {
    HANDLE in = CreateFileW((dir + L"\\" + file.name).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
                            OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (in == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER size{};
    bool whole = GetFileSizeEx(in, &size) && static_cast<uint64_t>(size.QuadPart) == file.size;
    Sha256 hash;
    std::vector<char> buffer(1 << 20);
    for (DWORD got = 1; whole && got > 0;) {
        whole = ReadFile(in, buffer.data(), static_cast<DWORD>(buffer.size()), &got, nullptr) != FALSE;
        hash.add(buffer.data(), got);
    }
    CloseHandle(in);
    return !whole || hash.hex() != file.sha256;
}

// Deletes the damaged model files, so that speech.model says missing and speech.fetch gets them again; whether any was.
bool drop_damaged(const std::wstring& dir) {
    bool dropped = false;
    for (const ModelFile& file : kModel) {
        if (damaged(dir, file) && DeleteFileW((dir + L"\\" + file.name).c_str())) dropped = true;
    }
    return dropped;
}

// The download speech.fetch (or --transcribe) starts; a speech.fetch while it runs waits for the same one.
struct Download {
    std::mutex lock;
    std::condition_variable ended;
    bool running = false;
    int waiting = 0;                    // the speech.fetch and --transcribe calls waiting for it
    std::atomic<bool> cancel{false};    // the last speech.fetch waiting for it was cancelled: it stops
    uint64_t completed = 0, total = 0;  // bytes of the files being fetched
    std::string error;                  // why the last one failed, else empty
} g_download;

class WinHttp {
public:
    explicit WinHttp(HINTERNET handle) : handle_(handle) {}
    ~WinHttp() {
        if (handle_) WinHttpCloseHandle(handle_);
    }
    WinHttp(const WinHttp&) = delete;
    WinHttp& operator=(const WinHttp&) = delete;
    HINTERNET get() const { return handle_; }

private:
    HINTERNET handle_;
};

// Fetches file from address into dir under a temporary name and renames it once its size and sha256 match; empty on
// success, else why not, with nothing left under either name. begun: its first bytes came.
std::string fetch(const ModelFile& file, const std::wstring& address, const std::wstring& dir, bool& begun) {
    std::wstring final_path = dir + L"\\" + file.name, part = final_path + L".part";
    URL_COMPONENTS url{};
    url.dwStructSize = sizeof url;
    url.dwHostNameLength = url.dwUrlPathLength = url.dwExtraInfoLength = static_cast<DWORD>(-1);
    if (!WinHttpCrackUrl(address.c_str(), 0, 0, &url)) return "the model URL does not parse";
    std::wstring host(url.lpszHostName, url.dwHostNameLength);
    std::wstring path = std::wstring(url.lpszUrlPath, url.dwUrlPathLength) +
                        std::wstring(url.lpszExtraInfo ? url.lpszExtraInfo : L"", url.dwExtraInfoLength);
    WinHttp session(WinHttpOpen(L"ac-helper", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME,
                                WINHTTP_NO_PROXY_BYPASS, 0));
    if (!session.get()) return "WinHttpOpen failed (" + std::to_string(GetLastError()) + ")";
    WinHttpSetTimeouts(session.get(), 15000, 15000, 30000, 30000);
    WinHttp connection(WinHttpConnect(session.get(), host.c_str(), url.nPort, 0));
    WinHttp request(connection.get() ? WinHttpOpenRequest(connection.get(), L"GET", path.c_str(), nullptr,
                                                          WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                                          url.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0)
                                     : nullptr);
    DWORD status = 0, size = sizeof status;
    if (!request.get() ||
        !WinHttpSendRequest(request.get(), WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
        !WinHttpReceiveResponse(request.get(), nullptr) ||
        !WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                             WINHTTP_HEADER_NAME_BY_INDEX, &status, &size, WINHTTP_NO_HEADER_INDEX)) {
        return "the model server did not answer (WinHTTP " + std::to_string(GetLastError()) + ")";
    }
    if (status != 200) return "the model server answered HTTP " + std::to_string(status);
    HANDLE out = CreateFileW(part.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (out == INVALID_HANDLE_VALUE) return "cannot write in the models directory (" + std::to_string(GetLastError()) + ")";
    Sha256 hash;
    std::vector<char> buffer(1 << 16);
    uint64_t received = 0;
    std::string problem;
    for (;;) {
        DWORD got = 0, wrote = 0;
        if (g_download.cancel) {
            problem = "the model download was cancelled";
            break;
        }
        if (!WinHttpReadData(request.get(), buffer.data(), static_cast<DWORD>(buffer.size()), &got)) {
            problem = "the model download broke off (WinHTTP " + std::to_string(GetLastError()) + ")";
            break;
        }
        if (got == 0) break;
        begun = true;
        received += got;
        if (received > file.size) {
            problem = "the model file is longer than it should be";
            break;
        }
        if (!WriteFile(out, buffer.data(), got, &wrote, nullptr) || wrote != got) {
            problem = "cannot write the model file (" + std::to_string(GetLastError()) + ")";
            break;
        }
        hash.add(buffer.data(), got);
        std::lock_guard<std::mutex> hold(g_download.lock);
        g_download.completed += got;
    }
    CloseHandle(out);
    if (problem.empty() && received != file.size) problem = "the model download ended early";
    if (problem.empty() && hash.hex() != file.sha256) problem = "the downloaded model file does not have its sha256";
    if (problem.empty() && !MoveFileExW(part.c_str(), final_path.c_str(), MOVEFILE_REPLACE_EXISTING)) {
        problem = "cannot rename the model file (" + std::to_string(GetLastError()) + ")";
    }
    if (!problem.empty()) DeleteFileW(part.c_str());
    return problem;
}

void download_thread(std::wstring dir) {
    std::string problem;
    int made = SHCreateDirectoryExW(nullptr, dir.c_str(), nullptr);
    if (made != ERROR_SUCCESS && made != ERROR_ALREADY_EXISTS && made != ERROR_FILE_EXISTS) {
        problem = "cannot create the models directory (" + std::to_string(made) + ")";
    }
    size_t host = 0;  // of a file's URLs; one that did not answer is not asked for the next file
    for (const ModelFile& file : kModel) {
        if (!problem.empty()) break;
        if (file_exists(dir + L"\\" + file.name)) continue;
        std::vector<std::wstring> urls = model_urls(file);
        bool begun = false;
        for (size_t at = std::min(host, urls.size() - 1); at < urls.size() && !begun; ++at) {
            problem = g_download.cancel ? "the model download was cancelled" : fetch(file, urls[at], dir, begun);
            if (begun && urls.size() > 1) host = at;
        }
    }
    std::lock_guard<std::mutex> hold(g_download.lock);
    g_download.running = false;
    g_download.error = problem;
    g_download.ended.notify_all();
}

// Empty once the model is in dir, else why not; retryable when a later try may succeed. While the download runs it
// sends speech.download every 250 ms for session, unless session is null.
std::string ensure_model(const std::wstring& dir, const std::string* session, bool& retryable) {
    if (dir.empty()) return "there is no local application data directory for the model";
    if (model_present(dir)) return {};
    {
        std::lock_guard<std::mutex> hold(g_download.lock);
        g_download.cancel = false;
        if (!g_download.running) {
            g_download.running = true;
            g_download.error.clear();
            g_download.completed = g_download.total = 0;
            for (const ModelFile& file : kModel) {
                if (!file_exists(dir + L"\\" + file.name)) g_download.total += file.size;
            }
            try {
                std::thread(download_thread, dir).detach();
            } catch (const std::exception&) {
                g_download.running = false;
                return "cannot start a thread for the model download";
            }
        }
        ++g_download.waiting;
    }
    // Only this speech.fetch sends, until it is answered.
    std::shared_ptr<Request> request = session ? this_request() : nullptr;
    for (;;) {
        std::unique_lock<std::mutex> hold(g_download.lock);
        g_download.ended.wait_for(hold, std::chrono::milliseconds(kDownloadMs), [] { return !g_download.running; });
        if (!g_download.running) {
            --g_download.waiting;
            retryable = true;
            if (!g_download.error.empty()) return g_download.error;
            break;
        }
        if (request && !request->open) {
            if (--g_download.waiting == 0) g_download.cancel = true;
            return "the request was cancelled";
        }
        uint64_t completed = g_download.completed, total = g_download.total;
        hold.unlock();
        if (session) {
            json::Value data = json::object();
            data.set("session", json::str(*session));
            data.set("fraction", json::number(total ? static_cast<double>(completed) / static_cast<double>(total) : 0));
            data.set("completed", json::integer(static_cast<int64_t>(completed)));
            data.set("total", json::integer(static_cast<int64_t>(total)));
            send_event("speech.download", std::move(data), request->open);
        }
    }
    return model_present(dir) ? std::string() : "the model download ended without the model";
}

using Recognizer = std::shared_ptr<const SherpaOnnxOfflineRecognizer>;

// Held while the recognizer loads, decodes and goes.
std::mutex g_recognizer_lock;
Recognizer g_recognizer;           // each recording's Segments holds it too
ULONGLONG g_recognizer_used = 0;  // the tick it was last asked for or seen in use

// Gives the recognizer up, its memory and threads with it, once nothing has used it for kRecognizerIdleMs, or the
// milliseconds of AC_HELPER_RECOGNIZER_IDLE_MS, the replay's switch.
void release_idle_recognizer() {
    wchar_t value[16] = {};
    DWORD idle = GetEnvironmentVariableW(L"AC_HELPER_RECOGNIZER_IDLE_MS", value, 16) ? std::wcstoul(value, nullptr, 10)
                                                                                     : kRecognizerIdleMs;
    for (;;) {
        Sleep(idle / 10);
        std::lock_guard<std::mutex> hold(g_recognizer_lock);
        if (g_recognizer.use_count() > 1) g_recognizer_used = GetTickCount64();
        if (GetTickCount64() - g_recognizer_used < idle) continue;
        g_recognizer.reset();
        return;
    }
}

// The recognizer, loaded when it is not; null when it does not load.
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

// The text of 16 kHz mono samples, decoded at once.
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

// sherpa-onnx's Silero VAD settings for SenseVoice (c-api-examples/vad-sense-voice-c-api.c), but a 0.25 s shortest
// speech, so a one-word command is kept.
constexpr int32_t kVadWindow = 512;
constexpr float kMinSpeechSeconds = 0.25f;
constexpr float kMinSilenceSeconds = 0.5f;
// Past this the VAD ends a segment at a shorter, quieter pause; it does not cut one there.
constexpr float kMaxSpeechSeconds = 10.0f;
// The VAD's buffer holds only the open segment's samples (voice-activity-detector.cc pops them when it closes), starting
// at this many seconds and doubling, with nothing lost, when a segment outgrows it (circular-buffer.cc).
constexpr float kVadBufferSeconds = 2 * kMaxSpeechSeconds;
// Where a segment starts before the VAD reports speech: sherpa-onnx's start, two windows and the shortest speech back.
constexpr size_t kSpeechLead = 2 * kVadWindow + static_cast<size_t>(kMinSpeechSeconds * kSampleRate);

// A Silero VAD for one recording, or nullptr when it does not load.
const SherpaOnnxVoiceActivityDetector* create_vad(const Sherpa& api, const std::wstring& dir) {
    std::string model = utf8(dir + L"\\silero_vad.onnx");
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

// One recording's text by speech segment: each segment the VAD has closed is decoded once and its text kept; only the
// speech still going on is decoded again for a partial.
class Segments {
public:
    Segments(const Sherpa& api, Recognizer recognizer, const SherpaOnnxVoiceActivityDetector* vad)
        : api_(api), recognizer_(std::move(recognizer)), vad_(vad) {}
    ~Segments() { api_.destroy_vad(vad_); }
    Segments(const Segments&) = delete;
    Segments& operator=(const Segments&) = delete;

    size_t fed() const { return fed_; }
    bool heard() const { return heard_; }
    // The samples of silence since the speech heard last; 0 while speech goes on.
    size_t quiet() const { return quiet_; }

    // Gives the VAD the samples after the ones it has, one window at a time (it takes a whole chunk as speech when
    // any window of it is), and decodes the segments that closed.
    void feed(const float* samples, size_t count) {
        for (size_t at = 0; at < count; at += kVadWindow) {
            size_t n = std::min<size_t>(kVadWindow, count - at);
            api_.vad_accept(vad_, samples + at, static_cast<int32_t>(n));
            fed_ += n;
            pending_.insert(pending_.end(), samples + at, samples + at + n);
            bool was = speaking_;
            speaking_ = api_.vad_detected(vad_) != 0;
            heard_ = heard_ || speaking_;
            // The VAD ends speech kMinSilenceSeconds into the silence after it.
            if (speaking_) quiet_ = 0;
            else if (was) quiet_ = static_cast<size_t>(kMinSilenceSeconds * kSampleRate);
            else if (heard_) quiet_ += n;
            if (!was && pending_.size() > kSpeechLead) {
                pending_.erase(pending_.begin(), pending_.end() - static_cast<ptrdiff_t>(kSpeechLead));
            }
            take();
        }
    }

    // The kept text and, when speech is going on, its text decoded now.
    std::string partial() {
        std::string text = kept_;
        if (speaking_) append(text, transcribe(api_, recognizer_, pending_.data(), pending_.size()));
        return text;
    }

    // The whole text once the recording is over: the speech still going on is closed and decoded.
    std::string close() {
        api_.vad_flush(vad_);
        speaking_ = false;
        take();
        return kept_;
    }

private:
    void take() {
        while (!api_.vad_empty(vad_)) {
            const SherpaOnnxSpeechSegment* segment = api_.vad_front(vad_);
            if (segment) {
                append(kept_, transcribe(api_, recognizer_, segment->samples, static_cast<size_t>(segment->n)));
                api_.destroy_segment(segment);
            }
            api_.vad_pop(vad_);
        }
    }

    // Segments' texts follow each other as SenseVoice writes them, with a space only where Latin text meets Latin.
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
    bool heard_ = false;          // the VAD has found speech
    bool speaking_ = false;       // the VAD is inside speech
    std::vector<float> pending_;  // the speech going on, else the last kSpeechLead samples
    std::string kept_;            // the closed segments' texts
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

// The capture endpoint asked names while it is active, ERROR_NOT_FOUND when it is not; the default console one when
// asked is empty.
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

// One session from mic.start until mic.stop takes it.
struct Session {
    std::string id;
    std::string device;  // mic.start's device param; empty while it follows the default input
    std::shared_ptr<Request> request;  // mic.start's
    std::atomic<bool> committed{false};  // mic.start passed its commit point
    bool transcribe = true, levels = false;
    size_t end_silence = 0, no_speech = 0;  // mic.start's end_silence_ms and no_speech_ms in samples, 0 without
    bool silence_sent = false;              // partial_sender's: mic.silence went out
    std::atomic<bool> live{false};  // mic.start has answered; its events go out until mic.stop
    std::atomic<bool> stop{false};
    std::atomic<bool> stream_lost{false};  // capture_thread could not recover the audio device
    std::atomic<bool> device_gone{false};  // with stream_lost: the asked device went, so mic.lost, no mic.silence
    HANDLE go = CreateEventW(nullptr, TRUE, FALSE, nullptr);    // set when it may record, or with stop to end
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);  // set with stop
    std::thread capture, level_sender, partial_sender;
    std::unique_ptr<Segments> segments;  // with transcribe: partial_sender's, then mic.stop's once it has ended
    std::mutex lock;  // the fields below
    std::vector<float> audio;  // with transcribe: the samples recorded since the VAD was last given them
    double squares = 0;        // since the last mic.level
    size_t squared = 0;
    uint64_t started_ms = 0;
    bool answered = false;  // guarded by g_mic_lock

    ~Session() {
        CloseHandle(go);
        CloseHandle(done);
    }
};

std::mutex g_mic_lock;
std::shared_ptr<Session> g_current;  // the one session

// On the capture thread: mic.start was cancelled before its commit point, so the session gives up its reservation now,
// while mic_start may still be loading the recognizer.
bool start_cancelled(const std::shared_ptr<Session>& s) {
    if (s->committed || s->request->open) return false;
    std::lock_guard<std::mutex> hold(g_mic_lock);
    if (g_current == s) g_current.reset();
    return true;
}

// Sets changed when the default console capture endpoint changes; Windows calls it on a thread of its own.
class DefaultInputWatch : public IMMNotificationClient {
public:
    explicit DefaultInputWatch(HANDLE changed) : changed_(changed) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&refs_)); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG left = static_cast<ULONG>(InterlockedDecrement(&refs_));
        if (!left) delete this;
        return left;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
        if (iid == __uuidof(IUnknown) || iid == __uuidof(IMMNotificationClient)) {
            *out = static_cast<IMMNotificationClient*>(this);
            AddRef();
            return S_OK;
        }
        *out = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
        if (flow == eCapture && role == eConsole) SetEvent(changed_);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }

private:
    LONG refs_ = 1;
    HANDLE changed_;
};

// Adds count samples, or silence for null samples.
void record(Session& s, const float* samples, size_t count) {
    std::lock_guard<std::mutex> hold(s.lock);
    for (size_t k = 0; k < count; ++k) {
        float v = samples ? samples[k] : 0.0f;
        if (s.transcribe) s.audio.push_back(v);
        s.squares += static_cast<double>(v) * v;
    }
    s.squared += count;
}

// The replay's switch for a machine without a microphone: AC_HELPER_MIC_WAV names a 16 kHz WAV that plays in place
// of the microphone, in real time and then as silence, or with AC_HELPER_MIC_STALL as a microphone that sends no more.
void play_wav(std::shared_ptr<Session> s, std::promise<Opened> opened, const std::wstring& path) {
    const Sherpa* api = sherpa();
    const SherpaOnnxWave* wave = api ? api->read_wave(utf8(path).c_str()) : nullptr;
    if (!wave || wave->sample_rate != kSampleRate) {
        if (wave) api->free_wave(wave);
        opened.set_value({"no_audio_device", "AC_HELPER_MIC_WAV is not a 16 kHz WAV"});
        return;
    }
    opened.set_value({});
    WaitForSingleObject(s->go, INFINITE);
    {
        std::lock_guard<std::mutex> hold(s->lock);
        s->started_ms = GetTickCount64();
    }
    const bool stalls = GetEnvironmentVariableW(L"AC_HELPER_MIC_STALL", nullptr, 0) != 0;
    const size_t chunk = kSampleRate / 20, total = static_cast<size_t>(wave->num_samples);
    size_t at = 0;
    while (WaitForSingleObject(s->done, 50) == WAIT_TIMEOUT && !start_cancelled(s)) {
        size_t take = std::min(chunk, total - at);
        record(*s, wave->samples + at, take);
        if (!stalls) record(*s, nullptr, chunk - take);
        at += take;
    }
    api->free_wave(wave);
}

// Activates and initializes the asked capture endpoint, or with asked empty the default console one, for 16 kHz mono
// float.
// Sets endpoint_found once open_endpoint succeeds, and endpoint_out to its endpoint id when requested.
HRESULT open_capture(IMMDeviceEnumerator* devices, const std::string& asked, HANDLE ready,
                     ComPtr<IAudioClient>& client, ComPtr<IAudioCaptureClient>& reader,
                     bool* endpoint_found = nullptr, std::string* endpoint_out = nullptr) {
    reader.Reset();
    client.Reset();
    ComPtr<IMMDevice> device;
    HRESULT hr = open_endpoint(devices, asked, &device);
    if (FAILED(hr)) return hr;
    if (endpoint_found) *endpoint_found = true;
    if (endpoint_out) *endpoint_out = utf8(endpoint_id(device.Get()));
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                          reinterpret_cast<void**>(client.GetAddressOf()));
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
    if (FAILED(hr)) {
        reader.Reset();
        client.Reset();
    }
    return hr;
}

// mic.silence with heard, at most once a session.
void send_silence_event(Session& s, bool heard) {
    if (s.silence_sent) return;
    s.silence_sent = true;
    json::Value data = json::object();
    data.set("session", json::str(s.id));
    data.set("heard", json::boolean(heard));
    send_event("mic.silence", std::move(data), s.live);
}

// Initializes the asked capture endpoint, or the default one, for 16 kHz mono float, tells mic.start how that went,
// waits for go and records until stop. Recovers from device hot-swap/invalidation on the asked input, or without one
// on the default input, or signals stream_lost so the session ends cleanly. All WASAPI calls stay on this thread.
void capture_thread(std::shared_ptr<Session> s, std::promise<Opened> opened) {
    std::wstring wav(32768, L'\0');
    wav.resize(GetEnvironmentVariableW(L"AC_HELPER_MIC_WAV", wav.data(), static_cast<DWORD>(wav.size())));
    if (!wav.empty()) return play_wav(std::move(s), std::move(opened), wav);
    Com com;
    {
        ComPtr<IMMDeviceEnumerator> devices;
        ComPtr<IAudioClient> client;
        ComPtr<IAudioCaptureClient> reader;
        HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        HANDLE changed = CreateEventW(nullptr, FALSE, FALSE, nullptr);  // the default input changed
        ComPtr<DefaultInputWatch> watch;
        ComPtr<IMMDeviceEnumerator> watched;  // the enumerator watch is registered with
        // Without an asked input the recording follows the default one, on devices as it is now.
        auto follow = [&] {
            if (watched) watched->UnregisterEndpointNotificationCallback(watch.Get());
            watched.Reset();
            if (!s->device.empty()) return true;
            if (!watch) watch.Attach(new DefaultInputWatch(changed));
            if (FAILED(devices->RegisterEndpointNotificationCallback(watch.Get()))) return false;
            watched = devices;
            return true;
        };
        Opened result;
        bool endpoint_found = false;
        HRESULT hr = E_FAIL;
        if (!ready || !changed) {
            result = {"internal", "cannot create the capture events"};
        } else {
            hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices));
            if (SUCCEEDED(hr)) {
                hr = open_capture(devices.Get(), s->device, ready, client, reader, &endpoint_found, &result.device);
                // At the start an asked input that is not there records the default one, as mic.start's result says.
                if (FAILED(hr) && !endpoint_found && !s->device.empty()) {
                    s->device.clear();
                    hr = open_capture(devices.Get(), std::string(), ready, client, reader, &endpoint_found,
                                      &result.device);
                }
                if (FAILED(hr) && !endpoint_found) result = {"no_audio_device", "there is no default audio input device"};
                if (SUCCEEDED(hr)) hr = client->Start();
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
        }
        bool usable = result.code.empty();
        opened.set_value(std::move(result));
        if (usable) WaitForSingleObject(s->go, INFINITE);
        if (usable && !s->stop) {
            {
                std::lock_guard<std::mutex> hold(s->lock);
                s->started_ms = GetTickCount64();
            }
            constexpr DWORD kReopenDelaysMs[] = {0, 150, 300};
            constexpr int kMaxEmptyReopens = 3;
            int reopens_without_audio = 0;
            while (!s->stop) {
                if (FAILED(hr)) {
                    HRESULT lost_hr = hr;
                    if (client) client->Stop();
                    reader.Reset();
                    client.Reset();
                    bool recovered = false, gone = false;
                    if (reopens_without_audio < kMaxEmptyReopens) {
                        ++reopens_without_audio;
                        for (DWORD delay : kReopenDelaysMs) {
                            if (delay > 0 && WaitForSingleObject(s->done, delay) != WAIT_TIMEOUT) break;
                            if (s->stop) break;
                            if (lost_hr == AUDCLNT_E_SERVICE_NOT_RUNNING || !devices) {
                                devices.Reset();
                                hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                                      IID_PPV_ARGS(&devices));
                                if (FAILED(hr)) {
                                    lost_hr = hr;
                                    continue;
                                }
                                if (!follow()) {
                                    std::fprintf(stderr, "ac-helper: cannot watch the default audio input again\n");
                                    std::fflush(stderr);
                                    devices.Reset();
                                    lost_hr = hr = E_FAIL;
                                    continue;
                                }
                            }
                            ResetEvent(ready);
                            bool found = false;
                            hr = open_capture(devices.Get(), s->device, ready, client, reader, &found);
                            gone = !found && !s->device.empty();
                            if (SUCCEEDED(hr)) hr = client->Start();
                            if (SUCCEEDED(hr)) {
                                recovered = true;
                                break;
                            }
                            lost_hr = hr;
                            if (client) client->Stop();
                            reader.Reset();
                            client.Reset();
                        }
                    }
                    if (!recovered) {
                        if (!s->stop) {
                            if (gone) {
                                std::fprintf(stderr, "ac-helper: the asked microphone is gone; no other is taken\n");
                            } else {
                                std::fprintf(stderr, "ac-helper: microphone lost (%s)\n", hresult_text(lost_hr).c_str());
                            }
                            std::fflush(stderr);
                            s->device_gone = gone;
                            s->stream_lost = true;
                            if (gone || !s->transcribe) {
                                while (!s->stop && !s->live) {
                                    if (WaitForSingleObject(s->done, 50) != WAIT_TIMEOUT) break;
                                }
                                if (gone && !s->stop && s->live) {
                                    json::Value data = json::object();
                                    data.set("session", json::str(s->id));
                                    send_event("mic.lost", std::move(data), s->live);
                                } else if (!gone && !s->stop && s->live) {
                                    send_silence_event(*s, false);
                                }
                            }
                        }
                        break;
                    }
                }
                HANDLE waits[3] = {s->done, ready, changed};
                DWORD woke = WaitForMultipleObjects(3, waits, FALSE, 100);
                if (woke == WAIT_OBJECT_0 || s->stop || start_cancelled(s)) break;
                if (woke == WAIT_OBJECT_0 + 2) {
                    // Reopened on the new default input by the recovery above.
                    hr = AUDCLNT_E_DEVICE_INVALIDATED;
                    continue;
                }
                UINT32 packet = 0;
                for (;;) {
                    hr = reader->GetNextPacketSize(&packet);
                    if (FAILED(hr) || packet == 0) break;
                    BYTE* data = nullptr;
                    UINT32 frames = 0;
                    DWORD flags = 0;
                    hr = reader->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
                    if (hr == AUDCLNT_S_BUFFER_EMPTY) {
                        hr = S_OK;
                        break;
                    }
                    if (FAILED(hr)) break;
                    bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                    record(*s, silent ? nullptr : reinterpret_cast<const float*>(data), frames);
                    if (frames > 0) reopens_without_audio = 0;
                    HRESULT rel = reader->ReleaseBuffer(frames);
                    if (FAILED(rel)) {
                        hr = rel;
                        break;
                    }
                }
            }
            if (client) client->Stop();
        }
        if (watched) watched->UnregisterEndpointNotificationCallback(watch.Get());
        if (changed) CloseHandle(changed);
        if (ready) CloseHandle(ready);
    }
}

// mic.level every 50 ms with the RMS of the samples since the previous one.
void send_levels(std::shared_ptr<Session> s) {
    while (WaitForSingleObject(s->done, kLevelMs) == WAIT_TIMEOUT) {
        double squares = 0;
        size_t squared = 0;
        {
            std::lock_guard<std::mutex> hold(s->lock);
            std::swap(squares, s->squares);
            std::swap(squared, s->squared);
        }
        if (!squared || !s->live) continue;
        double rms = std::sqrt(squares / static_cast<double>(squared));
        json::Value data = json::object();
        data.set("session", json::str(s->id));
        data.set("rms", json::number(std::isfinite(rms) ? std::min(1.0, std::max(0.0, rms)) : 0.0));
        send_event("mic.level", std::move(data), s->live);
    }
}

// mic.silence once the session's end_silence follows speech, or its no_speech has gone by without any.
void send_silence(Session& s, const Segments& segments) {
    bool heard = segments.heard();
    bool due = heard ? s.end_silence && segments.quiet() >= s.end_silence
                     : s.no_speech && segments.fed() >= s.no_speech;
    if (due) send_silence_event(s, heard);
}

// SenseVoice does not stream: every kVadMs the VAD gets the new audio, and every kPartialMs the speech going on is
// decoded again; a changed text is the partial.
void send_partials(std::shared_ptr<Session> s) {
    Segments& segments = *s->segments;
    std::string said;
    ULONGLONG decoded = 0, sampled = GetTickCount64();  // sampled: when samples last came
    std::vector<float> audio;  // swapped with the session's, so both keep their capacity
    while (WaitForSingleObject(s->done, kVadMs) == WAIT_TIMEOUT) {
        if (!s->live) {
            sampled = GetTickCount64();
            continue;
        }
        bool lost = s->stream_lost.load();
        audio.clear();
        {
            std::lock_guard<std::mutex> hold(s->lock);
            if (!s->audio.empty()) audio.swap(s->audio);
        }
        if (!audio.empty()) {
            sampled = GetTickCount64();
        } else if ((s->end_silence || s->no_speech) && GetTickCount64() - sampled >= kStallMs) {
            audio.assign(kSampleRate * kVadMs / 1000, 0.0f);
        }
        if (!audio.empty()) {
            segments.feed(audio.data(), audio.size());
            send_silence(*s, segments);
        }
        if (lost) {
            if (!s->device_gone) send_silence_event(*s, segments.heard());
            break;
        }
        if (audio.empty()) continue;
        ULONGLONG now = GetTickCount64();
        if (now - decoded < kPartialMs) continue;
        decoded = now;
        std::string text = segments.partial();
        if (text == said || s->stop) continue;
        said = text;
        json::Value data = json::object();
        data.set("session", json::str(s->id));
        data.set("text", json::str(text));
        send_event("speech.partial", std::move(data), s->live);
    }
}

// Ends the session's threads; the audio the VAD has not been given stays.
void finish(const std::shared_ptr<Session>& s) {
    s->live = false;
    s->stop = true;
    SetEvent(s->done);
    SetEvent(s->go);
    for (std::thread* t : {&s->capture, &s->level_sender, &s->partial_sender}) {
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

// The BCP-47 locale SenseVoice covers for asked's language, or empty.
std::string match_locale(const std::string& asked) {
    std::string language = ascii_lower(asked.substr(0, asked.find_first_of("-_")));
    for (const auto& locale : kLocales) {
        if (language == locale.first) return locale.second;
    }
    return {};
}

// MARK: the hot key

enum Modifier : unsigned { kControl = 1, kAlt = 2, kShift = 4, kWin = 8 };

// One key with exactly these modifiers held, or right Alt or right Ctrl on its own.
struct Combo {
    unsigned lone = 0;  // VK_MENU or VK_CONTROL: the right one of that key alone; 0 for a key with modifiers
    unsigned key = 0;   // a virtual-key code
    unsigned modifiers = 0;
    bool operator==(const Combo& other) const {
        return lone == other.lone && key == other.key && modifiers == other.modifiers;
    }
};

// One ptt.register combo name; empty when combo is set, else why not.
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

// A combo's modifiers of still_held's bits.
unsigned held_modifiers(unsigned held) {
    unsigned out = 0;
    if (held & 0x03) out |= kControl;
    if (held & 0x0C) out |= kAlt;
    if (held & 0x30) out |= kShift;
    if (held & 0xC0) out |= kWin;
    return out;
}

// Sends ptt.up for the hold that is down when ended says so; whether a hold is down after it.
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

// On the hot key's thread, at a WM_HOTKEY: the hold is Raw Input's to start and end; one it has not started by now is
// started here and lasts while the key is down.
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

// The combo registered with RegisterHotKey, so that Windows gives its presses to no other program, until this is
// destroyed. A hot key belongs to the thread that registered it, so it has one of its own.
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

// One ptt.register or ptt.unregister at a time; taken before g_ptt_lock, which g_hotkey's thread takes too, so g_hotkey
// is made and destroyed outside g_ptt_lock.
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
    json::Value result = json::object();
    uint64_t missing = 0;
    // The hosts of the files speech.fetch would download, or of all of them when none is missing.
    std::vector<std::string> hosts, all;
    for (const ModelFile& file : kModel) {
        const bool there = file_exists(dir + L"\\" + file.name);
        if (!there) missing += file.size;
        for (const std::wstring& address : model_urls(file)) {
            std::string url = utf8(address);
            size_t from = url.find("://") + 3;
            std::string host = url.substr(from, url.find('/', from) - from);
            if (std::find(all.begin(), all.end(), host) == all.end()) all.push_back(host);
            if (!there && std::find(hosts.begin(), hosts.end(), host) == hosts.end()) hosts.push_back(host);
        }
    }
    std::string source;
    for (const std::string& host : hosts.empty() ? all : hosts) source += (source.empty() ? "" : ", ") + host;
    bool covered = !match_locale(params.get("locale")->s).empty();
    result.set("state", json::str(!covered ? "unsupported" : missing ? "missing" : "ready"));
    result.set("bytes", covered && missing ? json::integer(static_cast<int64_t>(missing)) : json::null());
    result.set("source", json::str(source));
    return success(std::move(result));
}

Outcome speech_fetch(const json::Value& params) {
    const std::string& session = params.get("session")->s;
    if (match_locale(params.get("locale")->s).empty()) {
        return failure("locale_unsupported", "SenseVoice has no language like the locale");
    }
    bool retryable = false;
    std::string problem = ensure_model(model_dir(), &session, retryable);
    if (!problem.empty()) return failure("download_failed", problem, retryable);
    json::Value result = json::object();
    result.set("session", json::str(session));
    return success(std::move(result));
}

Outcome mic_start(const json::Value& params) {
    const json::Value* transcribe_param = params.get("transcribe");
    auto s = std::make_shared<Session>();
    s->id = params.get("session")->s;
    s->transcribe = !transcribe_param || transcribe_param->b;
    s->levels = flag(params, "level_events");
    if (const json::Value* device = params.get("device")) s->device = device->s;
    if (const json::Value* ms = params.get("end_silence_ms")) s->end_silence = static_cast<size_t>(ms->i * kSampleRate / 1000);
    if (const json::Value* ms = params.get("no_speech_ms")) s->no_speech = static_cast<size_t>(ms->i * kSampleRate / 1000);
    std::string locale = match_locale(params.get("locale")->s);
    if (locale.empty()) return failure("locale_unsupported", "SenseVoice has no language like the locale");
    const Sherpa* api = s->transcribe ? sherpa() : nullptr;
    if (s->transcribe && !api) {
        return failure("asr_unavailable", "the sherpa-onnx DLLs beside ac-helper.exe are missing or do not load");
    }
    std::wstring dir = s->transcribe ? model_dir() : std::wstring();
    if (s->transcribe && dir.empty()) {
        return failure("asr_unavailable", "there is no local application data directory for the model");
    }
    if (s->transcribe && !model_present(dir)) {
        return failure("model_missing", "the model is not downloaded; speech.fetch downloads it");
    }
    if (!s->go || !s->done) return failure("internal", "cannot create the session's events");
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
    SetEvent(s->go);
    // A session left with a running thread ends the helper: whatever fails from here on goes through abandon.
    try {
        if (s->transcribe) {
            Recognizer recognizer = load_recognizer(*api, dir);
            const SherpaOnnxVoiceActivityDetector* vad = recognizer ? create_vad(*api, dir) : nullptr;
            if (!vad) {
                return abandon(s, drop_damaged(dir)
                                      ? failure("model_missing", "a damaged model file is deleted; speech.fetch downloads it")
                                      : failure("asr_unavailable", recognizer
                                                                       ? "sherpa-onnx could not load the Silero VAD model"
                                                                       : "sherpa-onnx could not load the SenseVoice model"));
            }
            s->segments = std::make_unique<Segments>(*api, std::move(recognizer), vad);
        }
        if (s->levels) s->level_sender = std::thread(send_levels, s);
        if (s->transcribe) s->partial_sender = std::thread(send_partials, s);
    } catch (const std::exception& e) {
        return abandon(s, failure("internal", std::string("cannot start the session: ") + e.what()));
    }
    if (!commit(*s->request)) return abandon(s, failure("cancelled", "the request was answered before it started"));
    s->committed = true;
    json::Value result = json::object();
    result.set("session", json::str(s->id));
    result.set("locale", json::str(locale));
    result.set("sample_rate", json::integer(kSampleRate));
    result.set("device", open.device.empty() ? json::null() : json::str(open.device));
    Outcome out = success(std::move(result));
    // Under the session lock right after the success is written: s's events go out from now on, while it is the session.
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
Outcome mic_devices(const json::Value&) {
    Com com;
    json::Value list = json::array();
    {
        ComPtr<IMMDeviceEnumerator> devices;
        ComPtr<IMMDevice> fallback;
        ComPtr<IMMDeviceCollection> all;
        UINT count = 0;
        std::wstring default_id;
        if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)))) {
            if (SUCCEEDED(devices->GetDefaultAudioEndpoint(eCapture, eConsole, &fallback))) {
                default_id = endpoint_id(fallback.Get());
            }
            if (FAILED(devices->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &all)) || FAILED(all->GetCount(&count))) {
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

Outcome mic_stop(const json::Value& params) {
    const std::string& id = params.get("session")->s;
    std::shared_ptr<Session> s;
    {
        std::lock_guard<std::mutex> hold(g_mic_lock);
        if (!g_current || g_current->id != id || !g_current->answered) {
            return failure("not_recording", "no session with that id is recording");
        }
        s = std::move(g_current);
    }
    uint64_t stopped = GetTickCount64();
    finish(s);
    std::string text;
    if (s->segments && !flag(params, "discard")) {
        Segments& segments = *s->segments;
        segments.feed(s->audio.data(), s->audio.size());
        text = segments.close();
    }
    json::Value result = json::object();
    result.set("session", json::str(id));
    result.set("text", json::str(std::move(text)));
    result.set("duration_ms", json::integer(s->started_ms ? static_cast<int64_t>(stopped - s->started_ms) : 0));
    return success(std::move(result));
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
    json::Value result = json::object();
    result.set("registered", json::boolean(true));
    Outcome out = success(std::move(result));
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
    json::Value result = json::object();
    result.set("unregistered", json::boolean(had));
    return success(std::move(result));
}

bool ptt_is(unsigned vk, bool ctrl, bool alt, bool shift) {
    std::lock_guard<std::mutex> hold(g_ptt_lock);
    unsigned modifiers = (ctrl ? kControl : 0) | (alt ? kAlt : 0) | (shift ? kShift : 0);
    return g_ptt_registered && !g_combo.lone && g_combo.key == vk && g_combo.modifiers == modifiers;
}

int transcribe_file(const wchar_t* wav) {
    const Sherpa* api = sherpa();
    auto fail = [](const std::string& why) {
        std::fprintf(stderr, "ac-helper --transcribe: %s\n", why.c_str());
        return 1;
    };
    if (!api) return fail("the sherpa-onnx DLLs beside ac-helper.exe are missing or do not load");
    std::wstring dir = model_dir();
    bool retryable = false;
    std::string problem = ensure_model(dir, nullptr, retryable);
    if (!problem.empty()) return fail(problem);
    Recognizer recognizer = load_recognizer(*api, dir);
    if (!recognizer) return fail("sherpa-onnx could not load the SenseVoice model");
    const SherpaOnnxVoiceActivityDetector* vad = create_vad(*api, dir);
    if (!vad) return fail("sherpa-onnx could not load the Silero VAD model");
    Segments segments(*api, std::move(recognizer), vad);
    const SherpaOnnxWave* wave = api->read_wave(utf8(std::wstring(wav)).c_str());
    if (!wave) return fail("the WAV file does not read");
    std::string text;
    bool rate = wave->sample_rate == kSampleRate;
    if (rate) {
        segments.feed(wave->samples, static_cast<size_t>(wave->num_samples));
        text = segments.close();
    }
    api->free_wave(wave);
    if (!rate) return fail("the WAV file is not 16 kHz");
    json::Value out = json::object();
    out.set("text", json::str(text));
    std::string line = json::dump(out) + "\n";
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fflush(stdout);
    return 0;
}
