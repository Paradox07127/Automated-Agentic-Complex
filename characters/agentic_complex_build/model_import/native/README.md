# The image library

The decoder of a model's pictures (PNG, JPEG, TGA, BMP) and the BC7 encoder of its textures. `build.sh` (macOS) and `build.bat`
(Windows, not yet compiled there with bc7enc) build `image.c` and `bc7enc.c` into the shared library `images.py` loads; the app
names its own build in `AAC_IMAGE_LIB`.

## stb_image

- Source: https://github.com/nothings/stb, `stb_image.h` v2.28, as ggml vendors it (`examples/stb_image.h`)
- License: public domain or MIT, at the end of the file
- sha256: `38e08c1c5ab8869ae8d605ddaefa85ad3fea24a2964fd63a099c0c0f79c70bcc`

## bc7enc

- Source: https://github.com/richgel999/bc7enc, `bc7enc.c` and `bc7enc.h` at commit `f66c2e489b07138f2673a2fb3d27c1aa1d565c48`
- License: MIT or public domain, at the end of `bc7enc.c`
- sha256: `bc7enc.c` `817bfa5d30a2c4702e8c387ebb5a69398034c95905f580a6b8cd4261da901058`,
  `bc7enc.h` `6a129cd608eebf9f2796dd1ad4659f8c4fbe2a2ace371b728fc4ece92f449c90`
