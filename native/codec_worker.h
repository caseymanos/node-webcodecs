#pragma once
#include "packet.h"
#include "frame.h"
#include <condition_variable>
#include <functional>
#include <mutex>
#include <queue>
#include <thread>
#include <vector>

struct FrameDeleter {
    void operator()(AVFrame* f) const { av_frame_free(&f); }
};
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;

// An empty job is a drain barrier. Only the codec thread touches FFmpeg.
struct CodecJob {
    FramePtr frame;
    Packet packet;
    bool flush() const { return !frame && !packet; }
};

struct CodecResult {
    std::vector<FramePtr> frames;
    std::vector<Packet> packets;
    std::vector<uint8_t> extra;
    std::string error;
    bool flush = false;

    void fail(const char* operation, int rc) {
        char message[AV_ERROR_MAX_STRING_SIZE];
        av_strerror(rc, message, sizeof(message));
        error = std::string(operation) + ": " + message;
    }
};

// One FIFO for output, errors, dequeue and flush. Each submitted job causes
// one wake-up on the JS thread. Late events own their payload, never a raw
// pointer to the codec. Only the JS thread touches the JS reference.
class CodecWorker {
    struct Channel {
        napi_ref owner = nullptr;
        napi_threadsafe_function fn = nullptr;
        size_t pending = 0;
        // The 1.3 native entry points took two arguments and flush(callback).
        // Only the JS thread owns references, even during shutdown.
        bool legacy = false;
        std::queue<napi_ref> flushCallbacks;
    };
    Channel* channel_ = nullptr;
    napi_env env_ = nullptr;
    std::thread worker_;
    std::mutex mutex_;
    std::condition_variable wake_;
    bool stopped_ = false;
    std::queue<CodecJob> jobs_;

    static void cleanup(void* self) {
        static_cast<CodecWorker*>(self)->stop(true);
    }

    static void deliver(napi_env raw, napi_value, void* context, void* data) {
        std::unique_ptr<CodecResult> batch(static_cast<CodecResult*>(data));
        auto* c = static_cast<Channel*>(context);
        if (!raw || !c->owner) return;
        // During worker.terminate(), JS calls may return napi_pending_exception
        // without a JS exception object. Use the status-returning C API for
        // calls into JS, so no C++ exception can escape into libuv.
        napi_value owner, output, receiver;
        if (napi_get_reference_value(raw, c->owner, &owner) != napi_ok || !owner ||
            napi_get_named_property(raw, owner, "output", &output) != napi_ok ||
            napi_get_undefined(raw, &receiver) != napi_ok) return;

        for (auto& f : batch->frames) {
            napi_value args[3];
            if (napi_create_int64(raw, f->pts, &args[1]) != napi_ok ||
                napi_create_int64(raw, NWC_FRAME_DURATION(f), &args[2]) != napi_ok ||
                !VideoFrameNative::Take(raw, f.get(), &args[0])) return;
            f.release();
            if (napi_call_function(raw, receiver, output, 3, args, nullptr) != napi_ok || !c->owner) return;
        }
        for (auto& p : batch->packets) {
            napi_value args[6];
            args[4] = args[5] = receiver;
            bool key = (p->flags & AV_PKT_FLAG_KEY) != 0;
            if (key && !batch->extra.empty() &&
                napi_create_buffer_copy(raw, batch->extra.size(), batch->extra.data(), nullptr, &args[4]) != napi_ok)
                return;
            if (napi_create_buffer_copy(raw, p->size, p->data, nullptr, &args[0]) != napi_ok ||
                napi_get_boolean(raw, key, &args[1]) != napi_ok ||
                napi_create_int64(raw, p->pts, &args[2]) != napi_ok ||
                napi_create_int64(raw, p->duration, &args[3]) != napi_ok ||
                napi_call_function(raw, receiver, output, 6, args, nullptr) != napi_ok || !c->owner) return;
        }
        napi_value callback, arg;
        if (!batch->error.empty()) {
            if (napi_get_named_property(raw, owner, "error", &callback) != napi_ok ||
                napi_create_string_utf8(raw, batch->error.c_str(), NAPI_AUTO_LENGTH, &arg) != napi_ok ||
                napi_call_function(raw, receiver, callback, 1, &arg, nullptr) != napi_ok || !c->owner) return;
        }
        if (--c->pending == 0) {
            napi_unref_threadsafe_function(raw, c->fn);
            napi_reference_unref(raw, c->owner, nullptr);
        }
        if (c->legacy) {
            if (!batch->flush || c->flushCallbacks.empty()) return;
            auto ref = c->flushCallbacks.front();
            c->flushCallbacks.pop();
            auto status = napi_get_reference_value(raw, ref, &callback);
            napi_delete_reference(raw, ref);
            if (status == napi_ok && callback && napi_get_null(raw, &arg) == napi_ok)
                napi_call_function(raw, receiver, callback, 1, &arg, nullptr);
            return;
        }
        if (napi_get_named_property(raw, owner, "complete", &callback) == napi_ok &&
            napi_get_boolean(raw, batch->flush, &arg) == napi_ok)
            napi_call_function(raw, receiver, callback, 1, &arg, nullptr);
    }

public:
    ~CodecWorker() { stop(); }

