# BriefDesk 生产部署与运维手册

本手册对应开源版 `deploy/docker/` 的容器化生产交付路径（Docker Compose 同镜像分进程 + Caddy TLS 反向代理叠加层），使用 SQLite WAL 数据结构、Vault 原文文件库、AES-256-GCM 凭证/备份格式与 `src/cli.mjs` 运维命令。

---

## 目录清单

| 文件 | 用途 |
| --- | --- |
| [Dockerfile](../../deploy/docker/Dockerfile) | Linux x86-64 生产镜像（Node >=24.15.0，内置非 root 用户 `briefdesk`） |
| [docker-compose.yml](../../deploy/docker/docker-compose.yml) | 基础 Docker Compose（`api` 与 `worker` 同镜像分进程 + 持久卷） |
| [docker-compose.tls.yml](../../deploy/docker/docker-compose.tls.yml) | TLS 反向代理叠加层（`caddy` + 内网/VPN 端口绑定） |
| [Caddyfile](../../deploy/docker/Caddyfile) | Caddy v2 TLS 与安全头配置（支持内部 CA / 自动 ACME / 客户自备证书） |

---

## 一、Linux x86-64 Docker 交付与 TLS 反向代理

### 2.1 锁定 Node >= 24.15.0 镜像摘要（WAL 修复）

`deploy/docker/Dockerfile` 默认基于 `node:24.15.0-bookworm-slim`（含 SQLite WAL 并发修复）。客户正式交付前，请先拉取并记录精确 `sha256` 摘要，再用 `--build-arg` 固定构建基线：

```bash
# 1. 查询并锁定 linux/amd64 镜像摘要
docker pull --platform=linux/amd64 node:24.15.0-bookworm-slim
NODE_DIGEST=$(docker inspect --format='{{index .RepoDigests 0}}' node:24.15.0-bookworm-slim)
echo "Pinned base image: ${NODE_DIGEST}"

# 2. 使用固定摘要构建生产镜像
docker build \
  --platform=linux/amd64 \
  --build-arg "NODE_IMAGE=${NODE_DIGEST}" \
  -t briefdesk:0.1.0 \
  -f deploy/docker/Dockerfile \
  .
```

### 2.2 启动基础服务与 TLS 叠加层

默认仅监听回环或客户指定的内网 / VPN 网卡（`BRIEFDESK_TLS_BIND_ADDR`），避免意外暴露公网：

```bash
cp .env.example .env
# 在 .env 中填写模型密钥、BRIEFDESK_ADMIN_KEY、BRIEFDESK_REQUIRE_AUTH=true 等配置

# 仅本机/内网回环（无 TLS，适合前端已有客户 LB 终止 TLS）
docker compose -f deploy/docker/docker-compose.yml up -d

# 启用 Caddy TLS 反向代理叠加层（推荐单机交付）
docker network inspect briefdesk_internal >/dev/null 2>&1 || docker network create briefdesk_internal
BRIEFDESK_DOMAIN=briefdesk.internal \
BRIEFDESK_TLS_BIND_ADDR=10.20.0.15 \
BRIEFDESK_TLS_MODE=internal \
  docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml up -d
```

