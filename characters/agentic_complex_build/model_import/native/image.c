#include <stdlib.h>
#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#define PER_THREAD __declspec(thread)
#else
#define EXPORT __attribute__((visibility("default")))
#define PER_THREAD __thread
#endif
/* The most bytes one allocation of stb_image may take while it reads the current picture: a PNG stream that inflates far past its
   pixels then fails instead of filling memory. */
static PER_THREAD size_t allowed;
static void *capped_malloc(size_t n) { return n > allowed ? NULL : malloc(n); }
static void *capped_realloc(void *p, size_t n) { return n > allowed ? NULL : realloc(p, n); }
#define STBI_MALLOC(n) capped_malloc(n)
#define STBI_REALLOC(p, n) capped_realloc(p, n)
#define STBI_FREE(p) free(p)
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_ONLY_TGA
#define STBI_ONLY_BMP
#define STBI_NO_STDIO
#define STBI_MAX_DIMENSIONS 16384
#define STB_IMAGE_STATIC
#define STB_IMAGE_IMPLEMENTATION
#include "stb_image.h"
#include "bc7enc.h"

/* The size of a picture, read from its header alone; 0 for one that is no picture or over STBI_MAX_DIMENSIONS. A BMP that
   starts with its top row has a negative height. */
EXPORT int image_info(const unsigned char *data, int size, int *width, int *height) {
    int channels;
    allowed = 1 << 20;
    if (!stbi_info_from_memory(data, size, width, height, &channels)) return 0;
    if (*height < 0 && *height >= -STBI_MAX_DIMENSIONS) *height = -*height;
    return *width > 0 && *height > 0 && *width <= STBI_MAX_DIMENSIONS && *height <= STBI_MAX_DIMENSIONS;
}

static long long le(const unsigned char *p, int bytes) {
    long long v = 0;
    while (bytes--) v = v << 8 | p[bytes];
    return v;
}

/* Whether a TGA ends before its palette or pixels do, or has a packet that runs past them: stb_image reads 0 for each missing
   byte. One whose palette starts past index 0 is refused too: stb_image takes that index for a count of bytes to skip. So is
   one with an index past its palette, which stb_image shows as colour 0. */
static int tga_refused(const unsigned char *d, long long size) {
    if (size < 18 || (d[1] && le(d + 3, 2))) return 1;
    long long colours = d[1] ? le(d + 5, 2) : 0;
    long long at = 18 + d[0] + colours * ((d[7] + 7) / 8), left = le(d + 12, 2) * le(d + 14, 2), bytes = (d[16] + 7) / 8;
    if (!(d[2] & 8)) {
        if (at + left * bytes > size) return 1;
        for (long long k = 0; d[1] && k < left; k++)
            if (le(d + at + k * bytes, bytes) >= colours) return 1;
        return 0;
    }
    while (left > 0) {
        if (at >= size) return 1;
        long long count = (d[at] & 127) + 1, held = d[at] & 128 ? 1 : count;
        if (count > left || at + 1 + held * bytes > size) return 1;
        for (long long k = 0; d[1] && k < held; k++)
            if (le(d + at + 1 + k * bytes, bytes) >= colours) return 1;
        at += 1 + held * bytes;
        left -= count;
    }
    return 0;
}

/* Whether a BMP ends before its last pixel does (stb_image reads 0 for each missing byte), or an indexed one names a colour past
   its palette (stb_image shows black). */
static int bmp_refused(const unsigned char *d, long long size) {
    if (size < 30) return 1;
    long long start = le(d + 10, 4), header = le(d + 14, 4), core = header == 12;
    long long width = core ? le(d + 18, 2) : le(d + 18, 4), height = core ? le(d + 20, 2) : (int)le(d + 22, 4), bits = le(d + (core ? 24 : 28), 2);
    height = height < 0 ? -height : height;
    long long row = (width * bits + 31) / 32 * 4, colours = (start - 14 - header) / (core ? 3 : 4);
    if (start + row * (height - 1) + (width * bits + 7) / 8 > size) return 1;
    /* stb_image refuses an indexed BMP of any other depth itself. */
    if ((bits != 1 && bits != 4 && bits != 8) || colours <= 0 || colours >= 1 << bits) return 0;
    for (long long y = 0; y < height; y++)
        for (long long x = 0; x < width; x++) {
            int byte = d[start + y * row + x * bits / 8];
            if ((byte >> (8 - bits - x * bits % 8) & ((1 << bits) - 1)) >= colours) return 1;
        }
    return 0;
}

/* The most scans a JPEG may have: stb_image goes over every block of the picture for each one, so many tiny scans of a large
   picture hold the CPU. libjpeg's progressive script writes 10 for colour, 6 for grey and 18 for CMYK. */
#define JPEG_SCANS 64

/* Whether a JPEG ends before its EOI marker does, names one component twice in its frame, or ends before every component of
   its frame was in a scan: stb_image leaves the blocks no scan reached uninitialized. One with over JPEG_SCANS scans too. */
