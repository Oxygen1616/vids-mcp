FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY studio ./studio
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production \
    VIDS_MCP_PORT=8790 \
    VIDS_MCP_BIND=0.0.0.0 \
    VIDS_MCP_HOME=/data/.vids-mcp \
    VIDS_MCP_OUTPUT=/data/out

EXPOSE 8790

CMD ["node", "dist/index.js"]
