#ifndef ASYNC_ENCODER_H
#define ASYNC_ENCODER_H

#include <napi.h>
#include "codec_worker.h"
#include "scaler.h"
#include "hw_accel.h"

class VideoEncoderAsync : public Napi::ObjectWrap<VideoEncoderAsync> {
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports);
    VideoEncoderAsync(const Napi::CallbackInfo& info);
    ~VideoEncoderAsync();

private:
    // JavaScript-facing methods
    void Configure(const Napi::CallbackInfo& info);
    void Encode(const Napi::CallbackInfo& info);
    Napi::Value Flush(const Napi::CallbackInfo& info);
    void Reset(const Napi::CallbackInfo& info);
    void Close(const Napi::CallbackInfo& info);

    CodecWorker worker_;
    bool configured_ = false;
    void process(CodecJob& job, CodecResult& result);
    void configureEncoderOptions(const std::string& encoderName, const std::string& latencyMode);
    int delayed_ = 0;

    // FFmpeg context (owned/accessed by worker thread after configure)
    AVCodecContext* codecCtx_;
    const AVCodec* codec_;
    Scaler scaler_;
    bool drained_ = false;

    // Hardware acceleration
    HWAccel::Type hwType_;
    AVBufferRef* hwDeviceCtx_;
    AVBufferRef* hwFramesCtx_;
    AVPixelFormat hwInputFormat_;

    // Configuration (set on main thread, read on worker)
    bool avcAnnexB_;
    int width_;
    int height_;
    std::string bitrateMode_;
    std::string codecName_;
    int64_t bitrate_;
    bool alpha_;
    std::string scalabilityMode_;
    int temporalLayers_;
    std::string latencyMode_;
};

#endif // ASYNC_ENCODER_H
