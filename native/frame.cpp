#include "env_state.h"
#include "frame.h"
#include <cstring>

Napi::Object VideoFrameNative::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "VideoFrameNative", {
        InstanceMethod("allocationSize", &VideoFrameNative::AllocationSize),
        InstanceMethod("copyTo", &VideoFrameNative::CopyTo),
        InstanceMethod("clone", &VideoFrameNative::Clone),
        InstanceMethod("scale", &VideoFrameNative::Scale),
        InstanceMethod("close", &VideoFrameNative::Close),
        InstanceAccessor("width", &VideoFrameNative::GetWidth, nullptr),
        InstanceAccessor("height", &VideoFrameNative::GetHeight, nullptr),
        InstanceAccessor("format", &VideoFrameNative::GetFormat, nullptr),
        InstanceAccessor("fullRange", &VideoFrameNative::GetFullRange, nullptr),
    });

    env.GetInstanceData<EnvState>()->frameConstructor = Napi::Persistent(func);

    exports.Set("VideoFrameNative", func);
    return exports;
}

VideoFrameNative::VideoFrameNative(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<VideoFrameNative>(info), frame_(nullptr), closed_(false), ownsFrame_(true) {

    Napi::Env env = info.Env();

    // Constructor can be called:
    // 1. With no args (for NewInstance with external frame)
    // 2. With buffer, format, width, height
    if (info.Length() == 0) {
        // Will be set via SetFrame
        return;
    }

    if (info.Length() < 4) {
        Napi::TypeError::New(env, "Expected 4 arguments: buffer, format, width, height").ThrowAsJavaScriptException();
        return;
    }

    // Get buffer data
    if (!info[0].IsBuffer()) {
        Napi::TypeError::New(env, "First argument must be a Buffer").ThrowAsJavaScriptException();
        return;
    }

    Napi::Buffer<uint8_t> buffer = info[0].As<Napi::Buffer<uint8_t>>();
    std::string format = info[1].As<Napi::String>().Utf8Value();
    int width = info[2].As<Napi::Number>().Int32Value();
    int height = info[3].As<Napi::Number>().Int32Value();

    AVPixelFormat pixFmt = StringToPixelFormat(format);
    if (pixFmt == AV_PIX_FMT_NONE) {
        Napi::TypeError::New(env, "Unsupported pixel format: " + format).ThrowAsJavaScriptException();
        return;
    }

    int required = av_image_get_buffer_size(pixFmt, width, height, 1);
    if (required < 0 || buffer.Length() < size_t(required)) {
        Napi::RangeError::New(env, "Invalid dimensions or insufficient frame data").ThrowAsJavaScriptException();
        return;
    }

    frame_ = av_frame_alloc();
    if (!frame_) {
        Napi::Error::New(env, "Failed to allocate frame").ThrowAsJavaScriptException();
        return;
    }

    frame_->format = pixFmt;
    frame_->width = width;
    frame_->height = height;

    int ret = av_frame_get_buffer(frame_, 0);
    if (ret < 0) {
        av_frame_free(&frame_);
        char errBuf[256];
        av_strerror(ret, errBuf, sizeof(errBuf));
        Napi::Error::New(env, std::string("Failed to allocate frame buffer: ") + errBuf).ThrowAsJavaScriptException();
        return;
    }

    // Snapshot caller bytes once, including chroma rounding and alpha planes.
    uint8_t* planes[4]{};
    int strides[4]{};
    av_image_fill_arrays(planes, strides, buffer.Data(), pixFmt, width, height, 1);
    const uint8_t* src[4] = {planes[0], planes[1], planes[2], planes[3]};
    if (strides[0] == frame_->linesize[0] && !planes[1]) {
        std::memcpy(frame_->data[0], src[0], required);
    } else {
        av_image_copy(frame_->data, frame_->linesize, src, strides, pixFmt, width, height);
    }
}

VideoFrameNative::~VideoFrameNative() {
    if (frame_ && !closed_ && ownsFrame_) {
        av_frame_free(&frame_);
    }
}

Napi::Value VideoFrameNative::AllocationSize(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (closed_ || !frame_) {
        Napi::Error::New(env, "Frame is closed").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    int size = av_image_get_buffer_size(
        (AVPixelFormat)frame_->format,
        frame_->width,
        frame_->height,
        1
    );

    if (size < 0) {
        Napi::Error::New(env, "Failed to calculate allocation size").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    return Napi::Number::New(env, size);
}

Napi::Value VideoFrameNative::CopyTo(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (closed_ || !frame_) {
        Napi::Error::New(env, "Frame is closed").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    if (!info[0].IsBuffer()) {
        Napi::TypeError::New(env, "First argument must be a Buffer").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    Napi::Buffer<uint8_t> dest = info[0].As<Napi::Buffer<uint8_t>>();

    // Parse options for format conversion and rect cropping
    AVPixelFormat targetFormat = static_cast<AVPixelFormat>(frame_->format);
    int rectX = 0, rectY = 0;
    int rectW = frame_->width, rectH = frame_->height;

    if (info.Length() > 1 && info[1].IsObject()) {
        Napi::Object options = info[1].As<Napi::Object>();

        // Format conversion
        if (options.Has("format") && options.Get("format").IsString()) {
            std::string fmt = options.Get("format").As<Napi::String>().Utf8Value();
            AVPixelFormat newFmt = StringToPixelFormat(fmt);
            if (newFmt == AV_PIX_FMT_NONE) {
                Napi::TypeError::New(env, "Unsupported destination format").ThrowAsJavaScriptException();
                return env.Undefined();
            }
            // Full-range JPEG 4:2:0 has the same plane layout as I420.
            // An explicit I420 copy must preserve its samples and range.
            if (newFmt != AV_PIX_FMT_YUV420P || frame_->format != AV_PIX_FMT_YUVJ420P)
                targetFormat = newFmt;
        }

        // Rect cropping
        if (options.Has("rect") && options.Get("rect").IsObject()) {
            Napi::Object rect = options.Get("rect").As<Napi::Object>();
            if (rect.Has("x")) rectX = rect.Get("x").As<Napi::Number>().Int32Value();
            if (rect.Has("y")) rectY = rect.Get("y").As<Napi::Number>().Int32Value();
            if (rect.Has("width")) rectW = rect.Get("width").As<Napi::Number>().Int32Value();
            if (rect.Has("height")) rectH = rect.Get("height").As<Napi::Number>().Int32Value();

        }
    }

    int size = av_image_get_buffer_size(targetFormat, rectW, rectH, 1);
    if (size < 0 || dest.Length() < size_t(size) || rectX < 0 || rectY < 0 ||
        rectX > frame_->width - rectW || rectY > frame_->height - rectH) {
        Napi::RangeError::New(env, "Invalid rectangle or insufficient destination").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    AVFrame* src = frame_;
    AVFrame* crop = nullptr;
    if (rectX || rectY || rectW != frame_->width || rectH != frame_->height) {
        crop = av_frame_clone(frame_);
        if (!crop) {
            Napi::Error::New(env, "Failed to reference frame").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        crop->crop_top = rectY;
        crop->crop_left = rectX;
        crop->crop_right = frame_->width - rectW - rectX;
        crop->crop_bottom = frame_->height - rectH - rectY;
        if (av_frame_apply_cropping(crop, AV_FRAME_CROP_UNALIGNED) < 0 ||
            crop->width != rectW || crop->height != rectH) {
            av_frame_free(&crop);
            Napi::RangeError::New(env, "Invalid crop").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        src = crop;
    }

    int ret = 0;
    if (targetFormat != src->format) {
        auto* state = env.GetInstanceData<EnvState>();
        AVFrame*& tmp = state->scratch;
        // swscale can touch padding beyond a scanline. Never give it an
        // unpadded JS view. Reuse an aligned buffer, then copy exact rows.
        if (tmp && (tmp->width != rectW || tmp->height != rectH || tmp->format != targetFormat))
            av_frame_free(&tmp);
        if (!tmp) {
            tmp = av_frame_alloc();
            if (tmp) {
                tmp->width = rectW;
                tmp->height = rectH;
                tmp->format = targetFormat;
                if (av_frame_get_buffer(tmp, 0) < 0) av_frame_free(&tmp);
            }
        }
        ret = tmp ? state->convert.run(tmp, src) : AVERROR(ENOMEM);
        src = tmp;
    }
    if (ret >= 0) {
        if (!src->data[1] && src->linesize[0] == rectW * 4 && size == rectH * int64_t(src->linesize[0])) {
            std::memcpy(dest.Data(), src->data[0], size);
        } else {
            ret = av_image_copy_to_buffer(dest.Data(), size, src->data, src->linesize,
                                          targetFormat, rectW, rectH, 1);
        }
    }
    av_frame_free(&crop);
    if (ret < 0) {
        Napi::Error::New(env, "Failed to convert or copy frame").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    return env.Undefined();
}

Napi::Value VideoFrameNative::Clone(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (closed_ || !frame_) {
        Napi::Error::New(env, "Frame is closed").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    AVFrame* cloned = av_frame_clone(frame_);
    if (!cloned) {
        Napi::Error::New(env, "Failed to clone frame").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    return NewInstance(env, cloned);
}

void VideoFrameNative::Close(const Napi::CallbackInfo& info) {
    if (!closed_ && frame_ && ownsFrame_) {
        av_frame_free(&frame_);
        frame_ = nullptr;
        closed_ = true;
    }
}

Napi::Value VideoFrameNative::GetWidth(const Napi::CallbackInfo& info) {
    if (closed_ || !frame_) {
        return info.Env().Undefined();
    }
    return Napi::Number::New(info.Env(), frame_->width);
}

Napi::Value VideoFrameNative::GetHeight(const Napi::CallbackInfo& info) {
    if (closed_ || !frame_) {
        return info.Env().Undefined();
    }
    return Napi::Number::New(info.Env(), frame_->height);
}

Napi::Value VideoFrameNative::GetFullRange(const Napi::CallbackInfo& info) {
    if (!frame_) return info.Env().Undefined();
    auto fmt = static_cast<AVPixelFormat>(frame_->format);
    auto* desc = av_pix_fmt_desc_get(fmt);
    return Napi::Boolean::New(info.Env(), frame_->color_range == AVCOL_RANGE_JPEG ||
        fmt == AV_PIX_FMT_YUVJ420P || (desc && (desc->flags & AV_PIX_FMT_FLAG_RGB)));
}

Napi::Value VideoFrameNative::GetFormat(const Napi::CallbackInfo& info) {
    if (closed_ || !frame_) {
        return info.Env().Undefined();
    }
    return Napi::String::New(info.Env(), PixelFormatToString((AVPixelFormat)frame_->format));
}

Napi::Value VideoFrameNative::Scale(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (!frame_) {
        Napi::Error::New(env, "Frame is closed").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber()) {
        Napi::TypeError::New(env, "scale(width, height) expects two numbers").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    int dstW = info[0].As<Napi::Number>().Int32Value();
    int dstH = info[1].As<Napi::Number>().Int32Value();
    if (dstW <= 0 || dstH <= 0) {
        Napi::TypeError::New(env, "scale dimensions must be positive").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    // Crop a reference, never the caller's frame. Scaling reads directly
    // from the selected region without a full-resolution intermediate.
    AVFrame* src = frame_;
    if (info.Length() == 6) {
        const int x = info[2].As<Napi::Number>().Int32Value();
        const int y = info[3].As<Napi::Number>().Int32Value();
        const int w = info[4].As<Napi::Number>().Int32Value();
        const int h = info[5].As<Napi::Number>().Int32Value();
        if (w <= 0 || h <= 0 || x < 0 || y < 0 || x > src->width - w || y > src->height - h) {
            Napi::RangeError::New(env, "Invalid crop").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        src = av_frame_clone(frame_);
        if (!src) {
            Napi::Error::New(env, "Frame allocation failed").ThrowAsJavaScriptException();
            return env.Undefined();
        }
        src->crop_left = x;
        src->crop_top = y;
        src->crop_right = src->width - x - w;
        src->crop_bottom = src->height - y - h;
        if (av_frame_apply_cropping(src, AV_FRAME_CROP_UNALIGNED) < 0 || src->width != w || src->height != h) {
            av_frame_free(&src);
            Napi::RangeError::New(env, "Unsupported crop").ThrowAsJavaScriptException();
            return env.Undefined();
        }
    }
    AVFrame* out = av_frame_alloc();
    if (!out) {
        if (src != frame_) av_frame_free(&src);
        Napi::Error::New(env, "Failed to allocate scaled frame").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    out->format = frame_->format;
    out->width = dstW;
    out->height = dstH;
    out->pts = frame_->pts;
    NWC_FRAME_DURATION(out) = NWC_FRAME_DURATION(frame_);

    if (av_frame_get_buffer(out, 0) < 0) {
        if (src != frame_) av_frame_free(&src);
        av_frame_free(&out);
        Napi::Error::New(env, "Failed to allocate scaled frame").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    int ret = env.GetInstanceData<EnvState>()->resize.run(out, src);
    if (src != frame_) av_frame_free(&src);
    if (ret < 0) {
        av_frame_free(&out);
        Napi::Error::New(env, "Scaling failed").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    av_frame_copy_props(out, frame_);
    return NewInstance(env, out);
}

bool VideoFrameNative::Take(napi_env env, AVFrame* frame, napi_value* out) {
    void* data = nullptr;
    napi_value ctor;
    void* instance = nullptr;
    if (napi_get_instance_data(env, &data) != napi_ok || !data ||
        napi_get_reference_value(env, static_cast<EnvState*>(data)->frameConstructor, &ctor) != napi_ok ||
        napi_new_instance(env, ctor, 0, nullptr, out) != napi_ok ||
        napi_unwrap(env, *out, &instance) != napi_ok || !instance) return false;
    static_cast<VideoFrameNative*>(instance)->frame_ = frame;
    return true;
}

Napi::Object VideoFrameNative::NewInstance(Napi::Env env, AVFrame* frame) {
    Napi::Object obj = env.GetInstanceData<EnvState>()->frameConstructor.New({});
    VideoFrameNative* instance = Napi::ObjectWrap<VideoFrameNative>::Unwrap(obj);
    instance->frame_ = frame;
    instance->ownsFrame_ = true;
    return obj;
}

AVPixelFormat StringToPixelFormat(const std::string& format) {
    if (format == "I420P10") return AV_PIX_FMT_YUV420P10LE;
    if (format == "I420") return AV_PIX_FMT_YUV420P;
    if (format == "I420A") return AV_PIX_FMT_YUVA420P;
    if (format == "I422") return AV_PIX_FMT_YUV422P;
    if (format == "I444") return AV_PIX_FMT_YUV444P;
    if (format == "NV12") return AV_PIX_FMT_NV12;
    if (format == "RGBA") return AV_PIX_FMT_RGBA;
    if (format == "RGBX") return AV_PIX_FMT_RGB0;
    if (format == "BGRA") return AV_PIX_FMT_BGRA;
    if (format == "BGRX") return AV_PIX_FMT_BGR0;
    return AV_PIX_FMT_NONE;
}

std::string PixelFormatToString(AVPixelFormat format) {
    switch (format) {
        case AV_PIX_FMT_YUV420P10LE: return "I420P10";
        case AV_PIX_FMT_YUVJ420P:
        case AV_PIX_FMT_YUV420P: return "I420";
        case AV_PIX_FMT_YUVA420P: return "I420A";
        case AV_PIX_FMT_YUV422P: return "I422";
        case AV_PIX_FMT_YUV444P: return "I444";
        case AV_PIX_FMT_NV12: return "NV12";
        case AV_PIX_FMT_RGBA: return "RGBA";
        case AV_PIX_FMT_RGB0: return "RGBX";
        case AV_PIX_FMT_BGRA: return "BGRA";
        case AV_PIX_FMT_BGR0: return "BGRX";
        default: return "";
    }
}

Napi::Value CreateVideoFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 4) {
        Napi::TypeError::New(env, "Expected 4 arguments: buffer, format, width, height").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    // Create new VideoFrameNative instance
    return env.GetInstanceData<EnvState>()->frameConstructor.New({
        info[0],  // buffer
        info[1],  // format
        info[2],  // width
        info[3],  // height
    });
}