    void init(const Napi::CallbackInfo& info) {
        auto env = info.Env();
        if (info.Length() < 2 || !info[0].IsFunction() || !info[1].IsFunction() ||
            (info.Length() >= 3 && !info[2].IsFunction())) {
            Napi::TypeError::New(env, "Expected output, error and optional completion callbacks").ThrowAsJavaScriptException();
            return;
        }
        // Keep callbacks on the JS object. A native strong reference to the
        // bound JS owner would prevent collection of idle codecs.
        auto owner = info.This().As<Napi::Object>();
        owner.Set("output", info[0]);
        owner.Set("error", info[1]);
        auto c = std::make_unique<Channel>();
        c->legacy = info.Length() == 2;
        if (!c->legacy) owner.Set("complete", info[2]);
        env_ = env;
        auto name = Napi::String::New(env, "WebCodecsCompletion");
        auto rc = napi_create_threadsafe_function(env, nullptr, nullptr, name, 0, 1,
            c.get(), [](napi_env, void* p, void*) { delete static_cast<Channel*>(p); },
            c.get(), deliver, &c->fn);
        if (rc != napi_ok) {
            Napi::Error::New(env, "Cannot initialize callback queue").ThrowAsJavaScriptException();
            return;
        }
        channel_ = c.release();
        napi_create_reference(env, owner, 0, &channel_->owner);
        napi_unref_threadsafe_function(env, channel_->fn);
        // Registered after the TSFN so teardown joins the producer first.
        napi_add_env_cleanup_hook(env, cleanup, this);
    }

    void start(std::function<void(CodecJob&, CodecResult&)> process) {
        worker_ = std::thread([this, process] {
            for (;;) {
                CodecJob job;
                {
                    std::unique_lock<std::mutex> lock(mutex_);
                    wake_.wait(lock, [this]{ return stopped_ || !jobs_.empty(); });
                    if (stopped_) return;
                    job = std::move(jobs_.front());
                    jobs_.pop();
                }
                auto result = std::make_unique<CodecResult>();
                result->flush = job.flush();
                process(job, *result);
                auto* payload = result.release();
                if (napi_call_threadsafe_function(channel_->fn, payload, napi_tsfn_nonblocking) != napi_ok) {
                    delete payload;
                    return;
                }
            }
        });
    }

    void submit(CodecJob job) {
        if (channel_->pending++ == 0) {
            napi_reference_ref(env_, channel_->owner, nullptr);
            napi_ref_threadsafe_function(env_, channel_->fn);
        }
        {
            std::lock_guard<std::mutex> lock(mutex_);
            jobs_.push(std::move(job));
        }
        wake_.notify_one();
    }

    void flush(const Napi::CallbackInfo& info, bool configured) {
        auto env = info.Env();
        if (!configured || !channel_) {
            if (info[0].IsFunction()) info[0].As<Napi::Function>().Call({env.Null()});
            return;
        }
        if (channel_->legacy) {
            if (!info[0].IsFunction()) {
                Napi::TypeError::New(env, "Expected a flush callback").ThrowAsJavaScriptException();
                return;
            }
            napi_ref ref;
            if (napi_create_reference(env, info[0], 1, &ref) != napi_ok) {
                Napi::Error::New(env, "Failed to retain flush callback").ThrowAsJavaScriptException();
                return;
            }
            channel_->flushCallbacks.push(ref);
        }
        submit({});
    }

    void stop(bool teardown = false) {
        if (!channel_) return;
        if (!teardown) napi_remove_env_cleanup_hook(env_, cleanup, this);
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopped_ = true;
        }
        wake_.notify_one();
        if (worker_.joinable()) worker_.join();
        while (!jobs_.empty()) jobs_.pop();
        while (!channel_->flushCallbacks.empty()) {
            napi_delete_reference(env_, channel_->flushCallbacks.front());
            channel_->flushCallbacks.pop();
        }
        napi_delete_reference(env_, channel_->owner);
        channel_->owner = nullptr;
        napi_release_threadsafe_function(channel_->fn, napi_tsfn_release);
        channel_ = nullptr;
    }
};
