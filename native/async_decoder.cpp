#include "async_decoder.h"
#include "env_state.h"
#include <utility>

Napi::FunctionReference VideoDecoderAsync::constructor;

Napi::Object VideoDecoderAsync::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "VideoDecoderAsync", {
        InstanceMethod("configure", &VideoDecoderAsync::Configure),
        InstanceMethod("decode", &VideoDecoderAsync::Decode),
        InstanceMethod("flush", &VideoDecoderAsync::Flush),
        InstanceMethod("reset", &VideoDecoderAsync::Reset),
        InstanceMethod("close", &VideoDecoderAsync::Close),
    });

    constructor = Napi::Persistent(func);
    constructor.SuppressDestruct();

    exports.Set("VideoDecoderAsync", func);
    return exports;
}

VideoDecoderAsync::VideoDecoderAsync(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<VideoDecoderAsync>(info)
    , codecCtx_(nullptr)
    , codec_(nullptr) {

    Napi::Env env = info.Env();

    if (info.Length() < 2) {
        Napi::TypeError::New(env, "Expected 2 callbacks").ThrowAsJavaScriptException();
        return;
    }

    // Create thread-safe functions for callbacks
    tsfnOutput_ = decltype(tsfnOutput_)::New(
        env,
        info[0].As<Napi::Function>(),
        "VideoDecoderAsyncOutput",
        0,  // Unlimited queue
        1   // 1 initial thread
    );

    tsfnError_ = Napi::ThreadSafeFunction::New(
        env,
        info[1].As<Napi::Function>(),
        "VideoDecoderAsyncError",
        0,
        1
    );

    // Don't hold the event loop open when idle; a pending flush() holds it
    // via its own completion callback, so awaited work still completes
    tsfnOutput_.Unref(env);
    tsfnError_.Unref(env);

    // Fires on the JS thread after the worker finishes each job, so the
    // in-flight ref count and event-loop ref are only touched on one thread
    tsfnJobDone_ = Napi::ThreadSafeFunction::New(
        env,
        Napi::Function::New(env, [](const Napi::CallbackInfo&) {}),
        "VideoDecoderAsyncJobDone",
        0,
        1
    );
    tsfnJobDone_.Unref(env);
}

// Hold the event loop open while jobs are in flight (JS thread only)
void VideoDecoderAsync::JobSubmitted(Napi::Env env) {
    if (activeJobs_++ == 0) {
        tsfnOutput_.Ref(env);
        // pin the wrapper so queued job-done callbacks (which capture this)
        // can never outlive the instance
        Ref();
    }
}

void VideoDecoderAsync::JobFinished(Napi::Env env) {
    if (activeJobs_ > 0 && --activeJobs_ == 0) {
        tsfnOutput_.Unref(env);
        Unref();
    }
}

VideoDecoderAsync::~VideoDecoderAsync() {
    // Signal worker to stop
    running_ = false;
    queueCV_.notify_all();

    // Wait for worker thread to finish
    if (workerThread_.joinable()) {
        workerThread_.join();
    }

    // Clean up FFmpeg resources
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
    }

    // Release thread-safe functions unless env teardown already finalized them
    if (!nwc_env_teardown.load()) {
        while (!jobQueue_.empty()) {
            auto flush = jobQueue_.front().flush;
            if (flush) flush.Release();
            jobQueue_.pop();
        }
        if (tsfnOutput_) tsfnOutput_.Release();
        if (tsfnError_) tsfnError_.Release();
        if (tsfnJobDone_) tsfnJobDone_.Release();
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

    // Start worker thread
    running_ = true;
    workerThread_ = std::thread(&VideoDecoderAsync::WorkerThread, this);
}

void VideoDecoderAsync::WorkerThread() {
    while (running_) {
        DecodeJob job;

        {
            std::unique_lock<std::mutex> lock(queueMutex_);
            queueCV_.wait(lock, [this] {
                return !jobQueue_.empty() || !running_;
            });

            if (!running_) {
                break;
            }

            if (jobQueue_.empty()) {
                continue;
            }

            job = std::move(jobQueue_.front());
            jobQueue_.pop();
        }

        if (job.flush) {
            ProcessFlush(std::exchange(job.flush, {}));
        } else {
            ProcessDecode(job);
        }

        if (!running_) break;
        tsfnJobDone_.NonBlockingCall([this](Napi::Env env, Napi::Function) {
            JobFinished(env);
        });
    }
}

void VideoDecoderAsync::ProcessDecode(DecodeJob& job) {
    if (!codecCtx_) {
        return;
    }

    AVPacket* packet = av_packet_alloc();
    if (!packet) {
        EmitError(AVERROR(ENOMEM));
        return;
    }
    packet->data = job.data.data();
    packet->size = static_cast<int>(job.data.size());
    packet->pts = job.timestamp;
    packet->dts = job.timestamp;
    packet->duration = job.duration;
    if (job.isKeyframe) packet->flags |= AV_PKT_FLAG_KEY;

    int ret = avcodec_send_packet(codecCtx_, packet);
    av_packet_free(&packet);
    if (ret >= 0) {
        ret = ReceiveFrames();
        if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF || ret == AVERROR_EXIT) return;
    }
    if (ret < 0) EmitError(ret);
}

