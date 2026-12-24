# gsv.cpp engine for macOS and Windows

`python3.12 -I build.py <out-dir>` builds for the system it runs on and prints each file's sha256. Both systems need git and, on the first run, network; sources are cached in `.local/cache/gsv-build/`.
- macOS: `gsv_server` (arm64, macOS 15+, Metal and CPU, ggml static, links only /usr/lib and /System). Needs Xcode with the Metal toolchain and cmake.
- Windows: `gsv_server.exe` with `ggml.dll`, `ggml-base.dll`, `ggml-cpu.dll` and `ggml-vulkan.dll` (x64, Vulkan and CPU, AVX2/FMA/F16C, OpenMP); each loads only these, the VC++ runtime `lock.json` pins and DLLs Windows has. Needs Visual Studio's x64 C++ tools (found by vswhere; their CMake and Ninja build) and a Vulkan SDK (headers, `vulkan-1.lib`, `glslc`, SPIRV-Headers) at `VULKAN_SDK`, else at `vulkan-sdk-<vulkan_sdk>` beside the running Python's directory.

`../engine_build.py` holds what this script and `../breeze/build.py` share. `tools/release/build_components.py` runs both and caches the results by the sha256 of `lock.json`, the two scripts and the patches.

`lock.json` pins and DLLs Windows has. Needs git, Visual Studio's x64 C++ tools (found by vswhere; their CMake and Ninja build) and a Vulkan SDK (headers, `vulkan-1.lib`, `glslc`, SPIRV-Headers) at `VULKAN_SDK`, else at `vulkan-sdk-<vulkan_sdk>` beside the running Python's directory. `tools/release/build_components.py` runs it on the Windows build host and caches the result by the sha256 of `lock.json`, the script and the patches.

`lock.json` pins gsv.cpp v0.1.3 (5737e83f), llama.cpp f0c41e01, the sha256 of every patch, the Vulkan SDK version the Windows build expects and the VC++ runtime the Windows package ships.

Patches, applied after gsv.cpp's own ggml patch:
- `0001` (llama.cpp): Metal `supports_op` accepts IM2COL_FAST_1D under the stock IM2COL rule; the upstream patch already routes it to the stock im2col kernel, but without this entry Metal aborts with `unsupported op 'IM2COL_FAST_1D'`.
- `0008` (llama.cpp): the Metal kernels are compiled at build time into two libraries embedded in the binary: one for macOS 15 and later, and one with the tensor API kernels (macOS 26, M5) that replace the first's of the same name. ggml compiled its embedded source on the user's Mac at the first start; it still does, with one log line, when the system refuses a compiled library.
- `0002` (gsv.cpp):
  - `src/gsv_ops.h`: LAYERNORM_AFFINE, ADD_ACT and CONV_DIRECT_1D are emitted only when the backend supports them; otherwise the same math is built from stock ops (norm/mul/add, add + relu/gelu_erf/mish, im2col + mul_mat + bias/residual + leaky/tanh). Used by DiT, HuBERT and the vocoder; AR and BERT already had their own fallback.
  - `gsv_hubert.cpp`: a portable loop for the host pos_conv, whose AVX2 intrinsics do not compile on arm64.
  - `CMakeLists.txt`: `GGML_VULKAN` is a default, not forced, and a Metal build links ggml-metal.
- `0003` (gsv.cpp): HuBERT is loaded only while `prep_reference` encodes a reference (the result is cached per voice and reference) and freed with its fused-weight buffer, which the destructor leaked; a voice switch frees the engine no request holds before loading the next, so two engines never share the GPU. PCM is unchanged.
- `0004` (gsv.cpp): a streaming `/tts` that leaves out `sample_steps` or `cfg_rate` gets the voice's defaults, as the batch path does; the DiT fails on the unresolved -1.
- `0005` (gsv.cpp): the BERT, AR and ref_enc destructors free their packed LN weights, the AR KV cache and ref_enc's per-head attention weights; ggml-metal aborts at exit (`GGML_ASSERT([rsets->data count] == 0)`) while any buffer is still allocated, which killed gsv_server with SIGABRT instead of exit code 1 when the default voice failed to load. `tests/test_server_exit.py` (gate suite `gsv-frontend`) runs gsv_server on a base copy without the DiT file and expects exit code 1.
- `0006` (gsv.cpp): `tools/gsv_server.cpp`'s job janitor waits on a condition variable that shutdown signals instead of sleeping 30 s, and is joined on the listen failure too; `/control?command=exit` waited up to 30 s for it, and a taken port destroyed the joinable thread, so `std::terminate` killed gsv_server with SIGABRT instead of exit code 1. `tests/test_server_exit.py` (gate suite `gsv-frontend`) runs gsv_server on the CPU device with its port taken (expects exit code 1) and asks a running one to exit (expects exit code 0 within 5 s).
- `0007` (gsv.cpp): `tools/svc_core.h` gives the text upstream GPT-SoVITS's punctuation before G2P (TTS.py, TextPreprocessor.py): the reference text and every segment end in a sentence mark (`。`, `.` for `en`), and a text whose first clause is under 4 characters starts with one; upstream's changelog has this stop the AR swallowing words at a segment's start. `tests/test_server_exit.py` checks the texts gsv_server sends a recording sidecar.

`stage_frontend.py` applies `patches/frontend/` to the text sidecar, which takes its own Python packages from `site/` beside `frontend/` when the app ships them there (`0007-site.patch`); `0006-zh-english.patch` makes `zh` and `all_zh` with Latin letters split as upstream's `zh` and `all_zh` do: English segments read as English, all others as Chinese (the segmenter alone reads a short Chinese run such as `下载完成，` with Japanese G2P). `0008-mapped-weights.patch` lets ONNX Runtime map the G2PW weights from the model file instead of holding a second copy.

Licenses of the shipped code are in `LICENSES/`.
