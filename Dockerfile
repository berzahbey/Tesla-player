FROM node:20-alpine
WORKDIR /app
RUN apk add --no-cache ffmpeg \
 && (apk add --no-cache intel-media-driver libva-intel-driver 2>/dev/null || true)
COPY package.json ./
RUN npm install --production
COPY server.js server-page.js sanal.js sources.js smb-ntlmv2.js cover-art.js radio.js tunnel.js dashcam.js dashcam-store.js dashcam-sync.js dashcam-still.js faststart.js ./
COPY public ./public
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
EXPOSE 3000
CMD ["node", "server.js"]
