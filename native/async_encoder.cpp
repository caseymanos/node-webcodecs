#include "encoder_restart.h"
#include "async_encoder.h"
#include "frame.h"
#include "color.h"
#include "svc.h"

Napi::Object VideoEncoderAsync::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "VideoEncoderAsync", {
        InstanceMethod("configure", &VideoEncoderAsync::Configure),
        InstanceMethod("encode", &VideoEncoderAsync::Encode),
        InstanceMethod("flush", &VideoEncoderAsync::Flush),
        InstanceMethod("reset", &VideoEncoderAsync::Reset),
        InstanceMethod("close", &VideoEncoderAsync::Close),
    });

    exports.Set("VideoEncoderAsync", func);
    return exports;
}

VideoEncoderAsync::VideoEncoderAsync(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<VideoEncoderAsync>(info)
    , codecCtx_(nullptr)
    , codec_(nullptr)
    , hwType_(HWAccel::Type::None)
    , hwDeviceCtx_(nullptr)
    , hwFramesCtx_(nullptr)
    , hwInputFormat_(AV_PIX_FMT_NONE)
    , avcAnnexB_(true)
    , width_(0)
    , height_(0)
    , bitrateMode_("variable")
    , codecName_("")
    , bitrate_(2000000)
    , alpha_(false)
    , scalabilityMode_("")
    , temporalLayers_(1)
    , latencyMode_("quality") {

    worker_.init(info);
}

VideoEncoderAsync::~VideoEncoderAsync() {
    worker_.stop();
    // Clean up FFmpeg resources

    if (hwFramesCtx_) {
        av_buffer_unref(&hwFramesCtx_);
    }
    if (hwDeviceCtx_) {
        av_buffer_unref(&hwDeviceCtx_);
    }
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
    }
}

