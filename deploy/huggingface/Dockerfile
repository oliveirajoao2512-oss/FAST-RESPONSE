# Hugging Face Spaces (Docker, grátis, sem cartão): cole este arquivo como "Dockerfile" no Space.
# Ele baixa o código do GitHub e compila. Para atualizar depois de um push: Settings → Factory rebuild.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 https://github.com/oliveirajoao2512-oss/FAST-RESPONSE /app
WORKDIR /app
RUN npm ci --ignore-scripts && npm run build
ENV NODE_ENV=production PORT=7860 UPLOAD_DIR=/tmp/uploads WEB_DIST=/app/web/dist COOKIE_SECURE=true TZ=America/Sao_Paulo
WORKDIR /app/server
EXPOSE 7860
CMD ["node", "dist/index.js"]
