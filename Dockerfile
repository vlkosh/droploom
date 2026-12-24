# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
WORKDIR /app
RUN npm install --global pnpm@11.22.0 --no-fund --no-audit
COPY package.json pnpm-lock.yaml ./

FROM base AS deps
RUN pnpm install --frozen-lockfile

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY tsconfig.json ./
COPY src ./src
COPY mcp ./mcp
RUN pnpm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /data/public && chown -R node:node /data
USER node
EXPOSE 3000
ENV PORT=3000 \
    DATA_DIR=/data/public \
    AD_SNIPPET_PATH=/data/ad-snippet.html
CMD ["node", "dist/src/index.js"]
