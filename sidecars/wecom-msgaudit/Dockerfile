# BriefDesk WeCom MsgAudit Linux x86-64 Sidecar (Zero External npm Dependencies)
# Tencent's official libWeWorkFinanceSdk_C.so targets Linux x86-64, so this image
# explicitly pins linux/amd64 (runs natively on Linux x86-64 and via Rosetta/QEMU
# Linux VM on Apple Silicon Mac mini).
FROM --platform=linux/amd64 node:24-bookworm-slim

ENV NODE_ENV=production \
    WECOM_SIDECAR_HOST=0.0.0.0 \
    WECOM_SIDECAR_PORT=8787 \
    WECOM_SIDECAR_MODE=native \
    WECOM_PRIVATE_KEY_DIR=/run/secrets/wecom-keys \
    WECOM_BRIDGE_BIN=/app/native/wecom_bridge \
    WECOM_SDK_LIB_DIR=/app/native/sdk \
    LD_LIBRARY_PATH=/app/native/sdk

WORKDIR /app

# Create dedicated non-root user & private key / SDK mount points
RUN groupadd --gid 10001 wecomsidecar \
 && useradd --uid 10001 --gid 10001 --home-dir /var/lib/wecom-sidecar --shell /usr/sbin/nologin wecomsidecar \
 && mkdir -p /var/lib/wecom-sidecar /run/secrets/wecom-keys /app/native/sdk \
 && chown -R wecomsidecar:wecomsidecar /var/lib/wecom-sidecar /run/secrets/wecom-keys /app \
 && chmod 700 /run/secrets/wecom-keys

COPY --chown=wecomsidecar:wecomsidecar package.json ./
COPY --chown=wecomsidecar:wecomsidecar src ./src
COPY --chown=wecomsidecar:wecomsidecar native ./native
COPY --chown=wecomsidecar:wecomsidecar fixtures ./fixtures

USER 10001:10001

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.WECOM_SIDECAR_PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/start.mjs"]
