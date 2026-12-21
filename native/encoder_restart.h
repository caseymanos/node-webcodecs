#pragma once
extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/opt.h>
}

// Many encoders (including libx264) cannot leave EOF with flush_buffers.
// Reopen only on the first input after a real drain. Preserve both generic
// codec options and private options such as preset, profile and latency.
inline int restartEncoder(AVCodecContext*& previous, const AVCodec* codec) {
    AVCodecContext* next = avcodec_alloc_context3(codec);
    if (!next) return AVERROR(ENOMEM);
    int rc = av_opt_copy(next, previous);
    if (rc >= 0 && codec->priv_class && previous->priv_data && next->priv_data)
        rc = av_opt_copy(next->priv_data, previous->priv_data);
    next->width = previous->width;
    next->height = previous->height;
    next->pix_fmt = previous->pix_fmt;
    next->time_base = previous->time_base;
    next->framerate = previous->framerate;
    next->bit_rate = previous->bit_rate;
    next->color_primaries = previous->color_primaries;
    next->colorspace = previous->colorspace;
    next->color_trc = previous->color_trc;
    next->color_range = previous->color_range;
    if (previous->hw_device_ctx) next->hw_device_ctx = av_buffer_ref(previous->hw_device_ctx);
    if (previous->hw_frames_ctx) next->hw_frames_ctx = av_buffer_ref(previous->hw_frames_ctx);
    if (rc >= 0) rc = avcodec_open2(next, codec, nullptr);
    if (rc < 0) {
        avcodec_free_context(&next);
    } else {
        avcodec_free_context(&previous);
        previous = next;
    }
    return rc;
}
