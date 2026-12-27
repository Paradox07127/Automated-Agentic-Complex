// sherpa-onnx, loaded at its first use: the build links no library of it.
#ifndef SHERPA_H
#define SHERPA_H

#include <stdbool.h>

#include "third_party/sherpa-onnx/c-api/c-api.h"

#ifdef __cplusplus
extern "C" {
#endif

static const int32_t kSampleRate = 16000;
// sherpa-onnx's settings for SenseVoice (vad-sense-voice-c-api.c), but a shorter speech, for one-word commands.
static const int32_t kVadWindow = 512;
static const float kMinSpeechSeconds = 0.25f;
static const float kMinSilenceSeconds = 0.5f;
static const float kMarginSeconds = 2.0f;

#define SHERPA_FUNCTIONS(F) \
    F(create_recognizer, SherpaOnnxCreateOfflineRecognizer) \
    F(destroy_recognizer, SherpaOnnxDestroyOfflineRecognizer) \
    F(create_stream, SherpaOnnxCreateOfflineStream) \
    F(destroy_stream, SherpaOnnxDestroyOfflineStream) \
    F(accept, SherpaOnnxAcceptWaveformOffline) \
    F(decode, SherpaOnnxDecodeOfflineStream) \
    F(result, SherpaOnnxGetOfflineStreamResult) \
    F(destroy_result, SherpaOnnxDestroyOfflineRecognizerResult) \
    F(create_vad, SherpaOnnxCreateVoiceActivityDetector) \
    F(destroy_vad, SherpaOnnxDestroyVoiceActivityDetector) \
    F(vad_accept, SherpaOnnxVoiceActivityDetectorAcceptWaveform) \
    F(vad_empty, SherpaOnnxVoiceActivityDetectorEmpty) \
    F(vad_detected, SherpaOnnxVoiceActivityDetectorDetected) \
    F(vad_front, SherpaOnnxVoiceActivityDetectorFront) \
    F(vad_pop, SherpaOnnxVoiceActivityDetectorPop) \
    F(destroy_segment, SherpaOnnxDestroySpeechSegment)

typedef struct {
#define F(member, function) __typeof__(&function) member;
    SHERPA_FUNCTIONS(F)
#undef F
} Sherpa;

/// Loads the dylib at `path`, whose onnxruntime lies beside it; false, told on stderr, when it or one of its functions is missing.
bool sherpa_load(const char *path, Sherpa *api);

/// The SenseVoice recognizer; null when a file does not load.
const SherpaOnnxOfflineRecognizer *sherpa_recognizer(const Sherpa *api, const char *model, const char *tokens, int32_t threads);

/// The Silero voice activity detector; null when `model` does not load.
const SherpaOnnxVoiceActivityDetector *sherpa_vad(const Sherpa *api, const char *model);

#ifdef __cplusplus
}
#endif

#endif