void VideoEncoderAsync::configureEncoderOptions(const std::string& encoderName, const std::string& latencyMode) {
    bool isRealtime = (latencyMode == "realtime");

    // Global realtime optimizations
    if (isRealtime) {
        // x264's zero-latency tune parallelizes slices within one frame.
        codecCtx_->thread_count = (encoderName == "libx264" || encoderName == "libvpx-vp9")
            ? std::clamp(height_ / 180, 1, 8) : 1;
        codecCtx_->thread_type = 0;
        codecCtx_->delay = 0;
        codecCtx_->max_b_frames = 0;
        codecCtx_->refs = 1;
    } else {
        // 0 = auto-detect core count; default of 1 leaves multicore encode on the table
        codecCtx_->thread_count = 0;
    }

    if (encoderName == "libx264") {
        if (isRealtime) {
            av_opt_set(codecCtx_->priv_data, "preset", "ultrafast", 0);
            av_opt_set(codecCtx_->priv_data, "tune", "zerolatency", 0);
            av_opt_set(codecCtx_->priv_data, "rc-lookahead", "0", 0);
            av_opt_set(codecCtx_->priv_data, "sync-lookahead", "0", 0);
            av_opt_set(codecCtx_->priv_data, "intra-refresh", "1", 0);
        } else {
            // OPTIMIZATION: Use faster presets for smaller resolutions
            // This maintains quality for large frames while speeding up small ones
            int pixels = width_ * height_;
            const char* preset;
            if (pixels <= 320 * 240) {           // QVGA or smaller
                preset = "ultrafast";
            } else if (pixels <= 640 * 480) {    // VGA or smaller
                preset = "superfast";
            } else if (pixels <= 1280 * 720) {   // 720p or smaller
                preset = "veryfast";
            } else {
                preset = "medium";                // HD and above: quality matters
            }
            av_opt_set(codecCtx_->priv_data, "preset", preset, 0);
        }
    }
    else if (encoderName == "h264_videotoolbox" || encoderName == "hevc_videotoolbox") {
        av_opt_set(codecCtx_->priv_data, "realtime", isRealtime ? "1" : "0", 0);
        av_opt_set(codecCtx_->priv_data, "allow_sw", "1", 0);
    }
    else if (encoderName == "h264_nvenc" || encoderName == "hevc_nvenc") {
        if (isRealtime) {
            av_opt_set(codecCtx_->priv_data, "preset", "p1", 0);
            av_opt_set(codecCtx_->priv_data, "tune", "ll", 0);
            av_opt_set(codecCtx_->priv_data, "zerolatency", "1", 0);
            av_opt_set(codecCtx_->priv_data, "rc-lookahead", "0", 0);
        } else {
            av_opt_set(codecCtx_->priv_data, "preset", "p4", 0);
        }
        av_opt_set(codecCtx_->priv_data, "rc", "cbr", 0);
    }
    else if (encoderName == "h264_qsv" || encoderName == "hevc_qsv") {
        if (isRealtime) {
            av_opt_set(codecCtx_->priv_data, "preset", "veryfast", 0);
            av_opt_set(codecCtx_->priv_data, "low_delay_brc", "1", 0);
            av_opt_set(codecCtx_->priv_data, "look_ahead", "0", 0);
        }
    }
    else if (encoderName == "libvpx" || encoderName == "libvpx-vp9") {
        if (codecCtx_->bit_rate > 0) {
            av_opt_set_int(codecCtx_->priv_data, "crf", 10, 0);
            av_opt_set_int(codecCtx_->priv_data, "b", codecCtx_->bit_rate, 0);
        }
        // libvpx only parallelizes with row-mt and, for VP9, tiles
        av_opt_set_int(codecCtx_->priv_data, "row-mt", 1, 0);
        if (encoderName == "libvpx-vp9" && width_ >= 1280) {
            av_opt_set_int(codecCtx_->priv_data, "tile-columns", 2, 0);
        }
        if (isRealtime) {
            av_opt_set_int(codecCtx_->priv_data, "cpu-used", 8, 0);
            av_opt_set_int(codecCtx_->priv_data, "lag-in-frames", 0, 0);
            av_opt_set(codecCtx_->priv_data, "deadline", "realtime", 0);
        } else {
            av_opt_set_int(codecCtx_->priv_data, "cpu-used", 4, 0);
        }
    }
    else if (encoderName == "libx265") {
        if (isRealtime) {
            av_opt_set(codecCtx_->priv_data, "preset", "ultrafast", 0);
            av_opt_set(codecCtx_->priv_data, "tune", "zerolatency", 0);
        } else {
            // OPTIMIZATION: Use faster presets for smaller resolutions
            int pixels = width_ * height_;
            const char* preset;
            if (pixels <= 640 * 480) {
                preset = "ultrafast";
            } else if (pixels <= 1280 * 720) {
                preset = "veryfast";
            } else {
                preset = "medium";
            }
            av_opt_set(codecCtx_->priv_data, "preset", preset, 0);
        }
    }
    else if (encoderName == "libaom-av1" || encoderName == "libsvtav1") {
        if (isRealtime) {
            av_opt_set_int(codecCtx_->priv_data, "cpu-used", 10, 0);
            av_opt_set_int(codecCtx_->priv_data, "lag-in-frames", 0, 0);
            av_opt_set(codecCtx_->priv_data, "usage", "realtime", 0);
        } else {
            av_opt_set_int(codecCtx_->priv_data, "cpu-used", 6, 0);
        }
    }
}

