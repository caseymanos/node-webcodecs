#include "async_decoder.h"
#include "frame.h"

Napi::Object VideoDecoderAsync::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "VideoDecoderAsync", {
        InstanceMethod("configure", &VideoDecoderAsync::Configure),
        InstanceMethod("decode", &VideoDecoderAsync::Decode),
        InstanceMethod("flush", &VideoDecoderAsync::Flush),
        InstanceMethod("reset", &VideoDecoderAsync::Reset),
        InstanceMethod("close", &VideoDecoderAsync::Close),
    });

    exports.Set("VideoDecoderAsync", func);
    return exports;
}

VideoDecoderAsync::VideoDecoderAsync(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<VideoDecoderAsync>(info)
    , codecCtx_(nullptr)
    , codec_(nullptr) {

    worker_.init(info);
}

VideoDecoderAsync::~VideoDecoderAsync() {
    worker_.stop();
    // Clean up FFmpeg resources
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
    }
}

void VideoDecoderAsync::Configure(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!info[0].IsObject()) {
        Napi::TypeError::New(env, "Config must be an object").ThrowAsJavaScriptException();
        return;
    }

    Napi::Object config = info[0].As<Napi::Object>();
    std::string codecName = config.Get("codec").As<Napi::String>().Utf8Value();

    // For H.264 decoding, use the decoder not encoder
    if (codecName == "libx264") {
        codecName = "h264";
    }

    // For AV1, prefer libdav1d
    if (codecName == "av1") {
        codec_ = avcodec_find_decoder_by_name("libdav1d");
        if (!codec_) {
            codec_ = avcodec_find_decoder_by_name("libaom-av1");
        }
        if (!codec_) {
            codec_ = avcodec_find_decoder(AV_CODEC_ID_AV1);
        }
    } else {
        codec_ = avcodec_find_decoder_by_name(codecName.c_str());
    }

    if (!codec_) {
        // Try by codec ID
        if (codecName == "h264") {
            codec_ = avcodec_find_decoder(AV_CODEC_ID_H264);
        } else if (codecName == "vp8") {
            codec_ = avcodec_find_decoder(AV_CODEC_ID_VP8);
        } else if (codecName == "vp9") {
            codec_ = avcodec_find_decoder(AV_CODEC_ID_VP9);
        } else if (codecName == "hevc") {
            codec_ = avcodec_find_decoder(AV_CODEC_ID_HEVC);
        }
    }

    if (!codec_) {
        Napi::Error::New(env, "Codec not found: " + codecName).ThrowAsJavaScriptException();
        return;
    }

    codecCtx_ = avcodec_alloc_context3(codec_);
    if (!codecCtx_) {
        Napi::Error::New(env, "Failed to allocate codec context").ThrowAsJavaScriptException();
        return;
    }

    // Set dimensions if provided
    if (config.Has("width")) {
        codecCtx_->width = config.Get("width").As<Napi::Number>().Int32Value();
    }
    if (config.Has("height")) {
        codecCtx_->height = config.Get("height").As<Napi::Number>().Int32Value();
    }

    // Set extradata
    if (config.Has("extradata")) {
        Napi::Buffer<uint8_t> extradata = config.Get("extradata").As<Napi::Buffer<uint8_t>>();
        codecCtx_->extradata_size = extradata.Length();
        codecCtx_->extradata = (uint8_t*)av_malloc(extradata.Length() + AV_INPUT_BUFFER_PADDING_SIZE);
        memcpy(codecCtx_->extradata, extradata.Data(), extradata.Length());
        memset(codecCtx_->extradata + extradata.Length(), 0, AV_INPUT_BUFFER_PADDING_SIZE);
    }

    // 0 = auto-detect core count; default of 1 leaves multicore decode on the table
    codecCtx_->thread_count = 0;

    // Frame threading buffers ~thread_count frames before output; for
    // latency-sensitive use (seeking, realtime) restrict to slice threading
    if (config.Has("optimizeForLatency") &&
        config.Get("optimizeForLatency").ToBoolean().Value()) {
        codecCtx_->thread_type = FF_THREAD_SLICE;
        codecCtx_->flags |= AV_CODEC_FLAG_LOW_DELAY;
    }

    // Some AVC streams omit their reorder depth. Emitting the first P-frame
    // immediately can cause FFmpeg to discard the B-frame that follows it in
    // decode order. Keep one slot until the stream establishes its own depth.
    if (codec_->id == AV_CODEC_ID_H264 && !(codecCtx_->flags & AV_CODEC_FLAG_LOW_DELAY)) {
        codecCtx_->has_b_frames = 1;
    }

    // Open codec
    int ret = avcodec_open2(codecCtx_, codec_, nullptr);
    if (ret < 0) {
        char errBuf[256];
        av_strerror(ret, errBuf, sizeof(errBuf));
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;
        Napi::Error::New(env, std::string("Failed to open codec: ") + errBuf).ThrowAsJavaScriptException();
        return;
    }

    configured_ = true;

    worker_.start([this](CodecJob& job, CodecResult& result) { process(job, result); });
}

void VideoDecoderAsync::process(CodecJob& job, CodecResult& result) {
    int rc = avcodec_send_packet(codecCtx_, job.packet.get());
    if (rc < 0) { result.fail("Decode", rc); return; }
    for (;;) {
        FramePtr frame(av_frame_alloc());
        if (!frame) { result.fail("Frame allocation", AVERROR(ENOMEM)); return; }
        rc = avcodec_receive_frame(codecCtx_, frame.get());
        if (rc == AVERROR(EAGAIN) || rc == AVERROR_EOF) break;
        if (rc < 0) { result.fail("Decode", rc); return; }
        // With frame threading the output usually belongs to an earlier job.
        if (frame->pts == AV_NOPTS_VALUE && job.packet) frame->pts = job.packet->pts;
        result.frames.push_back(std::move(frame));
    }
    if (job.flush()) avcodec_flush_buffers(codecCtx_);
}

void VideoDecoderAsync::Decode(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!configured_) {
        Napi::Error::New(env, "Decoder not configured").ThrowAsJavaScriptException();
        return;
    }

    Napi::Buffer<uint8_t> data = info[0].As<Napi::Buffer<uint8_t>>();
    bool isKeyframe = info[1].As<Napi::Boolean>().Value();
    int64_t timestamp = info[2].As<Napi::Number>().Int64Value();
    int64_t duration = info[3].As<Napi::Number>().Int64Value();

    auto packet = packetCopy(data.Data(), data.Length());
    if (!packet) {
        Napi::Error::New(env, "Packet allocation failed").ThrowAsJavaScriptException();
        return;
    }
    packet->pts = timestamp;
    packet->dts = timestamp;
    packet->duration = duration;
    if (isKeyframe) packet->flags |= AV_PKT_FLAG_KEY;
    worker_.submit({{}, std::move(packet)});
}

Napi::Value VideoDecoderAsync::Flush(const Napi::CallbackInfo& info) {
    if (configured_) worker_.submit({});
    return info.Env().Undefined();
}

void VideoDecoderAsync::Reset(const Napi::CallbackInfo& info) {
    Close(info);
}

void VideoDecoderAsync::Close(const Napi::CallbackInfo& info) {
    worker_.stop();
    // Clean up FFmpeg
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;
    }

    configured_ = false;
}