TLS 叠加层通过 `ports: !reset []` 清除 API 的宿主机明文端口映射。使用支持 `!reset` 的 Docker Compose v2。API、Worker、Caddy 和可选的 WeCom Sidecar 共用预建的 `briefdesk_internal` 网络。[Compose 叠加层文档](https://docs.docker.com/reference/compose-file/merge/#reset-value)

#### TLS 证书三种模式

1. **内网自签 CA（默认）**：设置 `BRIEFDESK_TLS_MODE=internal`，适用于无公网 DNS 的内网/VPN 域名；从 `caddy_data` 卷导出根证书分发到受管设备的系统信任存储，供浏览器使用。
2. **自动 ACME 证书**：若客户域名可由 Let's Encrypt 签发，设置 `BRIEFDESK_DOMAIN=briefdesk.corp.example.com` 与 `BRIEFDESK_TLS_MODE=ops@corp.example.com`。
3. **客户自备证书（PEM）**：将 `fullchain.pem` 与 `privkey.pem` 放入 `./deploy/docker/certs/`（或通过 `BRIEFDESK_TLS_CERTS_DIR` 指定宿主机只读目录），并将 `deploy/docker/Caddyfile` 中的 `tls` 行替换为：

```caddyfile
tls /etc/caddy/certs/fullchain.pem /etc/caddy/certs/privkey.pem
```

Caddy 配置使用 `admin off`。更新证书或 Caddyfile 后，先校验配置，再重启 Caddy。重启会短暂中断代理流量。[Caddy 管理接口文档](https://caddyserver.com/docs/caddyfile/options#admin)

```bash
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml \
  run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile && \
  docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml \
    restart caddy
```

### 2.3 完全私有化模型与出站阻断验收

按 `02-技术方案` §2 与 §5.6 验收私有推理零外发能力：

1. 将模型指向同机 Ollama（`BRIEFDESK_PROVIDER=ollama`，`OLLAMA_BASE_URL=http://host.docker.internal:11434`）或客户内网推理节点（`BRIEFDESK_PROVIDER=openai`，`OPENAI_BASE_URL=http://10.20.0.50:8000/v1`）。
2. 在宿主机防火墙或容器网络层阻断外网模型端点（例如拒绝 `api.deepseek.com`、`api.anthropic.com`、`api.openai.com` 出站连接，或为模型验收启用 `--internal` 隔离网络）：

```bash
# 示例：验证外网模型端点已阻断（预期连接失败）
docker compose -f deploy/docker/docker-compose.yml exec api \
  node -e "fetch('https://api.deepseek.com').then(()=>process.exit(1)).catch(()=>console.log('outbound blocked OK'))"

# 运行结构化模型预检（使用私有端点，预期 ok=true）
docker compose -f deploy/docker/docker-compose.yml exec api \
  node src/cli.mjs preflight --json

# 运行 Colin 基准样例评测（确认三阶段提取/归并/复核全部离线通过）
docker compose -f deploy/docker/docker-compose.yml exec api \
  node eval/run.mjs --provider "${BRIEFDESK_PROVIDER}" --json
```

---

## 三、运维手册：备份、版本化迁移、升级、回滚与卸载

### 3.1 加密一致性快照备份与干跑校验

恢复密钥（`BRIEFDESK_RECOVERY_KEY` 或 `--recovery-key-file`）必须独立于实例数据盘保管（如离线密码管理器或独立只读 KMS 挂载）：

```bash
# 创建 AES-256-GCM 加密快照（SQLite WAL VACUUM INTO + Vault + master.key + SHA-256 清单）
node src/cli.mjs backup \
  --data-dir /var/lib/briefdesk/data \
  --key-file /var/lib/briefdesk/keys/master.key \
  --out /var/lib/briefdesk/backups/manual-$(date +%Y%m%d-%H%M%S).bdbak \
  --recovery-key-file /etc/briefdesk/recovery.key

# 干跑校验（解密、验证 GCM 标签、每文件 SHA-256 与 SQLite PRAGMA integrity_check，不改动目标文件）
node src/cli.mjs verify-backup \
  --in /var/lib/briefdesk/backups/manual-20261212-090000.bdbak \
  --recovery-key-file /etc/briefdesk/recovery.key
```

### 3.2 版本化迁移与升级流程

`src/db/migrations.mjs` 与 `src/cli.mjs upgrade` 强制遵守「**先停写 -> 先生成加密快照 -> 再执行待定迁移 -> 写入 `migration_history`**」的顺序：

- **预览升级计划（不落盘、不修改数据库）**：

```bash
node src/cli.mjs upgrade \
  --dry-run \
  --data-dir /var/lib/briefdesk/data \
  --key-file /var/lib/briefdesk/keys/master.key \
  --backup-dir /var/lib/briefdesk/backups \
  --json
```

- **Docker Compose 升级**：

```bash
# 1. 先停 worker 与 api，保证 SQLite/Vault 处于静止状态
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml stop worker api

# 2. 使用新版镜像运行停机升级（自动创建升级前 .bdbak 快照再执行迁移）
docker compose -f deploy/docker/docker-compose.yml run --rm \
  -e BRIEFDESK_RECOVERY_KEY="${BRIEFDESK_RECOVERY_KEY}" \
  api node src/cli.mjs upgrade \
    --data-dir /var/lib/briefdesk/data \
    --key-file /var/lib/briefdesk/keys/master.key \
    --backup-dir /var/lib/briefdesk/backups

# 3. 拉起新版服务并确认健康检查通过
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml up -d
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml ps
```

### 3.3 不可逆迁移回滚（Rollback）

所有标注 `irreversible: true` 的迁移均不依赖有损反向 SQL，而是通过**升级前自动生成的加密快照（`.bdbak`）+ 旧版程序**实现完整无损回滚：

```bash
# 1. 停止当前版本服务
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml stop worker api

# 2. 先干跑校验升级前快照
# BACKUP_PATH 指向升级输出的 .bdbak 文件
node src/cli.mjs verify-backup \
  --in "$BACKUP_PATH" \
  --recovery-key-file /etc/briefdesk/recovery.key

# 3. 原子恢复 SQLite、Vault 与 master.key
node src/cli.mjs restore \
  --in "$BACKUP_PATH" \
  --target-db /var/lib/briefdesk/data/briefdesk.sqlite \
  --target-vault /var/lib/briefdesk/data/vault \
  --target-key-file /var/lib/briefdesk/keys/master.key \
  --recovery-key-file /etc/briefdesk/recovery.key

# 4. 切回旧版程序目录或旧版镜像标签并启动服务，验证 /api/v1/health
```

### 3.4 安全卸载（默认保留数据与备份）

卸载默认**只停服与清理程序/配置，不删除业务数据与加密备份**：

```bash
# 查看 CLI 卸载计划（列出待停服务、清理路径与保留路径）
node src/cli.mjs uninstall --dry-run --data-dir /var/lib/briefdesk/data --key-file /var/lib/briefdesk/keys/master.key

# Docker Compose 卸载（不加 -v 即保留所有持久卷数据与备份）
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.tls.yml down
```

如需连同历史 `.bdbak` 加密备份彻底销毁，必须由客户管理员在确认合规留存期后手动删除 `/var/lib/briefdesk/backups` 目录或对应的 Docker 备份卷。
