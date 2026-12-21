#include "image_decoder.h"
#include "frame.h"
#include <map>

static const std::map<std::string, AVCodecID> mimeToCodec = {
    {"image/jpeg", AV_CODEC_ID_MJPEG},
    {"image/png", AV_CODEC_ID_PNG},
    {"image/webp", AV_CODEC_ID_WEBP},
    {"image/gif", AV_CODEC_ID_GIF},
    {"image/avif", AV_CODEC_ID_AV1},
    {"image/bmp", AV_CODEC_ID_BMP},
    {"image/tiff", AV_CODEC_ID_TIFF},
};

Napi::Object ImageDecoderNative::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "ImageDecoderNative", {
        StaticMethod("isTypeSupported", &ImageDecoderNative::IsTypeSupported),
        InstanceMethod("decode", &ImageDecoderNative::Decode),
        InstanceMethod("reset", &ImageDecoderNative::Reset),
        InstanceMethod("close", &ImageDecoderNative::Close),
        InstanceAccessor("complete", &ImageDecoderNative::GetComplete, nullptr),
        InstanceAccessor("type", &ImageDecoderNative::GetType, nullptr),
    });

    exports.Set("ImageDecoderNative", func);
    return exports;
}

ImageDecoderNative::ImageDecoderNative(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<ImageDecoderNative>(info),
      complete_(false), closed_(false), codecCtx_(nullptr), codec_(nullptr) {

    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsObject()) {
        Napi::TypeError::New(env, "Config object required").ThrowAsJavaScriptException();
        return;
    }

    Napi::Object config = info[0].As<Napi::Object>();

    // Get type (MIME)
    if (!config.Has("type")) {
        Napi::TypeError::New(env, "type is required").ThrowAsJavaScriptException();
        return;
    }
    type_ = config.Get("type").As<Napi::String>().Utf8Value();

    // Check if supported
    auto it = mimeToCodec.find(type_);
    if (it == mimeToCodec.end()) {
        Napi::Error::New(env, "Unsupported image type: " + type_).ThrowAsJavaScriptException();
        return;
    }

    // Find decoder
    codec_ = avcodec_find_decoder(it->second);
    if (!codec_) {
        Napi::Error::New(env, "Decoder not found for: " + type_).ThrowAsJavaScriptException();
        return;
    }

    // Get data
    if (config.Has("data")) {
        Napi::Value dataVal = config.Get("data");
        if (dataVal.IsBuffer()) {
            auto buf = dataVal.As<Napi::Buffer<uint8_t>>();
            data_ = packetCopy(buf.Data(), buf.Length());
            complete_ = true;
        } else if (dataVal.IsArrayBuffer()) {
            auto ab = dataVal.As<Napi::ArrayBuffer>();
            data_ = packetCopy(static_cast<uint8_t*>(ab.Data()), ab.ByteLength());
            complete_ = true;
        } else if (dataVal.IsTypedArray()) {
            auto ta = dataVal.As<Napi::TypedArray>();
            auto ab = ta.ArrayBuffer();
            size_t offset = ta.ByteOffset();
            size_t length = ta.ByteLength();
            data_ = packetCopy(static_cast<uint8_t*>(ab.Data()) + offset, length);
            complete_ = true;
        }
    }
}

ImageDecoderNative::~ImageDecoderNative() {
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
    }
}

Napi::Value ImageDecoderNative::IsTypeSupported(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        return Napi::Boolean::New(env, false);
    }
    std::string type = info[0].As<Napi::String>().Utf8Value();

    // Check if we have a mapping for this MIME type
    auto it = mimeToCodec.find(type);
    if (it == mimeToCodec.end()) {
        return Napi::Boolean::New(env, false);
    }

    // Also verify the decoder is available in FFmpeg
    const AVCodec* codec = avcodec_find_decoder(it->second);
    return Napi::Boolean::New(env, codec != nullptr);
}

