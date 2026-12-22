#!/bin/sh
# Facebook changes often, so yt-dlp is updated every time the server starts (UPDATE_YTDLP=0 turns this off).
if [ "${UPDATE_YTDLP:-1}" = "1" ]; then
  /opt/yt-dlp-venv/bin/pip install --no-cache-dir -q -U "yt-dlp[default,curl-cffi]" >/dev/null 2>&1 \
    && echo "yt-dlp updated: $(/opt/yt-dlp-venv/bin/yt-dlp --version)" || echo "yt-dlp update skipped"
fi
# Optional Facebook cookies for private / blocked videos: COOKIES_BASE64 = your cookies.txt encoded in base64
if [ -n "$COOKIES_BASE64" ]; then
  echo "$COOKIES_BASE64" | base64 -d > /tmp/cookies.txt && export COOKIES_FILE=/tmp/cookies.txt && echo "cookies loaded"
fi
exec node server.js
