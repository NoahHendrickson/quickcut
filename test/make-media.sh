#!/bin/sh
# Generates the synthetic clips used by test/ffargs.test.js (default dir /tmp/clipster-test).
set -e
D=${1:-/tmp/clipster-test}; mkdir -p "$D"; cd "$D"
ffmpeg -v error -y -f lavfi -i testsrc2=s=1920x1080:r=60 -f lavfi -i "sine=f=440:r=48000" -t 20 -c:v libx264 -g 120 -keyint_min 120 -sc_threshold 0 -pix_fmt yuv420p -c:a aac -b:a 192k src.mp4
ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x720:r=120 -f lavfi -i "sine=f=300:r=48000" -f lavfi -i "sine=f=600:r=44100" -t 15 -map 0 -map 1 -map 2 -c:v libx265 -x265-params log-level=error:keyint=240 -pix_fmt yuv420p10le -tag:v hvc1 -c:a aac multi.mp4
ffmpeg -v error -y -f lavfi -i testsrc2=s=640x360:r=30 -t 10 -c:v libx264 -g 30 noaudio.mkv
ffmpeg -v error -y -f lavfi -i "sine=f=1000:d=0.5" boom.wav
ffmpeg -v error -y -f lavfi -i "anoisesrc=d=1.2:c=pink" -ac 2 whoosh.mp3
for ext in mp4 mkv; do
  ffmpeg -v error -y -f lavfi -i "color=black:s=640x360:r=60:d=10,drawbox=x=0:y=0:w=640:h=360:color=white:t=fill:enable='between(t,5,5.1)'" \
    -f lavfi -i "sine=f=1000:r=48000:d=10,volume=enable='not(between(t,5,5.1))':volume=0" \
    -c:v libx264 -bf 3 -g 60 -keyint_min 60 -sc_threshold 0 -pix_fmt yuv420p -c:a aac -b:a 192k sync.$ext
done
# Clips with several audio tracks, named like rewind names them (in the MP4 handler name). A white
# flash at 5.0 s; the game is a 2 kHz tone, other PC sounds 1 kHz beeps, and the mic a 220 Hz
# "voice" (4 syllables a second) from exactly 5.0 s to 7.0 s, on the mic track only. (sine is
# 1/8 loud; 1 ms frames so the volume expressions switch on time.)
GAME="sine=f=2000:r=48000:d=8,volume=1.6"
PC="sine=f=1000:r=48000:d=8:samples_per_frame=48,volume='1.6*lt(mod(t,1),0.2)':eval=frame"
MIC="sine=f=220:r=48000:d=8:samples_per_frame=48,volume='4*between(t,5,7)*(0.6+0.4*sin(8*PI*t))':eval=frame"
FLASH="color=black:s=640x360:r=60:d=8,drawbox=x=0:y=0:w=640:h=360:color=white:t=fill:enable='between(t,5,5.1)'"
V="-c:v libx264 -g 60 -keyint_min 60 -sc_threshold 0 -pix_fmt yuv420p -c:a aac -b:a 192k"
# New layouts: every sound on one track. Two tracks (PC sound + Mic), and three (Game + PC sound + a mono Mic).
ffmpeg -v error -y -f lavfi -i "$FLASH" -filter_complex "$GAME[g];$PC[p];[g][p]amix=inputs=2:normalize=0[a0];$MIC[a1]" \
  -map 0:v -map '[a0]' -map '[a1]' $V -ac 2 -metadata:s:a:0 handler_name='PC sound' -metadata:s:a:1 handler_name=Mic tracks2.mp4
ffmpeg -v error -y -f lavfi -i "$FLASH" -filter_complex "$GAME[a0];$PC[a1];$MIC[a2]" \
  -map 0:v -map '[a0]' -map '[a1]' -map '[a2]' $V -ac:a:0 2 -ac:a:1 2 -ac:a:2 1 \
  -metadata:s:a:0 handler_name=Game -metadata:s:a:1 handler_name='PC sound' -metadata:s:a:2 handler_name=Mic tracks3.mp4
# A mic track that starts 0.5 s after the picture (rewind writes an empty edit for that): its voice is at 5.5 s.
ffmpeg -v error -y -i tracks2.mp4 -itsoffset 0.5 -i tracks2.mp4 -map 0:v -map 0:a:0 -map 1:a:1 -c copy latemic.mp4
# Older clips: Mix (game + mic, already mixed) + Game + Mic. In MKV the name is a track title.
ffmpeg -v error -y -f lavfi -i "$FLASH" -filter_complex "$GAME,asplit=2[g0][g1];$MIC,asplit=2[m0][m1];[g0][m0]amix=inputs=2:normalize=0[a0]" \
  -map 0:v -map '[a0]' -map '[g1]' -map '[m1]' $V -ac 2 -metadata:s:a:0 handler_name=Mix -metadata:s:a:1 handler_name=Game -metadata:s:a:2 handler_name=Mic mixclip.mp4
ffmpeg -v error -y -i mixclip.mp4 -map 0 -c copy -metadata:s handler_name= -metadata:s:a:0 title=Mix -metadata:s:a:1 title=Game -metadata:s:a:2 title=Mic mixclip.mkv
# A format the webview can't play (the UI tests use it for the preview-copy path).
ffmpeg -v error -y -f lavfi -i testsrc2=s=1920x1080:r=60 -f lavfi -i "sine=f=440:r=48000" -t 6 -c:v prores_ks -profile:v 0 -pix_fmt yuv422p10le -c:a pcm_s16le prores.mov
# For the Discord saves: H.264 with sound that isn't AAC, AV1 (what GPU recorders write), and HDR.
ffmpeg -v error -y -i sync.mkv -c:v copy -c:a flac h264flac.mkv
ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x720:r=60 -f lavfi -i "sine=f=440:r=48000" -t 6 -c:v libsvtav1 -preset 10 -svtav1-params log-level=0 -g 120 -pix_fmt yuv420p -c:a aac av1.mp4 2>/dev/null
ffmpeg -v error -y -f lavfi -i "color=red:s=640x360:r=30" -t 3 -vf "scale=out_color_matrix=bt2020nc:out_primaries=bt2020:out_transfer=smpte2084,format=yuv420p10le" -c:v libx265 -x265-params log-level=error -color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc -tag:v hvc1 hdr.mp4
echo "test media in $D"
