# The image library

The decoder of a model's pictures (PNG, JPEG, TGA, BMP), and the encoder and decoder of BC7 textures. The `build.sh` (macOS) and
`build.bat` (Windows) of `../../motion_import/native` build `image.c`, which includes `bc7enc.c` for the BC7 tables, into the
shared library `images.py` loads; the app names its own build in `AAC_IMAGE_LIB`.

## stb_image

- Source: https://github.com/nothings/stb, `stb_image.h` v2.34 at commit `1da9ade`
- License: public domain or MIT, at the end of the file
- sha256 of the upstream file: `dfc2aadda6295f67f677587773f25e5bf8c8ad427ed0db7c518525c91e72e020`
- sha256 of the file here, with the local changes: `f5838efff247d762a199a08e72667cbcc4c67dca47f782ca37b8c1e297558455`
- Local changes: 11, each after a comment that starts `Agentic Complex change`; apply them again to a newer upstream file
- The change that drops the `nomore` test in progressive scans undoes upstream's guard against JPEGs with many tiny scans. When
  updating, check whether upstream has fixed the lost last block of a progressive scan on its own: if so, take its text there back.

## bc7enc

- Source: https://github.com/richgel999/bc7enc, `bc7enc.c` and `bc7enc.h` at commit `f66c2e489b07138f2673a2fb3d27c1aa1d565c48`
- License: MIT or public domain, at the end of `bc7enc.c`
- sha256: `bc7enc.c` `817bfa5d30a2c4702e8c387ebb5a69398034c95905f580a6b8cd4261da901058`,
  `bc7enc.h` `6a129cd608eebf9f2796dd1ad4659f8c4fbe2a2ace371b728fc4ece92f449c90`