void VideoEncoderAsync::Configure(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!info[0].IsObject()) {
        Napi::TypeError::New(env, "Config must be an object").ThrowAsJavaScriptException();
        return;
    }

    Napi::Object config = info[0].As<Napi::Object>();
    std::string codecName = config.Get("codec").As<Napi::String>().Utf8Value();

    width_ = config.Get("width").As<Napi::Number>().Int32Value();
    height_ = config.Get("height").As<Napi::Number>().Int32Value();

    // Parse hardware acceleration preference
    HWAccel::Preference hwPref = HWAccel::Preference::NoPreference;
    if (config.Has("hardwareAcceleration")) {
        std::string pref = config.Get("hardwareAcceleration").As<Napi::String>().Utf8Value();
        hwPref = HWAccel::parsePreference(pref);
    }

    // Select encoder
    HWAccel::EncoderInfo encInfo = HWAccel::selectEncoder(codecName, hwPref, width_, height_);

    if (!encInfo.codec) {
        codec_ = avcodec_find_encoder_by_name(codecName.c_str());
        if (!codec_) {
            Napi::Error::New(env, "No suitable encoder found for: " + codecName)
                .ThrowAsJavaScriptException();
            return;
        }
        hwType_ = HWAccel::Type::None;
        hwInputFormat_ = AV_PIX_FMT_YUV420P;
    } else {
        codec_ = encInfo.codec;
        hwType_ = encInfo.hwType;
        hwInputFormat_ = encInfo.inputFormat;
    }

    codecCtx_ = avcodec_alloc_context3(codec_);
    if (!codecCtx_) {
        Napi::Error::New(env, "Failed to allocate codec context").ThrowAsJavaScriptException();
        return;
    }

    codecCtx_->width = width_;
    codecCtx_->height = height_;
    codecCtx_->time_base = { 1, 1000000 };
    codecName_ = codec_->name;

    // Bitrate
    if (config.Has("bitrate")) {
        bitrate_ = config.Get("bitrate").As<Napi::Number>().Int64Value();
    } else {
        bitrate_ = 2000000;
    }

    // Bitrate mode
    if (config.Has("bitrateMode")) {
        bitrateMode_ = config.Get("bitrateMode").As<Napi::String>().Utf8Value();
    } else {
        bitrateMode_ = "variable";
    }

    // Configure rate control
    if (bitrateMode_ == "constant") {
        codecCtx_->bit_rate = bitrate_;
        codecCtx_->rc_min_rate = bitrate_;
        codecCtx_->rc_max_rate = bitrate_;
        codecCtx_->rc_buffer_size = static_cast<int>(bitrate_);

        if (codecName_.find("libx264") != std::string::npos) {
            av_opt_set(codecCtx_->priv_data, "nal-hrd", "cbr", 0);
        } else if (codecName_.find("libvpx") != std::string::npos) {
            av_opt_set_int(codecCtx_->priv_data, "minrate", bitrate_, 0);
            av_opt_set_int(codecCtx_->priv_data, "maxrate", bitrate_, 0);
        }
    } else if (bitrateMode_ == "quantizer") {
        codecCtx_->bit_rate = 0;
        codecCtx_->rc_max_rate = 0;

        if (codecName_.find("libx264") != std::string::npos ||
            codecName_.find("libx265") != std::string::npos) {
            av_opt_set_int(codecCtx_->priv_data, "crf", 23, 0);
        } else if (codecName_.find("libvpx") != std::string::npos) {
            av_opt_set_int(codecCtx_->priv_data, "crf", 30, 0);
            codecCtx_->qmin = 0;
            codecCtx_->qmax = 63;
        } else if (codecName_.find("av1") != std::string::npos) {
            av_opt_set_int(codecCtx_->priv_data, "crf", 30, 0);
        }
    } else {
        codecCtx_->bit_rate = bitrate_;
    }

    // Framerate
    int fps = 30;
    if (config.Has("framerate")) {
        fps = config.Get("framerate").As<Napi::Number>().Int32Value();
    }
    codecCtx_->gop_size = fps;
    codecCtx_->framerate = { fps, 1 };
    codecCtx_->max_b_frames = 0;

    // Alpha
    if (config.Has("alpha") && config.Get("alpha").IsString()) {
        std::string alphaMode = config.Get("alpha").As<Napi::String>().Utf8Value();
        alpha_ = (alphaMode == "keep");
    }

    // Pixel format
    if (hwType_ != HWAccel::Type::None && hwInputFormat_ != AV_PIX_FMT_NONE) {
        codecCtx_->pix_fmt = hwInputFormat_;
    } else if (alpha_ && (codecName_.find("libvpx") != std::string::npos)) {
        codecCtx_->pix_fmt = AV_PIX_FMT_YUVA420P;
    } else {
        codecCtx_->pix_fmt = AV_PIX_FMT_YUV420P;
    }

    // Color space
    if (config.Has("colorSpace") && config.Get("colorSpace").IsObject()) {
        Napi::Object cs = config.Get("colorSpace").As<Napi::Object>();

        if (cs.Has("primaries") && cs.Get("primaries").IsString()) {
            codecCtx_->color_primaries = ColorSpace::parsePrimaries(
                cs.Get("primaries").As<Napi::String>().Utf8Value());
        }
        if (cs.Has("transfer") && cs.Get("transfer").IsString()) {
            codecCtx_->color_trc = ColorSpace::parseTransfer(
                cs.Get("transfer").As<Napi::String>().Utf8Value());
        }
        if (cs.Has("matrix") && cs.Get("matrix").IsString()) {
            codecCtx_->colorspace = ColorSpace::parseMatrix(
                cs.Get("matrix").As<Napi::String>().Utf8Value());
        }
        if (cs.Has("fullRange") && cs.Get("fullRange").IsBoolean()) {
            codecCtx_->color_range = cs.Get("fullRange").As<Napi::Boolean>().Value()
                ? AVCOL_RANGE_JPEG : AVCOL_RANGE_MPEG;
        }
    }

    // Hardware device context
    if (hwType_ != HWAccel::Type::None) {
        hwDeviceCtx_ = HWAccel::createHWDeviceContext(hwType_);
        if (hwDeviceCtx_) {
            codecCtx_->hw_device_ctx = av_buffer_ref(hwDeviceCtx_);
        }

        if (encInfo.requiresHWFrames && hwDeviceCtx_) {
            hwFramesCtx_ = av_hwframe_ctx_alloc(hwDeviceCtx_);
            if (hwFramesCtx_) {
                AVHWFramesContext* framesCtx = (AVHWFramesContext*)hwFramesCtx_->data;
                framesCtx->format = hwInputFormat_;
                framesCtx->sw_format = AV_PIX_FMT_NV12;
                framesCtx->width = width_;
                framesCtx->height = height_;
                framesCtx->initial_pool_size = 20;

                if (av_hwframe_ctx_init(hwFramesCtx_) >= 0) {
                    codecCtx_->hw_frames_ctx = av_buffer_ref(hwFramesCtx_);
                }
            }
        }
    }

    // Profile for H.264
    std::string encoderName = codec_->name;
    if (encoderName == "libx264" && config.Has("profile")) {
        int profile = config.Get("profile").As<Napi::Number>().Int32Value();
        switch (profile) {
            case 66: av_opt_set(codecCtx_->priv_data, "profile", "baseline", 0); break;
            case 77: av_opt_set(codecCtx_->priv_data, "profile", "main", 0); break;
            case 100: av_opt_set(codecCtx_->priv_data, "profile", "high", 0); break;
            default: av_opt_set(codecCtx_->priv_data, "profile", "main", 0); break;
        }
    }

    // AVC format
    if (config.Has("avcFormat")) {
        std::string format = config.Get("avcFormat").As<Napi::String>().Utf8Value();
        avcAnnexB_ = (format == "annexb");
    }

    // Latency mode
    if (config.Has("latencyMode")) {
        latencyMode_ = config.Get("latencyMode").As<Napi::String>().Utf8Value();
    }
    configureEncoderOptions(encoderName, latencyMode_);

    // Scalability mode (SVC)
    if (config.Has("scalabilityMode") && config.Get("scalabilityMode").IsString()) {
        std::string svcMode = config.Get("scalabilityMode").As<Napi::String>().Utf8Value();

        if (!isScalabilityModeSupported(svcMode)) {
            Napi::Error::New(env, "Unsupported scalabilityMode: " + svcMode)
                .ThrowAsJavaScriptException();
            return;
        }

        ScalabilityConfig svcConfig = parseScalabilityMode(svcMode);

        if (svcConfig.temporalLayers > 1) {
            temporalLayers_ = svcConfig.temporalLayers;

            if (encoderName.find("libvpx") != std::string::npos) {
                av_opt_set(codecCtx_->priv_data, "lag-in-frames", "0", 0);
                av_opt_set(codecCtx_->priv_data, "error-resilient", "1", 0);
                av_opt_set_int(codecCtx_->priv_data, "auto-alt-ref", 0, 0);

                char tsParams[256];
                int layers = svcConfig.temporalLayers;

                if (layers == 2) {
                    int br0 = static_cast<int>(bitrate_ * 0.6 / 1000);
                    int br1 = static_cast<int>(bitrate_ / 1000);
                    snprintf(tsParams, sizeof(tsParams),
                        "ts_number_layers=2:ts_target_bitrate=%d,%d:ts_rate_decimator=2,1:ts_periodicity=2:ts_layer_id=0,1",
                        br0, br1);
                } else if (layers == 3) {
                    int br0 = static_cast<int>(bitrate_ * 0.25 / 1000);
                    int br1 = static_cast<int>(bitrate_ * 0.5 / 1000);
                    int br2 = static_cast<int>(bitrate_ / 1000);
                    snprintf(tsParams, sizeof(tsParams),
                        "ts_number_layers=3:ts_target_bitrate=%d,%d,%d:ts_rate_decimator=4,2,1:ts_periodicity=4:ts_layer_id=0,2,1,2",
                        br0, br1, br2);
                }

                av_opt_set(codecCtx_->priv_data, "ts-parameters", tsParams, 0);
            }
            else if (encoderName.find("libaom") != std::string::npos ||
                     encoderName.find("av1") != std::string::npos) {
                av_opt_set(codecCtx_->priv_data, "lag-in-frames", "0", 0);
                av_opt_set(codecCtx_->priv_data, "usage", "realtime", 0);
            }
            else if (encoderName.find("libsvtav1") != std::string::npos) {
                char hierLevels[8];
                snprintf(hierLevels, sizeof(hierLevels), "%d", svcConfig.temporalLayers - 1);
                av_opt_set(codecCtx_->priv_data, "hierarchical-levels", hierLevels, 0);
            }
        }

        scalabilityMode_ = svcMode;
    }

    // Alpha with libvpx
    if (alpha_ && codecName_.find("libvpx") != std::string::npos) {
        av_opt_set_int(codecCtx_->priv_data, "auto-alt-ref", 0, 0);
    }

    // Open codec
    int ret = avcodec_open2(codecCtx_, codec_, nullptr);
    if (ret < 0) {
        char errBuf[256];
        av_strerror(ret, errBuf, sizeof(errBuf));
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;

        // Try software fallback if HW failed
        if (hwType_ != HWAccel::Type::None && hwPref != HWAccel::Preference::PreferHardware) {
            if (hwDeviceCtx_) {
                av_buffer_unref(&hwDeviceCtx_);
                hwDeviceCtx_ = nullptr;
            }
            if (hwFramesCtx_) {
                av_buffer_unref(&hwFramesCtx_);
                hwFramesCtx_ = nullptr;
            }

            HWAccel::EncoderInfo swInfo = HWAccel::selectEncoder(codecName, HWAccel::Preference::PreferSoftware, width_, height_);
            if (swInfo.codec) {
                codec_ = swInfo.codec;
                hwType_ = HWAccel::Type::None;
                hwInputFormat_ = swInfo.inputFormat;

                codecCtx_ = avcodec_alloc_context3(codec_);
                codecCtx_->width = width_;
                codecCtx_->height = height_;
                codecCtx_->time_base = { 1, 1000000 };
                codecCtx_->bit_rate = bitrate_;
                codecCtx_->gop_size = fps;
                codecCtx_->framerate = { fps, 1 };
                codecCtx_->max_b_frames = 0;
                codecCtx_->pix_fmt = AV_PIX_FMT_YUV420P;

                configureEncoderOptions(codec_->name, latencyMode_);

                ret = avcodec_open2(codecCtx_, codec_, nullptr);
                if (ret < 0) {
                    av_strerror(ret, errBuf, sizeof(errBuf));
                    avcodec_free_context(&codecCtx_);
                    codecCtx_ = nullptr;
                    Napi::Error::New(env, std::string("Failed to open codec: ") + errBuf).ThrowAsJavaScriptException();
                    return;
                }
            } else {
                Napi::Error::New(env, std::string("Failed to open codec: ") + errBuf).ThrowAsJavaScriptException();
                return;
            }
        } else {
            Napi::Error::New(env, std::string("Failed to open codec: ") + errBuf).ThrowAsJavaScriptException();
            return;
        }
    }

    configured_ = true;

    worker_.start([this](CodecJob& job, CodecResult& result) { process(job, result); });
}

