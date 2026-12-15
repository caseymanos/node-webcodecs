#pragma once
#include "frame.h"
#include <algorithm>
#include <array>

// Owned by one JS environment or one encoder, never shared across threads.
// Keep one key per operation so switching resolution/format cannot reuse stale
// strides or create an unbounded pool of filter graphs and worker threads.
class Scaler {
    SwsContext* ctx_ = nullptr;
    std::array<int, 6> key_{};
public:
    Scaler() = default;
    Scaler(const Scaler&) = delete;
    Scaler& operator=(const Scaler&) = delete;
    ~Scaler() { reset(); }
    void reset() {
        sws_freeContext(ctx_);
        ctx_ = nullptr;
    }

    int run(AVFrame* dst, AVFrame* src) {
        std::array<int, 6> key{src->width, src->height, src->format,
                               dst->width, dst->height, dst->format};
        if (!ctx_ || key != key_) {
            reset();
            ctx_ = sws_alloc_context();
            if (!ctx_) return AVERROR(ENOMEM);
            key_ = key;
            const char* opts[] = {"srcw","srch","src_format","dstw","dsth","dst_format"};
            for (int i = 0; i < 6; ++i) av_opt_set_int(ctx_, opts[i], key[i], 0);
            av_opt_set_int(ctx_, "sws_flags", SWS_BILINEAR, 0);
            // Tiny jobs spend more time waking threads than converting pixels.
            int threads = std::clamp(int(int64_t(src->width) * src->height / 110000), 1, 8);
            av_opt_set_int(ctx_, "threads", threads, 0);
            int ret = sws_init_context(ctx_, nullptr, nullptr);
            if (ret < 0) { reset(); return ret; }
        }
        return sws_scale_frame(ctx_, dst, src);
    }
};
