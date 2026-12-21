#pragma once
#include "packet.h"

// The bundled FFmpeg build intentionally has no libavformat. Delimit one GIF
// picture at a time, including its preceding control extensions. Let libavcodec
// handle the palette, interlacing, transparency, disposal and compositing.
class GifReader {
    size_t offset_ = 0;
public:
    uint32_t next = 0;
    int64_t time = 0;
    enum class Status { Picture, End, Invalid };

    Status read(const AVPacket* source, Packet& picture, int64_t& delay) {
        const uint8_t* bytes = source->data;
        const size_t size = static_cast<size_t>(source->size);
        size_t pos = offset_;
        auto skip = [&](size_t n) {
            if (n > size - pos) return false;
            pos += n;
            return true;
        };
        auto table = [&](uint8_t packed) {
            return !(packed & 0x80) || skip(6u << (packed & 7));
        };
        auto blocks = [&]() {
            while (pos < size) {
                const size_t n = bytes[pos++];
                if (!n) return true;
                if (!skip(n)) return false;
            }
            return false;
        };
        if (pos == 0 && (!skip(13) ||
                (std::memcmp(bytes, "GIF87a", 6) && std::memcmp(bytes, "GIF89a", 6)) ||
                !table(bytes[10]))) return Status::Invalid;
        delay = 0;
        while (pos < size) {
            switch (bytes[pos++]) {
                case 0x3b:
                    return Status::End;
                case 0x21: {
                    if (!skip(1)) return Status::Invalid;
                    if (bytes[pos - 1] == 0xf9) {
                        if (size - pos < 6 || bytes[pos] != 4) return Status::Invalid;
                        // Graphic Control Extension delays are in hundredths of a second.
                        delay = 10000LL * (bytes[pos + 2] | (bytes[pos + 3] << 8));
                    }
                    if (!blocks()) return Status::Invalid;
                    break;
                }
                case 0x2c:
                    if (!skip(9) || !table(bytes[pos - 1]) || !skip(1) || !blocks())
                        return Status::Invalid;
                    picture = packetCopy(bytes + offset_, pos - offset_);
                    if (!picture) return Status::Invalid;
                    if (!offset_) picture->flags |= AV_PKT_FLAG_KEY;
                    offset_ = pos;
                    return Status::Picture;
                default:
                    return Status::Invalid;
            }
        }
        return next ? Status::End : Status::Invalid;
    }
};
