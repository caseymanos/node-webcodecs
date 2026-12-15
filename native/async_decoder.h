#ifndef ASYNC_DECODER_H
#define ASYNC_DECODER_H

#include <napi.h>
#include "codec_worker.h"

class VideoDecoderAsync : public Napi::ObjectWrap<VideoDecoderAsync> {
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports);
    VideoDecoderAsync(const Napi::CallbackInfo& info);
    ~VideoDecoderAsync();

private:
    // JavaScript-facing methods
    void Configure(const Napi::CallbackInfo& info);
    void Decode(const Napi::CallbackInfo& info);
    Napi::Value Flush(const Napi::CallbackInfo& info);
    void Reset(const Napi::CallbackInfo& info);
    void Close(const Napi::CallbackInfo& info);

    CodecWorker worker_;
    bool configured_ = false;
    void process(CodecJob& job, CodecResult& result);

    // FFmpeg context (owned/accessed by worker thread after configure)
    AVCodecContext* codecCtx_;
    const AVCodec* codec_;
};

#endif // ASYNC_DECODER_H
