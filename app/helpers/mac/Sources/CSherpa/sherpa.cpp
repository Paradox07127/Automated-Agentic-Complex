#include "sherpa.h"

#include <dlfcn.h>

#include <cstdio>

bool sherpa_load(const char *path, Sherpa *api) {
    void *library = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    bool whole = library != nullptr;
#define F(member, function) \
    if (whole) whole = (api->member = reinterpret_cast<decltype(api->member)>(dlsym(library, #function))) != nullptr;
    SHERPA_FUNCTIONS(F)
#undef F
    if (!whole) std::fprintf(stderr, "ac-helper: %s\n", dlerror());
    return whole;
}

const SherpaOnnxOfflineRecognizer *sherpa_recognizer(const Sherpa *api, const char *model, const char *tokens, int32_t threads) {
    SherpaOnnxOfflineRecognizerConfig config{};
    config.feat_config.sample_rate = kSampleRate;
    config.feat_config.feature_dim = 80;
    config.model_config.sense_voice.model = model;
    config.model_config.sense_voice.language = "auto";
    config.model_config.sense_voice.use_itn = 1;
    config.model_config.tokens = tokens;
    config.model_config.num_threads = threads;
    config.model_config.provider = "cpu";
    config.decoding_method = "greedy_search";
    // onnxruntime throws on some model files, which Swift cannot catch.
    try {
        return api->create_recognizer(&config);
    } catch (...) {
        return nullptr;
    }
}

const SherpaOnnxVoiceActivityDetector *sherpa_vad(const Sherpa *api, const char *model) {
    // Past this the VAD ends a segment at a shorter, quieter pause; it does not cut one there.
    constexpr float kMaxSpeechSeconds = 10.0f;
    SherpaOnnxVadModelConfig config{};
    config.silero_vad.model = model;
    config.silero_vad.threshold = 0.25f;
    config.silero_vad.min_silence_duration = kMinSilenceSeconds;
    config.silero_vad.min_speech_duration = kMinSpeechSeconds;
    config.silero_vad.max_speech_duration = kMaxSpeechSeconds;
    config.silero_vad.window_size = kVadWindow;
    config.sample_rate = kSampleRate;
    config.num_threads = 1;
    config.provider = "cpu";
    // Its buffer doubles, with nothing lost, when a segment outgrows it (circular-buffer.cc).
    return api->create_vad(&config, 2 * kMaxSpeechSeconds);
}
