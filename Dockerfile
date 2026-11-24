FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci
COPY server/ server/
COPY web/ web/
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production CADERNO_DATA_DIR=/var/lib/caderno
RUN install -d -o node -g node /var/lib/caderno
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/node_modules ./node_modules
COPY LICENSE THIRD-PARTY-NOTICES.md ./
USER node
STOPSIGNAL SIGTERM
CMD ["node", "server/dist/index.js"]
