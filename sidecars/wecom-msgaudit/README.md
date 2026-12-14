# BriefDesk WeCom MsgAudit Linux Sidecar

Zero-external-dependency (`node:http`, `node:crypto`, `node:child_process`, `node:fs`) Linux x86-64 Sidecar service for Enterprise WeChat (WeCom / 企业微信) **Session Content Archive (会话内容存档)**.

## Why a Linux Sidecar?

Tencent's official WeCom Finance SDK (`libWeWorkFinanceSdk_C.so`) is distributed only as a proprietary Linux x86-64 shared library. Running it in an isolated local-only `linux/amd64` container lets BriefDesk run cleanly on both **Apple Silicon Mac mini** (via Docker Desktop / OrbStack) and **Linux x86-64** servers without coupling native C/RSA decryption into BriefDesk's core Node.js process.

---

## HTTP Contract

Matches `src/collectors/wecom-collector.mjs` (`createWecomClient` / `sidecarUrl` / `sidecarToken`) 100%.

### 1. Health Check — `GET /health` (alias `/healthz`)

Unauthenticated probe for Docker `HEALTHCHECK` and local orchestrators. Never exposes private keys or tokens.

Response (`200 OK` when healthy, `503 Service Unavailable` when unhealthy):

```json
{
  "ok": true,
  "service": "wecom-msgaudit-sidecar",
  "mode": "fixture",
  "authRequired": true,
  "corpIdRestricted": true,
  "maxLimit": 1000,
  "keyVersions": ["1", "2"],
  "timestamp": "2026-06-12T12:00:00.000Z"
}
```

### 2. Fetch Decrypted Chat Data — `POST /getchatdata` (alias `POST /messages`)

Required headers:

```http
Content-Type: application/json; charset=utf-8
Authorization: Bearer <WECOM_SIDECAR_TOKEN>
```

Request body:

```json
{
  "corpId": "ww_your_corp_id",
  "seq": 0,
  "limit": 100
}
```

- `corpId`: Verified against `WECOM_CORP_ID` / `WECOM_ALLOWED_CORP_IDS` when configured.
- `seq`: Non-negative integer cursor (returns messages with `item.seq > seq`). Defaults to `0`.
- `limit`: Positive integer, bounded to `[1, WECOM_SIDECAR_MAX_LIMIT]` (default `100`, max `1000`).

Success response (`200 OK`):

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "hasMore": false,
  "nextSeq": 12,
  "chatdata": [
    {
      "seq": 12,
      "msgid": "wc_msg_12",
      "action": "send",
      "from": "wm_external_user",
      "tolist": ["emp_alice"],
      "roomid": "wr_project_room",
      "msgtime": 1781237200000,
      "msgtype": "text",
      "text": { "content": "已确认周四前签署。" },
      "publickey_ver": 2
    }
  ]
}
```

Error responses:

| HTTP Status | `errcode` | Cause |
| --- | --- | --- |
| `400` | `40035` | Malformed JSON body, invalid `seq`, or invalid `limit` |
| `401` | `40001` | Missing or invalid `Authorization: Bearer` token |
| `403` | `60011` | `corpId` missing or does not match `WECOM_CORP_ID` / `WECOM_ALLOWED_CORP_IDS` |
| `405` | `405` | Unsupported HTTP method |
| `413` | `40035` | Request payload exceeds size limit (1 MiB) |
| `429` | `45009` | Upstream WeCom rate limit (includes `Retry-After` if available) |
| `500` / `502` | `10002` / `10003` / `10004` / `10006` / `-1` | Missing key version, RSA/payload decrypt failure, or native bridge failure |
| `503` | `10003` | Native batch limit reached. `Retry-After` is set. |
| `504` | `10001` | Native bridge command or batch deadline exceeded |

Native mode runs at most two fetch-and-decrypt batches at a time. Each bridge command has a 20-second limit and each full batch has a 45-second limit. Bridge stdout is capped at 8 MiB, stderr at 64 KiB, and decrypted batch data at 8 MiB. A disconnected HTTP client cancels its native batch.

---

## Private Key Mounting & Key Rotation (`0600`)

WeCom messages carry a `publickey_ver` integer corresponding to the RSA key pair uploaded in WeCom Admin Console. Keep multiple private key versions mounted simultaneously so key rotation is zero-downtime:

```bash
sudo install -d -m 0700 -o 10001 -g 10001 ./sidecars/wecom-msgaudit/keys
sudo install -m 0600 -o 10001 -g 10001 /secure/path/wecom_v1.pem ./sidecars/wecom-msgaudit/keys/v1.pem
sudo install -m 0600 -o 10001 -g 10001 /secure/path/wecom_v2.pem ./sidecars/wecom-msgaudit/keys/v2.pem
```

Supported private key configuration environment variables:

- `WECOM_PRIVATE_KEY_DIR`: Directory scanned for `v<N>.pem`, `<N>.pem`, `*_v<N>.pem`, `*.key` (default in Docker: `/run/secrets/wecom-keys`).
- `WECOM_PRIVATE_KEY_FILE` + `WECOM_PRIVATE_KEY_VER`: Single private key file and its version number (default `1`).
- `WECOM_PRIVATE_KEYS_JSON`: JSON map of `{"1":"/path/to/v1.pem","2":"/path/to/v2.pem"}`.

The container runs as UID:GID `10001:10001`. Apply that numeric ownership to the host directory and PEMs, with modes `0700` and `0600` respectively. Compose mounts the directory read-only. Set `WECOM_KEYS_HOST_DIR` to use a different host directory with the same permissions.

---

## Building the Native Linux C SDK Bridge (`WECOM_SIDECAR_MODE=native`)

Tencent's proprietary SDK cannot be redistributed in this repository. Customers download the official **Linux x86-64 C SDK** from the WeCom Admin Console (*管理工具 → 会话内容存档 → SDK下载*) and place the files into `native/sdk/`:

```text
sidecars/wecom-msgaudit/native/sdk/
├── WeWorkFinanceSdk_C.h
└── libWeWorkFinanceSdk_C.so
```

Compile `native/wecom_bridge` on Linux x86-64 (or inside a `linux/amd64` container on Mac mini):

```bash
docker run --rm --platform=linux/amd64 \
  -v "$(pwd)/sidecars/wecom-msgaudit/native:/src" \
  -w /src \
  gcc:13-bookworm \
  make
