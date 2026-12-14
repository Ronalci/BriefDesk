# BriefDesk Linux x86-64 Production Image (Node.js 24 LTS)
# Pin exact Node >=24.15.0 digest before customer release (contains SQLite WAL fixes):
#   docker build --build-arg NODE_IMAGE=node:24.15.0-bookworm-slim@sha256:<digest> -f deploy/Dockerfile .
ARG NODE_IMAGE=node:24.15.0-bookworm-slim
FROM --platform=linux/amd64 ${NODE_IMAGE}

ENV NODE_ENV=production \
    BRIEFDESK_HOST=0.0.0.0 \
    BRIEFDESK_PORT=3456 \
    BRIEFDESK_DATA_DIR=/var/lib/briefdesk/data \
    BRIEFDESK_DB_PATH=/var/lib/briefdesk/data/briefdesk.sqlite \
    BRIEFDESK_VAULT_DIR=/var/lib/briefdesk/data/vault \
    BRIEFDESK_KEY_FILE=/var/lib/briefdesk/keys/master.key

WORKDIR /app

# Create dedicated non-root service user & persistent data/key/backup directories
RUN groupadd --system briefdesk \
 && useradd --system --gid briefdesk --home-dir /var/lib/briefdesk --shell /usr/sbin/nologin briefdesk \
 && mkdir -p /var/lib/briefdesk/data/vault /var/lib/briefdesk/keys /var/lib/briefdesk/backups \
 && chown -R briefdesk:briefdesk /var/lib/briefdesk \
 && chmod 700 /var/lib/briefdesk/keys /var/lib/briefdesk/backups

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=briefdesk:briefdesk src ./src
COPY --chown=briefdesk:briefdesk eval/*.mjs ./eval/
COPY --chown=briefdesk:briefdesk brand/paperclip-b-mark.svg brand/paperclip-b-avatar.svg brand/jian.svg ./brand/

USER briefdesk

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.BRIEFDESK_PORT || 3456) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/server/start.mjs"]
