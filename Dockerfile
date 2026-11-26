FROM node:22-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci
COPY web/ web/
RUN npm --workspace web run build

FROM golang:1.27-bookworm AS hub
WORKDIR /src
COPY server-go/go.mod server-go/go.sum ./
RUN go mod download
COPY server-go/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/caderno ./cmd/caderno

FROM debian:bookworm-slim
WORKDIR /app
ENV CADERNO_DATA_DIR=/var/lib/caderno CADERNO_WEB_DIST_DIR=/app/web/dist
RUN install -d -o 1000 -g 1000 /var/lib/caderno
COPY --from=hub /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=hub /out/caderno /usr/local/bin/caderno
COPY --from=web /app/web/dist ./web/dist
COPY LICENSE THIRD-PARTY-NOTICES.md ./
USER 1000:1000
STOPSIGNAL SIGTERM
CMD ["/usr/local/bin/caderno"]
