#ifndef ASYNC_DECODER_H
#define ASYNC_DECODER_H

#include <napi.h>
#include <queue>
#include <mutex>
#include <condition_variable>
#include <thread>
#include <atomic>
#include "frame.h"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/imgutils.h>
}

// Job to be processed by worker thread
struct DecodeJob {
    std::vector<uint8_t> data;
    bool isKeyframe;
    int64_t timestamp;
    int64_t duration;
    Napi::ThreadSafeFunction flush;
};

class VideoDecoderAsync : public Napi::ObjectWrap<VideoDecoderAsync> {
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports);
    VideoDecoderAsync(const Napi::CallbackInfo& info);
    ~VideoDecoderAsync();

private:
    static Napi::FunctionReference constructor;

    // JavaScript-facing methods
    void Configure(const Napi::CallbackInfo& info);
    void Decode(const Napi::CallbackInfo& info);
    Napi::Value Flush(const Napi::CallbackInfo& info);
    void Reset(const Napi::CallbackInfo& info);
    void Close(const Napi::CallbackInfo& info);

    // Worker thread entry point
    void WorkerThread();

    // Process a single decode job (runs on worker thread)
    void ProcessDecode(DecodeJob& job);
    void ProcessFlush(Napi::ThreadSafeFunction flush);
    int ReceiveFrames();
    void EmitError(int error);

    struct Output {
        DecodedFramePtr frame;
        Napi::ThreadSafeFunction flush;
        int error = 0;
    };
    static void DeliverOutput(Napi::Env env, Napi::Function callback, void*, Output* output);
    bool QueueOutput(Output output);

    // Thread-safe functions for callbacks to JS
    Napi::TypedThreadSafeFunction<void, Output, DeliverOutput> tsfnOutput_;
    Napi::ThreadSafeFunction tsfnError_;

    // Worker thread
    std::thread workerThread_;

    Napi::ThreadSafeFunction tsfnJobDone_;
    int activeJobs_ = 0;
    void JobSubmitted(Napi::Env env);
    void JobFinished(Napi::Env env);
    std::atomic<bool> running_{false};
    std::atomic<bool> configured_{false};

    // Job queue with synchronization
    std::queue<DecodeJob> jobQueue_;
    std::mutex queueMutex_;
    std::condition_variable queueCV_;

    // FFmpeg context (owned/accessed by worker thread after configure)
    AVCodecContext* codecCtx_;
    const AVCodec* codec_;
};

#endif // ASYNC_DECODER_H