Napi::Value ImageDecoderNative::Decode(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (closed_) {
        Napi::Error::New(env, "ImageDecoder is closed").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    if (!data_ || !data_->size) {
        Napi::Error::New(env, "No image data").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    const bool gif = type_ == "image/gif";
    const uint32_t requested = gif && info[0].IsNumber() ? info[0].As<Napi::Number>().Uint32Value() : 0;
    if (gif && requested < gif_.next) {
        // Backward seeks must reconstruct the canvas from the logical screen.
        avcodec_free_context(&codecCtx_);
        gif_ = {};
    }
    // Initialize codec context if not already done
    if (!codecCtx_) {
        codecCtx_ = avcodec_alloc_context3(codec_);
        if (!codecCtx_) {
            Napi::Error::New(env, "Failed to allocate codec context").ThrowAsJavaScriptException();
            return env.Undefined();
        }

        int ret = avcodec_open2(codecCtx_, codec_, nullptr);
        if (ret < 0) {
            char errBuf[256];
            av_strerror(ret, errBuf, sizeof(errBuf));
            avcodec_free_context(&codecCtx_);
            codecCtx_ = nullptr;
            Napi::Error::New(env, std::string("Failed to open image decoder: ") + errBuf).ThrowAsJavaScriptException();
            return env.Undefined();
        }
    }

    AVFrame* frame = av_frame_alloc();
    if (!frame) {
        Napi::Error::New(env, "Failed to allocate frame").ThrowAsJavaScriptException();
        return env.Undefined();
    }
    int64_t timestamp = 0, delay = 0;
    for (;;) {
        Packet picture;
        if (gif) {
            auto status = gif_.read(data_.get(), picture, delay);
            if (status != GifReader::Status::Picture) {
                av_frame_free(&frame);
                if (status == GifReader::Status::End)
                    Napi::RangeError::New(env, "GIF frame index out of range").ThrowAsJavaScriptException();
                else
                    Napi::Error::New(env, "Invalid or incomplete GIF picture").ThrowAsJavaScriptException();
                return env.Undefined();
            }
        }
        int rc = avcodec_send_packet(codecCtx_, gif ? picture.get() : data_.get());
        if (rc >= 0) rc = avcodec_receive_frame(codecCtx_, frame);
        if (rc < 0) {
            av_frame_free(&frame);
            if (gif) {
                avcodec_free_context(&codecCtx_);
                gif_ = {};
            }
            char message[AV_ERROR_MAX_STRING_SIZE];
            av_strerror(rc, message, sizeof(message));
            Napi::Error::New(env, std::string("Image decode failed: ") + message).ThrowAsJavaScriptException();
            return env.Undefined();
        }
        if (!gif) break;
        timestamp = gif_.time;
        gif_.time += delay;
        if (gif_.next++ == requested) break;
        av_frame_unref(frame);
    }

    // Create result object
    Napi::Object result = Napi::Object::New(env);

    // Create VideoFrameNative from the decoded frame
    Napi::Object frameObj = VideoFrameNative::NewInstance(env, frame);

    result.Set("image", frameObj);
    if (gif) {
        result.Set("timestamp", Napi::Number::New(env, static_cast<double>(timestamp)));
        if (delay) result.Set("duration", Napi::Number::New(env, static_cast<double>(delay)));
    }
    result.Set("complete", Napi::Boolean::New(env, true));

    return result;
}

void ImageDecoderNative::Reset(const Napi::CallbackInfo& info) {
    if (type_ == "image/gif") {
        avcodec_free_context(&codecCtx_);
        gif_ = {};
    } else if (codecCtx_) {
        avcodec_flush_buffers(codecCtx_);
    }
}

void ImageDecoderNative::Close(const Napi::CallbackInfo& info) {
    closed_ = true;
    if (codecCtx_) {
        avcodec_free_context(&codecCtx_);
        codecCtx_ = nullptr;
    }
    data_.reset();
}

Napi::Value ImageDecoderNative::GetComplete(const Napi::CallbackInfo& info) {
    return Napi::Boolean::New(info.Env(), complete_);
}

Napi::Value ImageDecoderNative::GetType(const Napi::CallbackInfo& info) {
    return Napi::String::New(info.Env(), type_);
}
