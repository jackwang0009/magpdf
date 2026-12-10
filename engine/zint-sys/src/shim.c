/*
 * MagPDF 对 Zint 的薄封装。struct zint_symbol 字段多、随版本变，Rust 那边不照抄它的布局，只通过这几个函数
 * 设参数、取结果；矢量输出的几个小结构（zint_vector*）在 Rust 里照抄（见 src/lib.rs）。
 */
#include <stddef.h>

#include "zint.h"

/* 和 src/lib.rs 的 raw::mag_zint_options 一一对应。没写的字段用 ZBarcode_Create 给的默认值。 */
typedef struct {
    int symbology;
    int input_mode;
    float height; /* 条高，单位是模块；不大于 0 时用码制的默认值 */
    int border_width;
    int output_options;
    int option_1;
    int option_2;
    int option_3;
    int show_hrt;
    int warn_level;
} mag_zint_options;

/* 编码并生成矢量输出。返回的 symbol 要用 mag_zint_delete 释放（失败时也返回，好取说明）；内存不够时返回 NULL。 */
struct zint_symbol *mag_zint_encode(const mag_zint_options *options, const unsigned char *data, int length,
                                    int *status) {
    struct zint_symbol *symbol = ZBarcode_Create();
    if (symbol == NULL) {
        *status = ZINT_ERROR_MEMORY;
        return NULL;
    }
    symbol->symbology = options->symbology;
    symbol->input_mode = options->input_mode;
    if (options->height > 0.0f) {
        symbol->height = options->height;
    }
    symbol->border_width = options->border_width;
    symbol->output_options = options->output_options;
    symbol->option_1 = options->option_1;
    symbol->option_2 = options->option_2;
    symbol->option_3 = options->option_3;
    symbol->show_hrt = options->show_hrt;
    symbol->warn_level = options->warn_level;
    /* 矢量输出的坐标乘的是 scale × 2：取 0.5，一个单位就是一个模块 */
    symbol->scale = 0.5f;
    *status = ZBarcode_Encode_and_Buffer_Vector(symbol, data, length, 0);
    return symbol;
}

const char *mag_zint_errtxt(const struct zint_symbol *symbol) { return symbol->errtxt; }

const struct zint_vector *mag_zint_vector(const struct zint_symbol *symbol) { return symbol->vector; }

void mag_zint_delete(struct zint_symbol *symbol) { ZBarcode_Delete(symbol); }