int VideoDecoderAsync::ReceiveFrames() {
    for (;;) {
        DecodedFramePtr frame(av_frame_alloc());
        if (!frame) return AVERROR(ENOMEM);
        int ret = avcodec_receive_frame(codecCtx_, frame.get());
        if (ret < 0) return ret;
        if (!QueueOutput({std::move(frame), {}})) return AVERROR_EXIT;
    }
}

void VideoDecoderAsync::EmitError(int error) {
    char errBuf[256];
    av_strerror(error, errBuf, sizeof(errBuf));
    tsfnError_.NonBlockingCall([message = std::string("Decode error: ") + errBuf](
                                   Napi::Env env, Napi::Function callback) {
        callback.Call({ Napi::String::New(env, message) });
    });
}

bool VideoDecoderAsync::QueueOutput(Output output) {
    auto pending = std::make_unique<Output>(std::move(output));
    if (tsfnOutput_.NonBlockingCall(pending.get()) != napi_ok) {
        running_ = false;
        return false;
    }
    pending.release();
    return true;
}

void VideoDecoderAsync::DeliverOutput(Napi::Env env, Napi::Function callback, void*, Output* output) {
    // The typed dispatch is invoked even when Node drops a queued event at
    // teardown. Own it before testing env so the frame is always released.
    std::unique_ptr<Output> pending(output);
    if (env == nullptr) return;
    if (pending->frame) {
        VideoFrameNative::EmitDecoded(env, callback, std::move(pending->frame));
        return;
    }

    auto flush = pending->flush;
    int error = pending->error;
    flush.NonBlockingCall([error](Napi::Env env, Napi::Function done) {
        if (error < 0) {
            char errBuf[256];
            av_strerror(error, errBuf, sizeof(errBuf));
            done.Call({ Napi::Error::New(env, errBuf).Value() });
        } else {
            done.Call({ env.Null() });
        }
    });
    flush.Release();
}

void VideoDecoderAsync::ProcessFlush(Napi::ThreadSafeFunction flush) {
    int ret = AVERROR_EOF;
    if (codecCtx_) {
        ret = avcodec_send_packet(codecCtx_, nullptr);
        if (ret >= 0) ret = ReceiveFrames();
        // Drain puts the codec in EOF state. Allow new input after flush.
        avcodec_flush_buffers(codecCtx_);
    }

    // A marker in the output FIFO runs after every drained frame callback.
    // Its separate flush TSFN stays referenced until that marker is delivered.
    // When receive returns EXIT, the output queue is already closing.
    if (ret != AVERROR_EXIT) {
        QueueOutput({{}, flush, ret == AVERROR_EOF || ret == AVERROR(EAGAIN) ? 0 : ret});
    }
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

    // Copy data for async processing
    DecodeJob job;
    job.data.assign(data.Data(), data.Data() + data.Length());
    job.isKeyframe = isKeyframe;
    job.timestamp = timestamp;
    job.duration = duration;

    {
        std::lock_guard<std::mutex> lock(queueMutex_);
        jobQueue_.push(std::move(job));
    }
    queueCV_.notify_one();
    JobSubmitted(env);
}

Napi::Value VideoDecoderAsync::Flush(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!configured_) {
        Napi::Function callback = info[0].As<Napi::Function>();
        callback.Call({ env.Null() });
        return env.Undefined();
    }

    // Each job owns its own completion callback until it reaches the output FIFO.
    DecodeJob job{};
    job.flush = Napi::ThreadSafeFunction::New(
        env, info[0].As<Napi::Function>(), "VideoDecoderAsyncFlush", 0, 1);
    {
        std::lock_guard<std::mutex> lock(queueMutex_);
        jobQueue_.push(std::move(job));
    }
    queueCV_.notify_one();
    JobSubmitted(env);

    return env.Undefined();
}

void VideoDecoderAsync::Reset(const Napi::CallbackInfo& info) {
    // Clear queue
    {
        std::lock_guard<std::mutex> lock(queueMutex_);
        while (!jobQueue_.empty()) {
            auto flush = jobQueue_.front().flush;
            if (flush) flush.Release();
            jobQueue_.pop();
        }
    }

    if (codecCtx_) {
        avcodec_flush_buffers(codecCtx_);
    }
}

void VideoDecoderAsync::Close(const Napi::CallbackInfo& info) {
    // Stop worker thread
    running_ = false;
    queueCV_.notify_all();

    if (workerThread_.joinable()) {
        workerThread_.join();
    }

    // Clear queue
    {
        std::lock_guard<std::mutex> lock(queueMutex_);
        while (!jobQueue_.empty()) {
            auto flush = jobQueue_.front().flush;
            if (flush) flush.Release();
            jobQueue_.pop();
        }
    }

    // Clean up FFmpeg
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;
    }

    // Worker is joined, so no more calls are queued; release now and null the
    // handles so the destructor doesn't touch already-finalized functions
    if (tsfnOutput_) { tsfnOutput_.Release(); tsfnOutput_ = decltype(tsfnOutput_)(); }
    if (tsfnError_) { tsfnError_.Release(); tsfnError_ = Napi::ThreadSafeFunction(); }
    if (tsfnJobDone_) { tsfnJobDone_.Release(); tsfnJobDone_ = Napi::ThreadSafeFunction(); }
    if (activeJobs_ > 0) {
        activeJobs_ = 0;
        Unref();  // balance the in-flight pin; queued JobFinished sees 0 and skips
    }

    configured_ = false;
}
