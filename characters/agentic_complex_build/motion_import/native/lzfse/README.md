# lzfse (decoder only)

The LZFSE decoder of the reference implementation. `../build_lzfse.sh` (macOS, `liblzfse-decode.dylib`) and
`../build_lzfse.bat` (Windows, `lzfse-decode.dll`) build it into the shared library `keys_v2.decode` loads, through
the path in `AAC_LZFSE_LIB`, to read the codec 1 EFKEY002 key payloads macOS libcompression (`COMPRESSION_LZFSE`) writes.

- Source: https://github.com/lzfse/lzfse
- Commit: `e634ca58b4821d9f3d560cdc6df5dec02ffc93fd` (master, 2017-05-22)
- License: BSD-3-Clause, `LICENSE` here (Copyright (c) 2015-2016, Apple Inc.). A binary distribution must reproduce
  that notice in its documentation; the app ships it as `licenses/lzfse` of the agentd component.
- Differences from upstream: none. The files are byte for byte `src/<file>` of that commit; `LICENSE` is the
  repository's `LICENSE`.

| file | sha256 |
|---|---|
| `lzfse.h` | `a71a29096c022ac4b42af79a8b014538b93cc00bd30295f51ad8b49f3f65a304` |
| `lzfse_decode.c` | `4211f54b19b9e75adfe9c1c3797e24ecde16620d0c48a30e5bab2e57fb1a8e0f` |
| `lzfse_decode_base.c` | `721b4061e4e655f0940b7cabcf506356c152716526e630981caf0e708d2f73d9` |
| `lzfse_internal.h` | `d08dc29d5440775de279d36783729131329df10cffd43ec6eff7dcfceef9f570` |
| `lzfse_fse.h` | `4e5c2228a4bb5e5f3faf4639d5688bc7caa5cf0c0f3a971ada4fbe3631f3a533` |
| `lzfse_fse.c` | `a97e309975487af269456a4e87ef516aedaf82ce469e37971fd5676f9cd5956b` |
| `lzfse_tunables.h` | `99d435ca45b32ba0cc273a2862ba714762610513eed469bc590bb092ea476b36` |
| `lzvn_decode_base.c` | `434647c83d4f3ed95c11465c5a3ec46f992ec94843928138039ea40be623957d` |
| `lzvn_decode_base.h` | `d4c13bbf13b3616c1b1472e80b117857f1339a29a48006e5aad450bcd6204c09` |
| `LICENSE` | `2a20082c2219edbbdb2e862a0566ba4f762a564ade7c04b09250ae4464bc4b32` |

Only the decoder is here; the encoder (`lzfse_encode*.c`, `lzvn_encode_base.*`, `lzfse_encode_tables.h`) and the
command line tool (`lzfse_main.c`) are not. Under MSVC `lzvn_decode_base.c` takes its `switch` path, as upstream does
for compilers without labels as values.