```

This produces `sidecars/wecom-msgaudit/native/wecom_bridge` with `$ORIGIN/sdk` rpath. When rebuilding the Docker image (`docker compose -f sidecars/wecom-msgaudit/docker-compose.wecom.yml build`), the compiled binary is copied into `/app/native/wecom_bridge` and `libWeWorkFinanceSdk_C.so` is mounted read-only at `/app/native/sdk`.

### Runtime Environment Variables (Native Mode)

| Variable | Required | Description |
| --- | --- | --- |
| `WECOM_SIDECAR_MODE` | Yes | `native` (default) or `fixture` |
| `WECOM_SIDECAR_TOKEN` | Yes | Shared Bearer token between BriefDesk and Sidecar |
| `WECOM_CORP_ID` | Yes (native) | Enterprise WeChat Corp ID (`ww...`) |
| `WECOM_ARCHIVE_SECRET` | Yes (native) | MsgAudit Secret (会话内容存档专用 Secret) |
| `WECOM_PRIVATE_KEY_DIR` | Yes (native) | Directory containing `0600` versioned RSA private key PEMs |
| `WECOM_PROXY` / `WECOM_PROXY_PASSWD` | No | Optional outbound HTTP proxy required by Tencent IP allowlist |
| `WECOM_SDK_TIMEOUT_SEC` | No | Tencent SDK timeout in seconds (default `10`) |

---

## Running Offline Fixture Mode (`WECOM_SIDECAR_MODE=fixture`)

Run locally without Docker or Tencent's `.so` for development and automated integration testing:

```bash
WECOM_SIDECAR_MODE=fixture \
WECOM_SIDECAR_HOST=127.0.0.1 \
WECOM_SIDECAR_PORT=8787 \
WECOM_SIDECAR_TOKEN=dev-local-token \
WECOM_CORP_ID=ww_demo_corp \
WECOM_FIXTURE_FILE=./sidecars/wecom-msgaudit/fixtures/sample-chatdata.json \
node ./sidecars/wecom-msgaudit/src/start.mjs
```

Verify with `curl`:

```bash
curl -s http://127.0.0.1:8787/health

curl -s -X POST http://127.0.0.1:8787/getchatdata \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer dev-local-token" \
  -d '{"corpId":"ww_demo_corp","seq":0,"limit":50}'
```

Or run via Docker Compose (`linux/amd64` container on Mac mini or Linux):

```bash
docker network inspect briefdesk_internal >/dev/null 2>&1 || docker network create briefdesk_internal
WECOM_SIDECAR_MODE=fixture \
WECOM_SIDECAR_TOKEN=dev-local-token \
WECOM_CORP_ID=ww_demo_corp \
WECOM_FIXTURE_FILE=/app/fixtures/sample-chatdata.json \
docker compose -f sidecars/wecom-msgaudit/docker-compose.wecom.yml up --build
```

---

## Wiring into BriefDesk

Both the Sidecar Compose project and the BriefDesk TLS overlay attach to the external `briefdesk_internal` network. Create it once on the container host before starting either project.

Configure your BriefDesk WeCom connection with:

- `corpId`: `ww_your_corp_id`
- `sidecarUrl`: `http://127.0.0.1:8787` (Mac mini / host loopback) or `http://wecom-msgaudit:8787` (Docker internal network)
- `sidecarToken`: `<WECOM_SIDECAR_TOKEN>`
