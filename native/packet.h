#pragma once
#include <climits>
#include <cstring>
#include <memory>
extern "C" {
#include <libavcodec/avcodec.h>
}

struct PacketDeleter {
    void operator()(AVPacket* p) const { av_packet_free(&p); }
};
using Packet = std::unique_ptr<AVPacket, PacketDeleter>;

// Make one owned, padded copy. The decoder can retain a reference directly.
inline Packet packetCopy(const uint8_t* data, size_t size) {
    if (size > INT_MAX - AV_INPUT_BUFFER_PADDING_SIZE) return {};
    Packet p(av_packet_alloc());
    if (!p || av_new_packet(p.get(), static_cast<int>(size)) < 0) return {};
    if (size) std::memcpy(p->data, data, size);
    return p;
}