void VideoEncoderAsync::process(CodecJob& job, CodecResult& result) {
    // A realtime codec with no delayed output needs no EOF/reset cycle.
    if (job.flush() && delayed_ == 0) return;
    if (job.frame) {
        if (drained_) {
            int rc = restartEncoder(codecCtx_, codec_);
            if (rc < 0) { result.fail("Encoder restart", rc); return; }
            drained_ = false;
        }
        auto target = codecCtx_->pix_fmt;
        if (target == AV_PIX_FMT_VAAPI || target == AV_PIX_FMT_NONE) target = AV_PIX_FMT_YUV420P;
        auto* src = job.frame.get();
        if (src->format != target || src->width != width_ || src->height != height_) {
            FramePtr out(av_frame_alloc());
            if (!out) { result.fail("Frame allocation", AVERROR(ENOMEM)); return; }
            out->format = target;
            out->width = width_;
            out->height = height_;
            int rc = av_frame_get_buffer(out.get(), 0);
            if (rc >= 0) rc = scaler_.run(out.get(), src);
            if (rc < 0) { result.fail("Frame conversion", rc); return; }
            out->pts = src->pts;
            out->pict_type = src->pict_type;
            job.frame = std::move(out);
        }
    }
    int rc = avcodec_send_frame(codecCtx_, job.frame.get());
    if (rc < 0) { result.fail("Encode", rc); return; }
    if (job.frame) ++delayed_;
    for (;;) {
        Packet packet(av_packet_alloc());
        if (!packet) { result.fail("Packet allocation", AVERROR(ENOMEM)); return; }
        rc = avcodec_receive_packet(codecCtx_, packet.get());
        if (rc == AVERROR(EAGAIN) || rc == AVERROR_EOF) break;
        if (rc < 0) { result.fail("Encode", rc); return; }
        if ((packet->flags & AV_PKT_FLAG_KEY) && codecCtx_->extradata_size > 0) {
            result.extra.assign(codecCtx_->extradata, codecCtx_->extradata + codecCtx_->extradata_size);
        }
        result.packets.push_back(std::move(packet));
        --delayed_;
    }
    if (job.flush()) {
        delayed_ = 0;
        // A drained x264 lookahead worker cannot resume even on builds
        // advertising flush support. Reopen lazily for the next input.
        drained_ = true;
    }
}

