# build stage: full node image has python/make/g++ in case better-sqlite3 needs compiling
FROM node:22 AS deps
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev

FROM node:22-slim
WORKDIR /app/server
COPY --from=deps /app/server/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY public /app/public
ENV PORT=3000 DATA_DIR=/data PUBLIC_DIR=/app/public NODE_ENV=production
VOLUME /data
EXPOSE 3000
CMD ["node", "src/index.js"]
