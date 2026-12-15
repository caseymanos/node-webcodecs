#pragma once
#include "scaler.h"
#include <memory>

// The JS thread owns these. Each worker_threads isolate needs its own
// constructors and scratch buffers.
struct EnvState {
    Napi::FunctionReference frameConstructor, audioConstructor;
    Scaler resize, convert;
    AVFrame* scratch = nullptr;
    ~EnvState() { av_frame_free(&scratch); }
};