void VideoEncoderAsync::Encode(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!configured_) {
        Napi::Error::New(env, "Encoder not configured").ThrowAsJavaScriptException();
        return;
    }

    // Get native frame
    VideoFrameNative* frameWrapper = Napi::ObjectWrap<VideoFrameNative>::Unwrap(info[0].As<Napi::Object>());
    AVFrame* srcFrame = frameWrapper->GetFrame();

    if (!srcFrame) {
        Napi::Error::New(env, "Invalid frame").ThrowAsJavaScriptException();
        return;
    }

    int64_t timestamp = info[1].As<Napi::Number>().Int64Value();
    bool forceKeyframe = info[2].As<Napi::Boolean>().Value();

    // Clone frame for async processing
    AVFrame* frameCopy = av_frame_clone(srcFrame);
    if (!frameCopy) {
        Napi::Error::New(env, "Failed to clone frame").ThrowAsJavaScriptException();
        return;
    }

    frameCopy->pts = timestamp;
    frameCopy->pict_type = forceKeyframe ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
    worker_.submit({FramePtr(frameCopy), {}});
}

Napi::Value VideoEncoderAsync::Flush(const Napi::CallbackInfo& info) {
    if (configured_) worker_.submit({});
    return info.Env().Undefined();
}

void VideoEncoderAsync::Reset(const Napi::CallbackInfo& info) {
    Close(info);
}

void VideoEncoderAsync::Close(const Napi::CallbackInfo& info) {
    worker_.stop();
    // Clean up FFmpeg
    scaler_.reset();
    if (hwFramesCtx_) {
        av_buffer_unref(&hwFramesCtx_);
        hwFramesCtx_ = nullptr;
    }

    if (hwDeviceCtx_) {
        av_buffer_unref(&hwDeviceCtx_);
        hwDeviceCtx_ = nullptr;
    }

    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;
    }

    configured_ = false;
}
