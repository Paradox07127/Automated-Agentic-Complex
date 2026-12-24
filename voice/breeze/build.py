"""build.py OUT_DIR: builds breeze-server from the sources and patches pinned in lock.json, with ggml linked in and no MP3
encoder. macOS arm64: breeze-server (Metal + CPU, its compiled Metal library embedded). Windows x64: breeze-server.exe
(Vulkan + CPU), alone, so nothing beside it can clash with gsv_server's ggml DLLs."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine_build import WINDOWS, Engine

breeze = Engine(__file__)
source = breeze.fetch('Breeze-TTS-2.cpp')
breeze.fetch('ggml', f'Breeze-TTS-2.cpp/{breeze.lock["ggml"]["path"]}')  # a submodule, which git archive leaves empty
breeze.patch('Breeze-TTS-2.cpp')
paths = breeze.prefix_map()
breeze.build(source, 'breeze-server', ('breeze-server.exe' if WINDOWS else 'breeze-server',),
             ['-DBREEZE_MP3=OFF', '-DBREEZE_BUILD_SHARED=OFF', '-DBREEZE_BUILD_CLI=OFF', '-DBUILD_SHARED_LIBS=OFF',
              '-DGGML_NATIVE=OFF'],
             mac=[f'-DCMAKE_C_FLAGS={paths}', f'-DCMAKE_CXX_FLAGS={paths}', '-DBREEZE_VULKAN=OFF', '-DGGML_METAL=ON',
                  '-DGGML_METAL_EMBED_LIBRARY=ON', '-DGGML_OPENMP=OFF'],
             # Patch 0009 registers the Vulkan backend only when System32 has vulkan-1.dll, which a PC whose GPU driver
             # brings no Vulkan lacks.
             windows=['-DCMAKE_EXE_LINKER_FLAGS=/DELAYLOAD:vulkan-1.dll delayimp.lib', '-DBREEZE_VULKAN=ON',
                      '-DGGML_AVX2=ON', '-DGGML_FMA=ON', '-DGGML_F16C=ON'],
             delayed=('vulkan-1.dll',),
             # The objects of ggml-vulkan's shader generator pass MAX_PATH under the cache, which cl.exe cannot open.
             outside=True)
