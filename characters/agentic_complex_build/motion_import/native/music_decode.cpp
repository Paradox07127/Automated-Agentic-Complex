/* music-decode: an audio file decoded with Windows' Media Foundation to a 48 kHz, 16-bit, stereo PCM WAV, what
 * prepare_music trims (macOS decodes with afconvert instead).
 *   music-decode <source> <out.wav> [<skip> [<keep>]]
 * skip and keep count the decoded frames at the source's rate, before resampling: the first skip are left out and only keep
 * of the rest written (all of them without keep), to take off the encoder delay and padding import_vmd's codec_trim reads.
 * A mono source plays on both channels; the resampler mixes more channels down to two. On failure the last stderr line
 * says why and the exit code is 1 (usage or the output file), 2 (the source: unsupported, damaged or without audio) or 3
 * (no Media Foundation, as on a Windows N edition without the Media Feature Pack).
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mmreg.h>
#include <wmcodecdsp.h>
#include <wrl/client.h>

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

using Microsoft::WRL::ComPtr;

static const UINT32 RATE = 48000, CHANNELS = 2, BITS = 16, BLOCK = CHANNELS * BITS / 8;
static const DWORD AUDIO = (DWORD)MF_SOURCE_READER_FIRST_AUDIO_STREAM;
static const char *MISSING = "Media Foundation is not available; on a Windows N edition install the Media Feature Pack "
                             "(需要安装 Media Feature Pack)";
// pull's failure to write the output, told apart from the resampler's own.
static const HRESULT WRITE_FAILED = HRESULT_FROM_WIN32(ERROR_WRITE_FAULT);

static int fail(int code, const char *what, HRESULT hr) {
	fprintf(stderr, "music-decode: %s (0x%08lx)\n", what, (unsigned long)hr);
	return code;
}

static void put16(uint8_t *at, uint32_t value) { at[0] = (uint8_t)value; at[1] = (uint8_t)(value >> 8); }
static void put32(uint8_t *at, uint32_t value) { put16(at, value); put16(at + 2, value >> 16); }

// The 44-byte RIFF header of data bytes of 48 kHz s16 stereo, written at the start of out.
static bool header(FILE *out, uint32_t data) {
	uint8_t h[44];
	memcpy(h, "RIFF", 4); put32(h + 4, 36 + data); memcpy(h + 8, "WAVEfmt ", 8); put32(h + 16, 16);
	put16(h + 20, WAVE_FORMAT_PCM); put16(h + 22, CHANNELS); put32(h + 24, RATE); put32(h + 28, RATE * BLOCK);
	put16(h + 32, BLOCK); put16(h + 34, BITS); memcpy(h + 36, "data", 4); put32(h + 40, data);
	return fseek(out, 0, SEEK_SET) == 0 && fwrite(h, 1, sizeof h, out) == sizeof h;
}

// A copy of in, a mono sample of block-byte frames, with each frame twice: the resampler would leave an added channel silent.
static HRESULT doubled(IMFSample *in, UINT32 block, ComPtr<IMFSample> &out) {
	ComPtr<IMFMediaBuffer> source, target;
	HRESULT hr = in->ConvertToContiguousBuffer(&source);
	BYTE *from = nullptr, *to = nullptr; DWORD length = 0;
	if (SUCCEEDED(hr)) hr = source->Lock(&from, nullptr, &length);
	if (FAILED(hr)) return hr;
	DWORD frames = length / block;
	hr = MFCreateMemoryBuffer(frames * block * 2, &target);
	if (SUCCEEDED(hr)) hr = target->Lock(&to, nullptr, nullptr);
	if (SUCCEEDED(hr)) {
		for (DWORD i = 0; i < frames; ++i) {
			memcpy(to + 2 * i * block, from + i * block, block);
			memcpy(to + (2 * i + 1) * block, from + i * block, block);
		}
		target->Unlock();
		hr = target->SetCurrentLength(frames * block * 2);
	}
	source->Unlock();
	if (SUCCEEDED(hr)) hr = MFCreateSample(&out);
	if (SUCCEEDED(hr)) hr = out->AddBuffer(target.Get());
	LONGLONG time = 0;
	if (SUCCEEDED(hr) && SUCCEEDED(in->GetSampleTime(&time))) hr = out->SetSampleTime(time);
	if (SUCCEEDED(hr) && SUCCEEDED(in->GetSampleDuration(&time))) hr = out->SetSampleDuration(time);
	return hr;
}

// Cuts sample, of block-byte frames, in place to the frames of the stream's [first, end); at counts the stream's frames before
// it and moves past it. kept is the frames left.
static HRESULT window(IMFSample *sample, UINT32 block, uint64_t &at, uint64_t first, uint64_t end, DWORD &kept) {
	ComPtr<IMFMediaBuffer> buffer;
	HRESULT hr = sample->ConvertToContiguousBuffer(&buffer);
	BYTE *bytes = nullptr; DWORD length = 0;
	if (SUCCEEDED(hr)) hr = buffer->Lock(&bytes, nullptr, &length);
	if (FAILED(hr)) return hr;
	uint64_t frames = length / block;
	uint64_t from = first > at ? first - at : 0, to = end > at ? end - at : 0;
	if (from > frames) from = frames;
	if (to > frames) to = frames;
	if (to < from) to = from;
	kept = (DWORD)(to - from);
	memmove(bytes, bytes + from * block, kept * block);
	buffer->Unlock();
	at += frames;
	return buffer->SetCurrentLength(kept * block);
}

// Decodes path into out after its header, the source frames [first, end) only; written counts the data bytes. Returns the
// exit code.
static int decode(const wchar_t *path, uint64_t first, uint64_t end, FILE *out, uint64_t &written) {
	ComPtr<IMFSourceReader> reader;
	HRESULT hr = MFCreateSourceReaderFromURL(path, nullptr, &reader);
	if (FAILED(hr)) return fail(2, "cannot open the file as audio: an unsupported format or a damaged file", hr);
	reader->SetStreamSelection((DWORD)MF_SOURCE_READER_ALL_STREAMS, FALSE);
	hr = reader->SetStreamSelection(AUDIO, TRUE);
	if (FAILED(hr)) return fail(2, "the file has no audio stream", hr);
	// The source reader loads the decoder; it gives float or PCM, and the resampler takes either.
	ComPtr<IMFMediaType> partial;
	hr = MFCreateMediaType(&partial);
	if (SUCCEEDED(hr)) hr = partial->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
	if (SUCCEEDED(hr)) hr = partial->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float);
	if (SUCCEEDED(hr)) hr = reader->SetCurrentMediaType(AUDIO, nullptr, partial.Get());
	if (partial && FAILED(hr)) {
		hr = partial->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
		if (SUCCEEDED(hr)) hr = reader->SetCurrentMediaType(AUDIO, nullptr, partial.Get());
	}
	if (FAILED(hr)) return fail(2, "no decoder for the file's audio", hr);
	ComPtr<IMFMediaType> decoded, input, output;
	hr = reader->GetCurrentMediaType(AUDIO, &decoded);
	if (FAILED(hr)) return fail(2, "no decoded audio format", hr);
	UINT32 channels = MFGetAttributeUINT32(decoded.Get(), MF_MT_AUDIO_NUM_CHANNELS, 0);
	UINT32 rate = MFGetAttributeUINT32(decoded.Get(), MF_MT_AUDIO_SAMPLES_PER_SECOND, 0);
	UINT32 block = MFGetAttributeUINT32(decoded.Get(), MF_MT_AUDIO_BLOCK_ALIGNMENT, 0);
	if (!channels || !rate || !block) return fail(2, "the decoded audio has no channel count, rate or frame size", E_UNEXPECTED);
	bool mono = channels == 1;
	hr = MFCreateMediaType(&input);
	if (SUCCEEDED(hr)) hr = decoded->CopyAllItems(input.Get());
	if (SUCCEEDED(hr) && mono) {
		hr = input->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, 2);
		if (SUCCEEDED(hr)) hr = input->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, block * 2);
		if (SUCCEEDED(hr)) hr = input->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * block * 2);
		if (SUCCEEDED(hr)) hr = input->SetUINT32(MF_MT_AUDIO_CHANNEL_MASK, SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT);
	}
	if (SUCCEEDED(hr)) hr = MFCreateMediaType(&output);
	if (SUCCEEDED(hr)) hr = output->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
	if (SUCCEEDED(hr)) hr = output->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, CHANNELS);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, RATE);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, BITS);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT, BLOCK);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND, RATE * BLOCK);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_AUDIO_CHANNEL_MASK, SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT);
	if (SUCCEEDED(hr)) hr = output->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
	if (FAILED(hr)) return fail(1, "cannot describe the audio formats", hr);
	ComPtr<IMFTransform> resampler;
	hr = CoCreateInstance(CLSID_CResamplerMediaObject, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&resampler));
	if (FAILED(hr)) return fail(3, MISSING, hr);
	ComPtr<IWMResamplerProps> props;
	if (SUCCEEDED(resampler.As(&props))) props->SetHalfFilterLength(60);
	hr = resampler->SetInputType(0, input.Get(), 0);
	if (FAILED(hr)) return fail(2, "the resampler does not take the decoded audio format", hr);
	hr = resampler->SetOutputType(0, output.Get(), 0);
	if (FAILED(hr)) return fail(2, "the resampler cannot give 48 kHz 16-bit stereo", hr);
	MFT_OUTPUT_STREAM_INFO info = {};
	ComPtr<IMFMediaBuffer> buffer;
	ComPtr<IMFSample> result;
	hr = resampler->GetOutputStreamInfo(0, &info);
	if (SUCCEEDED(hr)) hr = MFCreateMemoryBuffer(info.cbSize > RATE * BLOCK ? info.cbSize : RATE * BLOCK, &buffer);
	if (SUCCEEDED(hr)) hr = MFCreateSample(&result);
	if (SUCCEEDED(hr)) hr = result->AddBuffer(buffer.Get());
	if (SUCCEEDED(hr)) hr = resampler->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
	if (SUCCEEDED(hr)) hr = resampler->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
	if (FAILED(hr)) return fail(2, "the resampler does not start", hr);
	// Everything the resampler has ready, appended to out.
	auto pull = [&]() -> HRESULT {
		for (;;) {
			buffer->SetCurrentLength(0);
			MFT_OUTPUT_DATA_BUFFER data = {};
			data.pSample = result.Get();
			DWORD status = 0;
			HRESULT r = resampler->ProcessOutput(0, 1, &data, &status);
			if (data.pEvents) data.pEvents->Release();
			if (r == MF_E_TRANSFORM_NEED_MORE_INPUT) return S_OK;
			if (FAILED(r)) return r;
			BYTE *bytes = nullptr; DWORD length = 0;
			r = buffer->Lock(&bytes, nullptr, &length);
			if (FAILED(r)) return r;
			size_t put = fwrite(bytes, 1, length, out);
			buffer->Unlock();
			if (put != length) return WRITE_FAILED;
			written += length;
		}
	};
	auto pulled = [&](HRESULT r) { return fail(r == WRITE_FAILED ? 1 : 2, r == WRITE_FAILED ? "cannot write the output file" : "resampling failed", r); };
	uint64_t at = 0;
	for (;;) {
		DWORD flags = 0;
		ComPtr<IMFSample> sample;
		hr = reader->ReadSample(AUDIO, 0, nullptr, &flags, nullptr, &sample);
		if (FAILED(hr) || (flags & MF_SOURCE_READERF_ERROR)) return fail(2, "decoding failed: a damaged file", hr);
		if (flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED) return fail(2, "the audio format changes inside the file", E_UNEXPECTED);
		DWORD kept = 0;
		if (sample) {
			hr = window(sample.Get(), block, at, first, end, kept);
			if (FAILED(hr)) return fail(2, "cannot cut the decoded audio", hr);
		}
		if (kept) {
			if (mono) {
				ComPtr<IMFSample> stereo;
				hr = doubled(sample.Get(), block, stereo);
				if (FAILED(hr)) return fail(2, "cannot copy the mono audio to two channels", hr);
				sample = stereo;
			}
			hr = resampler->ProcessInput(0, sample.Get(), 0);
			if (hr == MF_E_NOTACCEPTING) {
				hr = pull();
				if (FAILED(hr)) return pulled(hr);
				hr = resampler->ProcessInput(0, sample.Get(), 0);
			}
			if (FAILED(hr)) return fail(2, "resampling failed", hr);
			hr = pull();
			if (FAILED(hr)) return pulled(hr);
		}
		if ((flags & MF_SOURCE_READERF_ENDOFSTREAM) || at >= end) break;
	}
	hr = resampler->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
	if (SUCCEEDED(hr)) hr = resampler->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
	if (SUCCEEDED(hr)) hr = pull();
	if (FAILED(hr)) return pulled(hr);
	return 0;
}

// text as a count, false unless it is all digits.
static bool count(const wchar_t *text, uint64_t &value) {
	wchar_t *stop = nullptr;
	value = _wcstoui64(text, &stop, 10);
	return *text >= L'0' && *text <= L'9' && !*stop && errno != ERANGE;
}

int wmain(int argc, wchar_t **argv) {
	uint64_t first = 0, keep = UINT64_MAX;
	errno = 0;
	if (argc < 3 || argc > 5 || (argc > 3 && !count(argv[3], first)) || (argc > 4 && !count(argv[4], keep))) {
		fputs("usage: music-decode <source> <out.wav> [<skip> [<keep>]]\n", stderr);
		return 1;
	}
	uint64_t end = keep > UINT64_MAX - first ? UINT64_MAX : first + keep;
	// A Windows N edition without the Media Feature Pack has no mfplat.dll. build.bat delay-loads both DLLs, so that
	// this is the message instead of a loader failure.
	if (!LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32) ||
	    !LoadLibraryExW(L"mfreadwrite.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32))
		return fail(3, MISSING, HRESULT_FROM_WIN32(GetLastError()));
	HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
	if (FAILED(hr)) return fail(1, "COM does not start", hr);
	hr = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
	if (FAILED(hr)) {
		CoUninitialize();
		return fail(3, MISSING, hr);
	}
	FILE *out = _wfopen(argv[2], L"wb");
	int code = out ? 0 : fail(1, "cannot create the output file", HRESULT_FROM_WIN32(GetLastError()));
	uint64_t written = 0;
	if (!code && !header(out, 0)) code = fail(1, "cannot write the output file", E_FAIL);
	if (!code) code = decode(argv[1], first, end, out, written);
	if (!code && !written) code = fail(2, "the file holds no audio", E_UNEXPECTED);
	if (!code && written > 0xFFFFFFFFull - 36) code = fail(1, "the decoded audio is over the 4 GiB a WAV holds", E_FAIL);
	if (!code && !header(out, (uint32_t)written)) code = fail(1, "cannot write the output file", E_FAIL);
	if (out && fclose(out) && !code) code = fail(1, "cannot write the output file", E_FAIL);
	if (code && out) _wremove(argv[2]);
	MFShutdown();
	CoUninitialize();
	return code;
}
