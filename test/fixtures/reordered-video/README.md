# Reordered decoder timing fixtures

These are synthetic 64 × 48 Annex B streams from FFmpeg 8.0.1 `testsrc2`, each with 40 access units and B-pictures. The inventory joins the packet byte position from `ffprobe -show_packets` to `pkt_pos` in `ffprobe -show_frames` to identify the source packet of every displayed picture. The test supplies timestamps and durations separately.

```sh
ffmpeg -f lavfi -i 'testsrc2=size=64x48:rate=12' -frames:v 40 -an -c:v libx264 -preset veryfast -crf 30 -x264-params 'bframes=3:b-adapt=0:keyint=60:scenecut=0:aud=1:threads=1' -f h264 h264.bin
ffmpeg -f lavfi -i 'testsrc2=size=64x48:rate=12' -frames:v 40 -an -c:v libx265 -preset fast -crf 30 -x265-params 'bframes=3:b-adapt=0:keyint=60:scenecut=0:aud=1:pools=none:frame-threads=1:log-level=error' -f hevc hevc.bin
```
