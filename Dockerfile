FROM node:24-bookworm-slim

# yt-dlp + FFmpeg (video engine), aria2 (faster downloads), Python for yt-dlp
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg aria2 python3 python3-venv \
    && python3 -m venv /opt/yt-dlp-venv \
    && /opt/yt-dlp-venv/bin/pip install --no-cache-dir "yt-dlp[default,curl-cffi]" \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js start.sh ./
RUN chmod +x start.sh \
    && mkdir -p /tmp/fb-downloads \
    && chown -R node:node /app /tmp/fb-downloads /opt/yt-dlp-venv

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    YTDLP=/opt/yt-dlp-venv/bin/yt-dlp \
    FFMPEG=/usr/bin/ffmpeg \
    DOWNLOAD_DIR=/tmp/fb-downloads \
    CONCURRENCY=2

EXPOSE 3000
USER node
CMD ["./start.sh"]
