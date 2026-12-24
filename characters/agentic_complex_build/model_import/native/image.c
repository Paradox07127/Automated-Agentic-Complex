#include <stdlib.h>
#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#define PER_THREAD __declspec(thread)
#else
#define EXPORT __attribute__((visibility("default")))
#define PER_THREAD __thread
#endif
/* The most bytes one allocation of stb_image may take while it reads the current picture: a PNG stream that inflates far past its
   pixels then fails instead of filling memory. Each starts as zeros: stb_image leaves what a cut-off picture lacks as it was. */
static PER_THREAD size_t allowed;
static void *capped_malloc(size_t n) { return n > allowed ? NULL : calloc(1, n); }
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
/* The source itself: the decoder below reads its tables. */
#include "bc7enc.c"

/* The size of a picture, read from its header alone; 0 for one that is no picture or over STBI_MAX_DIMENSIONS. A BMP that
   starts with its top row has a negative height. */
EXPORT int image_info(const unsigned char *data, int size, int *width, int *height) {
    int channels;
    allowed = 1 << 20;
    if (!stbi_info_from_memory(data, size, width, height, &channels)) return 0;
    if (*height < 0 && *height >= -STBI_MAX_DIMENSIONS) *height = -*height;
    return *width > 0 && *height > 0 && *width <= STBI_MAX_DIMENSIONS && *height <= STBI_MAX_DIMENSIONS;
}

/* Writes the picture as RGBA to out, each side halved `halvings` times: a pixel is the mean of the square it stands for, and what
   does not fill a last square is left out. capacity: the bytes of out. */
EXPORT int image_rgba(const unsigned char *data, int size, unsigned char *out, int capacity, int halvings) {
    int width, height, channels, ok = 0;
    if (!image_info(data, size, &width, &height)) return 0;
    stbi_info_res kind = stbi_info2_from_memory(data, size);
    /* stb_image would show Apple's variant of PNG with red and blue swapped. */
    if (kind.is_iphone_png) return 0;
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

/* The next n bits of a block from bit *at on. */
static int bits(const unsigned char *block, int *at, int n) {
    int v = 0;
    for (int i = 0; i < n; i++, ++*at) v |= (block[*at >> 3] >> (*at & 7) & 1) << i;
    return v;
}

/* Writes the 16 RGBA pixels of each of count BC7 blocks to out; a block of no mode becomes zeros. */
EXPORT void image_bc7_rgba(const unsigned char *blocks, int count, unsigned char *out) {
    static const uint32_t *const weights[5] = {0, 0, g_bc7_weights2, g_bc7_weights3, g_bc7_weights4};
    for (const unsigned char *end = blocks + (size_t)count * 16; blocks < end; blocks += 16, out += 64) {
        memset(out, 0, 64);
        int mode = 0, at = 0;
        while (mode < 8 && !bits(blocks, &at, 1)) mode++;
        if (mode == 8) continue;
        int subsets = g_bc7_num_subsets[mode], partition = bits(blocks, &at, g_bc7_partition_bits[mode]);
        int rotation = bits(blocks, &at, mode == 4 || mode == 5 ? 2 : 0), swapped = bits(blocks, &at, mode == 4);
        int ends[6][4], p[6] = {0}, pbits = g_bc7_mode_has_p_bits[mode], shared = g_bc7_mode_has_shared_p_bits[mode], extra = pbits || shared;
        for (int c = 0; c < 4; c++)
            for (int e = 0; e < subsets * 2; e++) ends[e][c] = bits(blocks, &at, c < 3 ? g_bc7_color_precision_table[mode] : g_bc7_alpha_precision_table[mode]);
        for (int e = 0; e < subsets * 2; e++) p[e] = shared && e % 2 ? p[e - 1] : bits(blocks, &at, extra);
        for (int e = 0; e < subsets * 2; e++)
            for (int c = 0; c < 4; c++) {
                int n = (c < 3 ? g_bc7_color_precision_table[mode] : g_bc7_alpha_precision_table[mode]) + extra, v = ends[e][c] << extra | p[e];
                ends[e][c] = c == 3 && !g_bc7_alpha_precision_table[mode] ? 255 : v << (8 - n) | v >> (2 * n - 8);
            }
        const uint8_t *subset = subsets == 3 ? g_bc7_partition3 + partition * 16 : subsets == 2 ? g_bc7_partition2 + partition * 16 : g_bc7_partition1;
        int second = subsets == 3 ? g_bc7_table_anchor_index_third_subset_1[partition] : subsets == 2 ? g_bc7_table_anchor_index_second_subset[partition] : 0;
        int third = subsets == 3 ? g_bc7_table_anchor_index_third_subset_2[partition] : 0;
        int color[16], alpha[16], cn = g_bc7_color_index_bitcount[mode], an = mode == 4 ? 3 : mode == 5 ? 2 : 0;
        for (int i = 0; i < 16; i++) alpha[i] = color[i] = bits(blocks, &at, cn - (!i || i == second || i == third));
        for (int i = 0; an && i < 16; i++) alpha[i] = bits(blocks, &at, an - !i);
        const int *ci = swapped ? alpha : color, *ai = swapped ? color : alpha;
        const uint32_t *cw = weights[swapped ? an : cn], *aw = weights[swapped || !an ? cn : an];
        for (int i = 0; i < 16; i++) {
            const int *a = ends[subset[i] * 2], *b = ends[subset[i] * 2 + 1];
            for (int c = 0; c < 4; c++) {
                int w = c < 3 ? cw[ci[i]] : aw[ai[i]];
                out[i * 4 + c] = (unsigned char)(((64 - w) * a[c] + w * b[c] + 32) >> 6);
            }
            if (rotation) {
                unsigned char v = out[i * 4 + 3];
                out[i * 4 + 3] = out[i * 4 + rotation - 1];
                out[i * 4 + rotation - 1] = v;
            }
        }
    }
}
