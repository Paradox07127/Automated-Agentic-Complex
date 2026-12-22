#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_NO_STDIO
#define STBI_MAX_DIMENSIONS 16384
#define STB_IMAGE_STATIC
#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"

EXPORT int image_info(const unsigned char *data, int size, int *width, int *height) {
    int channels;
    return stbi_info_from_memory(data, size, width, height, &channels);
}

/* Writes width * height * 4 bytes of RGBA, as image_info gave them, to out. */
EXPORT int image_rgba(const unsigned char *data, int size, unsigned char *out, int capacity) {
    int width, height, channels, ok = 0;
    unsigned char *pixels = stbi_load_from_memory(data, size, &width, &height, &channels, 4);
    if (pixels && (long long)width * height * 4 == capacity) {
        memcpy(out, pixels, (size_t)capacity);
        ok = 1;
    }
    stbi_image_free(pixels);
    return ok;
}
