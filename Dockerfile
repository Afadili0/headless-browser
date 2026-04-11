FROM node:22-bookworm-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libatk-bridge2.0-0 libdrm2 libxcomposite1 libxdamage1 \
    libxrandr2 libgbm1 libasound2 libpangocairo-1.0-0 libgtk-3-0 \
    libxshmfence1 fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ---------- deps ----------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
RUN npx playwright install --with-deps chromium

# ---------- build ----------
FROM deps AS build
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# ---------- prod ----------
FROM base AS prod

COPY --from=deps /root/.cache/ms-playwright /root/.cache/ms-playwright
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY package.json /app/

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV HEADLESS=true
ENV DEBUG=false
ENV SLOW_MO=0
ENV JOB_TIMEOUT_MS=60000
ENV MAX_RETRIES=2
ENV STABILIZATION_MS=3000
ENV SCREENSHOT_DIR=screenshots
ENV TARGET_URL=https://www.booking.com

EXPOSE 3000

CMD ["node", "dist/api/server.js"]