static int jpeg_refused(const unsigned char *d, long long size) {
    unsigned char waiting[256] = {0};
    long long at = 2;
    int framed = 0, scans = 0;
    for (;;) {
        if (at >= size || d[at] != 0xff) return 1;
        while (at < size && d[at] == 0xff) at++;
        if (at >= size) return 1;
        int marker = d[at++];
        if (marker == 0xd9) {
            for (int k = 0; k < 256; k++)
                if (waiting[k]) return 1;
            return !framed;
        }
        if ((marker >= 0xd0 && marker <= 0xd7) || marker == 0x01) continue;
        if (at + 2 > size) return 1;
        long long length = d[at] << 8 | d[at + 1];
        if (length < 2 || at + length > size) return 1;
        if (marker >= 0xc0 && marker <= 0xcf && marker != 0xc4 && marker != 0xc8 && marker != 0xcc && length >= 8) {
            framed = 1;
            for (long long k = 0; k < d[at + 7] && 8 + 3 * k < length; k++) {
                if (waiting[d[at + 8 + 3 * k]]) return 1;
                waiting[d[at + 8 + 3 * k]] = 1;
            }
        }
        if (marker == 0xda && ++scans > JPEG_SCANS) return 1;
        if (marker == 0xda && length >= 3) {
            for (long long k = 0; k < d[at + 2] && 3 + 2 * k < length; k++) waiting[d[at + 3 + 2 * k]] = 0;
            /* The scan's entropy-coded bytes run to the next marker that is no restart, stuffed 0 or fill byte. */
            for (at += length; at + 1 < size && !(d[at] == 0xff && d[at + 1] && d[at + 1] != 0xff && (d[at + 1] < 0xd0 || d[at + 1] > 0xd7)); at++);
            continue;
        }
        at += length;
    }
}

/* Whether stb_image would read a picture that is shorter than its header says, or read it wrongly, instead of refusing it. */
static int refused(const unsigned char *data, int size, stbi_info_res kind) {
    switch (kind.type) {
    case STBI_type_png: return kind.is_iphone_png;
    case STBI_type_jpeg: return jpeg_refused(data, size);
    case STBI_type_bmp: return bmp_refused(data, size);
    case STBI_type_tga: return tga_refused(data, size);
    }
    return 1;
}

/* Writes the picture as RGBA to out, each side halved `halvings` times: a pixel is the mean of the square it stands for, and what
   does not fill a last square is left out. capacity: the bytes of out. */
EXPORT int image_rgba(const unsigned char *data, int size, unsigned char *out, int capacity, int halvings) {
    int width, height, channels, ok = 0;
    if (!image_info(data, size, &width, &height)) return 0;
    stbi_info_res kind = stbi_info2_from_memory(data, size);
    if (refused(data, size, kind)) return 0;
    /* Each buffer stb_image keeps fits 16 bytes a pixel of the picture padded to whole JPEG blocks, or twice the file. */
    allowed = ((size_t)width + 32) * ((size_t)height + 32) * 16 + (size_t)size * 2 + (1 << 20);
    unsigned char *pixels = stbi_load_from_memory(data, size, &width, &height, &channels, 0);
    if (!pixels) return 0;
    /* A 32-bit TGA that declares no alpha bits and leaves every fourth byte 0 is opaque. */
    if (channels == 4 && kind.type == STBI_type_tga && !(data[17] & 15)) {
        size_t n = (size_t)width * height * 4, i = 3;
        while (i < n && !pixels[i]) i += 4;
        if (i >= n)
            for (i = 3; i < n; i += 4) pixels[i] = 255;
    }
    int w = width >> halvings, h = height >> halvings;
    w = w ? w : 1;
    h = h ? h : 1;
    if ((long long)w * h * 4 == capacity) {
        int across = width >> halvings ? 1 << halvings : width, down = height >> halvings ? 1 << halvings : height, grey = channels < 3;
        unsigned area = (unsigned)across * down;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++, out += 4) {
                unsigned sum[4] = {0, 0, 0, 0};
                for (int j = 0; j < down; j++) {
                    const unsigned char *p = pixels + ((size_t)(y * down + j) * width + x * across) * channels;
                    for (int i = 0; i < across; i++, p += channels)
                        for (int c = 0; c < channels; c++) sum[c] += p[c];
                }
                for (int c = 0; c < channels; c++) sum[c] = (sum[c] + area / 2) / area;
                out[0] = (unsigned char)sum[0];
                out[1] = (unsigned char)sum[grey ? 0 : 1];
                out[2] = (unsigned char)sum[grey ? 0 : 2];
                out[3] = channels % 2 ? 255 : (unsigned char)sum[channels - 1];
            }
        ok = 1;
    }
    stbi_image_free(pixels);
    return ok;
}

/* Call once before image_bc7. */
EXPORT void image_bc7_init(void) { bc7enc_compress_block_init(); }

/* Writes rows first to last - 1 of the 4 by 4 blocks of an RGBA picture as BC7 to out; the picture's last row and column fill up the
   blocks that reach past it. */
EXPORT void image_bc7(const unsigned char *rgba, int width, int height, int first, int last, unsigned char *out) {
    bc7enc_compress_block_params params = {0};
    params.m_max_partitions_mode = BC7ENC_MAX_PARTITIONS1;
    params.m_try_least_squares = params.m_mode_partition_estimation_filterbank = BC7ENC_TRUE;
    params.m_use_mode5_for_alpha = params.m_use_mode7_for_alpha = BC7ENC_TRUE;
    for (int c = 0; c < 4; c++) params.m_weights[c] = 1;
    for (int j = first; j < last; j++)
        for (int i = 0; i < (width + 3) / 4; i++, out += BC7ENC_BLOCK_SIZE) {
            unsigned char block[64];
            for (int k = 0; k < 16; k++) {
                int x = i * 4 + k % 4, y = j * 4 + k / 4;
                x = x < width ? x : width - 1;
                y = y < height ? y : height - 1;
                memcpy(block + k * 4, rgba + ((size_t)y * width + x) * 4, 4);
            }
            bc7enc_compress_block(out, block, &params);
        }
}
