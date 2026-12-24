"""build.py OUT_DIR: builds gsv_server from the sources and patches pinned in lock.json. macOS arm64: gsv_server (Metal +
CPU, ggml linked in). Windows x64: gsv_server.exe (Vulkan + CPU) and the ggml DLLs it loads from its own directory."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine_build import WINDOWS, Engine

gsv = Engine(__file__)
source, llama = gsv.fetch('gsv.cpp'), gsv.fetch('llama.cpp')
gsv.run('git', 'apply', source / gsv.lock['gsv.cpp']['upstream_patch']['path'], cwd=llama)
gsv.patch('llama.cpp')
gsv.patch('gsv.cpp')
paths = gsv.prefix_map()
gsv.build(source, 'gsv_server',
          ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll') if WINDOWS else ('gsv_server',),
          [f'-DGSV_LLAMA_DIR={llama.as_posix()}', '-DGSV_GGML_LIB_DIR=', '-DGSV_BUILD_TESTS=OFF', '-DGGML_NATIVE=OFF'],
          mac=[f'-DCMAKE_C_FLAGS={paths}', f'-DCMAKE_CXX_FLAGS={paths}', f'-DCMAKE_OBJC_FLAGS={paths}',
               '-DBUILD_SHARED_LIBS=OFF', '-DGGML_VULKAN=OFF', '-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON',
               '-DGGML_OPENMP=OFF', '-DCMAKE_DISABLE_FIND_PACKAGE_OpenMP=ON'],
          windows=['-DBUILD_SHARED_LIBS=ON', '-DGGML_AVX2=ON', '-DGGML_FMA=ON', '-DGGML_F16C=ON', '-DGGML_VULKAN=ON'])
