# DocHub 项目级开发与运维配置（AGENTS.md）

本文件仅记录 `zcorw/dochub` 项目专属的技术栈、目录结构、命令、部署方式与架构红线。

---

## 1. 技术栈与核心依赖

- **包管理与工程组织**：Node.js 22+（LTS，Docker 运行时使用 `node:22-alpine`）+ **npm workspaces**（Monorepo，零外部包管理器依赖）。
- **后端核心 (`apps/server`)**：TypeScript、Fastify、Zod、`@fastify/swagger`（OpenAPI 3.1）、Drizzle ORM、PostgreSQL 16、Redis 7、BullMQ、`@notionhq/client`。
  - 支持环境变量 `RUN_MODE=all | api | worker`：早期默认 `all` 同进程运行 API + 内联 Worker，未来可零代码拆出独立 Worker 容器。
- **PC 端工作台 (`apps/portal`)**：Next.js（App Router、`output: "standalone"`）、React、TypeScript、Tailwind CSS。
  - 登录认证复用宿主机已有的 **Pocket ID**（OIDC Authorization Code + PKCE）。
- **共享包 (`packages/canonical-ast`)**：Zod Schema、Canonical Note Blocks 定义与校验、Notion Block 转换逻辑。
- **客户端 SDK (`packages/sdk`)**：`@zcorw/dochub-sdk`，使用 `tsup` 编译输出 **ESM (`.mjs`) + CJS (`.cjs`) + TypeScript 声明文件 (`.d.ts`)**，基于标准 `fetch`，无重依赖，支持通过 `.github/workflows/publish-sdk.yml` 发布至 npmjs.org。

---

## 2. 目录结构

```text
dochub/
├── apps/
│   ├── server/               # Fastify API + 内联 BullMQ Worker + Drizzle Schema/Migrations
│   └── portal/               # Next.js PC 端中台（Pocket ID 登录、短码输入绑定、设备管理）
├── packages/
│   ├── canonical-ast/        # 统一图文块模型（Canonical Note Blocks）与转换器
│   └── sdk/                  # 对外发布的 JavaScript SDK（带 .d.ts 类型定义）
├── deploy/
│   ├── nginx.conf.example    # 宿主机 Nginx 反向代理与 /media/ 静态分发参考配置
│   └── vps-deploy.sh         # VPS 端拉取镜像、重启容器、健康检查与失败诊断脚本
├── docs/
│   └── architecture.md       # 定稿系统架构文档
├── docker-compose.yml        # 生产核心 4 容器编排（portal / server / postgres / redis）
├── docker-compose.dev.yml    # 本地开发依赖编排（仅 postgres + redis）
├── .env.example              # 环境变量配置模板
└── .github/workflows/
    ├── ci.yml                # PR & 分支校验（typecheck / lint / test / build）
    └── deploy.yml            # main 合入后自动构建 GHCR 镜像 + SSH 部署 VPS + 健康校验
```

---

## 3. 构建、检查与测试命令

在仓库根目录执行：

```bash
# 安装全部 workspace 依赖
npm ci

# 类型检查（全部 workspace）
npm run typecheck

# 代码规范检查
npm run lint

# 运行全部单元测试
npm run test

# 构建全部应用与包（canonical-ast -> sdk -> server -> portal）
npm run build

# 校验 Docker Compose 编排语法
docker compose --env-file .env.example config -q
```

---

## 4. 部署方式与 AI Agent 自动监控协议

### 4.1 VPS 部署拓扑（复用宿主机 Nginx 与 Pocket ID）
- Docker Compose 仅启动 4 个容器：`dochub-portal`（`127.0.0.1:3100`）、`dochub-server`（`127.0.0.1:4100`）、`postgres`（仅内网）、`redis`（仅内网）。
- 宿主机现有 Nginx 负责 HTTPS 与反代：
  - `app.<domain>` → `http://127.0.0.1:3100`
  - `api.<domain>` → `/media/` 直接静态映射到宿主机 `./data/uploads/`，其余路径反代 `http://127.0.0.1:4100`
- 宿主机现有 Pocket ID 提供 OIDC 登录，通过在 `.env` 配置 `POCKET_ID_ISSUER_URL` / `POCKET_ID_CLIENT_ID` / `POCKET_ID_CLIENT_SECRET` 接入。

### 4.2 GitHub Actions 自动部署流水线（`.github/workflows/deploy.yml`）
代码合并到 `main` 分支后自动触发：
1. **`build-and-push` Job**：构建并推送多阶段精简镜像至 GHCR：
   - `ghcr.io/zcorw/dochub-server:latest` 及 `:sha-<short>`
   - `ghcr.io/zcorw/dochub-portal:latest` 及 `:sha-<short>`
2. **`deploy-vps` Job**：
   - 若尚未配置 VPS Secrets（`VPS_HOST`、`VPS_USER`、`VPS_SSH_KEY`、`VPS_DEPLOY_PATH`），在 Step Summary 输出待配置提示并标记跳过，不误报构建失败。
   - 若已配置 Secrets，通过 SSH 同步 `docker-compose.yml` 与 `deploy/vps-deploy.sh` 到 VPS，拉取对应 `sha-<short>` 镜像执行 `docker compose up -d --remove-orphans`。
   - **部署后自动健康检查**：轮询验证 `http://127.0.0.1:4100/healthz` 与 `http://127.0.0.1:3100/api/health`（超时 60s）；若失败则自动抓取 `docker compose ps` 与最近 100 行容器日志输出到 Actions 日志，并保留明确退出码。

### 4.3 AI Agent 监控代码合并与 VPS 部署状态命令
合并 PR 到 `main` 后，AI Agent 必须通过以下只读/诊断命令跟踪部署闭环，发现失败时自动读取日志定位根因并创建修复分支/PR：

```bash
# 1. 查看最新 main 分支 deploy workflow 运行状态
gh run list --workflow=deploy.yml --branch=main --limit=5

# 2. 阻塞等待指定 run 完成并获取结论
gh run watch <run-id> --exit-status

# 3. 若部署或健康检查失败，提取完整失败日志（含 VPS 容器日志与健康检查响应）
gh run view <run-id> --log-failed

# 4. 查看结构化部署结果 JSON（便于判断哪个 job/step 失败）
gh run view <run-id> --json status,conclusion,jobs,url
```

---

## 5. 项目专属架构红线

1. **短码配对安全隔离**：`short_code`（展示给用户在 PC 端输入，6~8 位 Crockford Base32，存 Redis 10 分钟 TTL）与 `poll_token`（32 字节高熵密钥，仅眼镜端内存轮询使用）必须严格分离，单次核销并限制尝试频次。
2. **源无关数据模型**：所有图文记录必须以标准 Canonical Note Blocks 结构落盘在 `note_entries`，禁止让 REST API 或 `@zcorw/dochub-sdk` 暴露 Notion 私有 Block 结构，确保未来平滑切换到本地自建文档服务。
3. **凭据与租户隔离**：用户级 Notion OAuth `access_token` 必须经 AES-256-GCM 加密存储且永不下发给端侧；所有用户私有表必须保留 `owner_user_id` 并落实 PostgreSQL RLS 行级隔离。
4. **存储抽象**：所有媒体写入必须经由 `StorageAdapter` 接口（早期实现 `LocalDiskStorage`，写 `./data/uploads`），严禁在业务路由中硬编码本地路径或 S3 SDK。
5. **写入幂等与异步解耦**：`POST /v1/entries` 必须校验 `Idempotency-Key` 并先落库写入 Outbox，禁止在 HTTP 请求线程中同步阻塞等待 Notion API。
