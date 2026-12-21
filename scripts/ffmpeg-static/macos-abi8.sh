#!/usr/bin/env bash
# A temporary FFmpeg SDK for GitHub-hosted macOS builders. Intel no longer
# has current Homebrew bottles. The .node file uses the same dylib names as
# Homebrew FFmpeg 8 in the 1.3.0 package. No FFmpeg dylibs are bundled here.
set -euo pipefail
test "$GITHUB_ACTIONS" = true
test "$RUNNER_OS" = macOS
prefix="$(brew --prefix)/opt/ffmpeg"
if [ -e "$prefix" ] || [ -L "$prefix" ]; then
  echo "Refusing to replace an existing FFmpeg installation" >&2
  exit 1
fi
source_dir=$(mktemp -d "$RUNNER_TEMP/ffmpeg8.XXXXXXXX")
cd "$source_dir"
curl --proto '=https' -fsSL --retry 3 -o ffmpeg.tar.xz https://ffmpeg.org/releases/ffmpeg-8.0.3.tar.xz
echo '6136812ea6d4e68bdba27e33c2a94382711cdf4f8602ffef056ff792bd6f9818  ffmpeg.tar.xz' | shasum -a 256 -c -
tar -xf ffmpeg.tar.xz --strip-components=1
# Build shared link targets and the codecs used by the consumer smoke test.
# The installed user's FFmpeg controls the codecs available at runtime.
./configure --prefix="$prefix" --enable-shared --disable-static \
  --disable-programs --disable-doc --disable-autodetect --enable-zlib --disable-x86asm \
  --disable-avdevice --disable-avfilter --disable-avformat --disable-network \
  --disable-everything --enable-decoder=h264,png,mjpeg,gif --enable-encoder=png,mjpeg
grep -q '^#define CONFIG_PNG_DECODER 1$' config_components.h
grep -q '^#define CONFIG_H264_DECODER 1$' config_components.h
make -j"$(sysctl -n hw.ncpu)" install
echo "PKG_CONFIG_PATH=$prefix/lib/pkgconfig" >> "$GITHUB_ENV"
