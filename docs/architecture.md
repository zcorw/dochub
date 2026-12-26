# Rokid 多项目文档中台架构设计方案（定稿版）

## 1. 已确认的架构约束与核心定位

基于业务需求与交互约束，中台（下文简称 **DocHub**）的核心设计前提如下：

| 维度 | 已定方案 | 架构影响 |
| :--- | :--- | :--- |
| **接入方式** | **REST API + JavaScript SDK（带 `.d.ts` 类型）** | 对外提供强类型、低延迟的 RESTful API（OpenAPI 3.1）及轻量 **JS SDK（ESM/CJS 双产物 + 完整 TypeScript 类型定义）**，基于标准 `fetch`，零重依赖 |
| **用户与登录** | **中台统一账号体系 + Pocket ID（仅 PC/Web 端）** | PC/Web 配套端通过 **Pocket ID**（Passkey OIDC PKCE）无密码登录，配置极简；眼镜端完全不碰网页登录 |
| **眼镜端绑定方式** | **短码配对（Short Code Pairing）** | 眼镜端生成易读短码（如 `K7M9-4X`），用户在 PC 端登录中台后输入短码，**在同一页面直接选定目标 Notion 文章（或本地文档）一步完成绑定** |
| **核心文档操作** | **追加笔记 / 图文（Note & Media Append）** | 围绕「文本/Markdown + 图片附件」追加流优化，采用**本地先落盘 + 异步写回 Notion（Outbox）**，并防单页膨胀 |
| **部署方式** | **独立海外 VPS + 轻量 Docker Compose（复用宿主机 Nginx & Pocket ID）** | Compose 仅启 **4 个容器**（`portal`、`server(API+Worker同进程)`、`postgres`、`redis`），图片暂存本地卷由宿主机 Nginx 静态分发（代码层保留 `StorageAdapter` 与 `RUN_MODE` 开关，未来随时零改造拆 Worker 与切 S3/R2） |
| **长期演进** | **预留本地自建文档服务** | 中台本地库完整留存标准化图文数据，PC 端随时可将某绑定从 Notion 热切换为中台本地文档，眼镜端零感知、免重绑 |

---

## 2. 系统总体架构（海外一体化部署）

```mermaid
flowchart TD
    subgraph RokidSide["消费端: 多个 Rokid 项目与 PC 配套端"]
        R1["Rokid 项目 A (集成 DocHub SDK)"]
        R2["Rokid 项目 B (集成 DocHub SDK)"]
        R3["Rokid 项目 N (集成 DocHub SDK)"]
        Portal["PC 端中台工作台 (Next.js: 输入短码 / 绑定文章 / 本地文档)"]
    end

    subgraph AuthInfra["统一身份认证层 (Self-hosted)"]
        PocketID["Pocket ID (Passkey OIDC PKCE - 仅服务 PC/Web 端)"]
    end

    subgraph DocHubAPI["DocHub 核心服务端 (单容器进程: RUN_MODE=all, 未来可按需拆分)"]
        API["REST API 网关 (鉴权 / Project+Device+Slot 路由 / 限流)"]
        PairSvc["短码配对与设备会话服务 (Short Code生成 / 认领 / Token签发与吊销)"]
        UserSvc["账号与凭据服务 (Pocket ID JIT用户同步 / 加密Notion Token库)"]
        BindSvc["项目与文章绑定中心 (Project / Slot / 目标文章热切换)"]
        EntrySvc["图文写入内核 (Canonical Entry / 幂等落盘 / Outbox)"]
        MediaSvc["媒体资产服务 (StorageAdapter: 早期LocalDisk / 未来S3或R2)"]
        SyncW["内联 BullMQ Worker (同进程异步写回Notion / 按Token独立限流)"]
    end

    subgraph Providers["内容源适配层 (Provider SPI)"]
        NotionP["NotionOAuthProvider (用户级 OAuth 读写)"]
        LocalP["LocalNativeProvider (中台原生图文库 / 未来自建文档)"]
    end

    subgraph Storage["Docker Compose 内置持久化 (仅 2 个基础容器 + 本地媒体目录)"]
        PG[("PostgreSQL 16 (RLS行级隔离 / 元数据 / Canonical Entry / Outbox)")]
        Redis[("Redis 7 (短码TTL缓存 / BullMQ队列 / Token限流器)")]
        Disk[("本地媒体卷 ./data/uploads (由宿主机 Nginx 直接静态分发)")]
    end

    R1 & R2 & R3 -- "REST API + SDK (短码请求 + 图文追加)" --> API
    Portal -- "OIDC PKCE 登录" --> PocketID
    Portal --> API

    API --> PairSvc & UserSvc & BindSvc & EntrySvc & MediaSvc
    UserSvc -- "OIDC 回调 & JWKS" --> PocketID

    PairSvc --> Redis & PG
    BindSvc --> PG
    EntrySvc --> PG & Redis
    MediaSvc --> Disk & PG

    Redis --> SyncW
    SyncW --> NotionP & LocalP
    NotionP -- "HTTPS直连 Notion API" --> ExternalNotion["用户个人 Notion Workspace"]
    LocalP --> PG
```

---

## 3. 核心设计：「眼镜端生成短码 + PC 端输入短码绑定文章」

相比在眼镜端走 OAuth Device Code，由中台原生主导 **短码配对 + 选定文章一步完成**，体验最流畅且端侧零网页依赖。

### 3.1 完整配对与绑定时序

```mermaid
sequenceDiagram
    participant Glass as Rokid 眼镜项目 (SDK)
    participant Hub as DocHub 中台 API & Redis/PG
    participant PC as PC 浏览器 (中台 Web)
    participant PID as Pocket ID (id.yourdomain.com)
    participant Notion as Notion OAuth / API

    Note over Glass,Hub: Step 1: 眼镜端请求短码 (无需登录)
    Glass->>Hub: POST /v1/pairing/start (X-Project-Key, device_name, slot_key)
    Hub->>Hub: 生成展示短码 short_code (如 K7M9-4X, TTL 10分钟) + 私密 poll_token (256-bit)
    Hub-->>Glass: 返回 short_code (显示在眼镜HUD) + poll_token (仅存内存)

    Note over PC,Notion: Step 2: 用户在 PC 端登录中台并输入短码
    PC->>PID: 通过 Pocket ID (Passkey OIDC PKCE) 登录中台
    PID-->>PC: 登录成功，建立中台 Web Session
    PC->>Hub: POST /v1/pairing/lookup { short_code: "K7M9-4X" }
    Hub-->>PC: 返回待绑定信息 (Rokid项目名、设备名、申请时间、用户已有Notion页面列表)

    opt 若用户尚未授权 Notion
        PC->>Notion: 在 PC 端点击「连接我的 Notion」完成 OAuth 授权
        Notion-->>Hub: 回调并加密保存用户 Notion access_token
    end

    PC->>Hub: POST /v1/pairing/confirm { short_code, provider: "notion"|"local", target_page_id, write_strategy }
    Hub->>Hub: 原子核销短码，创建 DeviceBinding + TargetArticleBinding，签发项目级 Device Token

    Note over Glass,Hub: Step 3: 眼镜端轮询拿到最终凭证，立即开始写笔记
    Glass->>Hub: POST /v1/pairing/poll { poll_token }
    Hub-->>Glass: 返回 status: "confirmed" + access_token + refresh_token + bound_article_title
    Glass->>Glass: 持久化 Token，提示用户「已绑定到《XXX》」
```

### 3.2 短码配对的关键安全与体验设计

1. **双令牌防劫持（`short_code` 与 `poll_token` 分离）**：
   - `short_code`（例如 6 位 Crockford Base32 字符 `K7M9-4X`，剔除易混淆的 `0/O/1/I/L`）：仅用于人类在眼镜上看、在 PC 上输，**绝不用于轮询取票**。
   - `poll_token`（32 字节高熵随机串）：仅保存在发起请求的眼镜端内存中用于轮询，即使短码被旁人瞥见，攻击者也无法轮询偷走眼镜凭证。
2. **防暴力枚举与单次核销**：
   - 短码存 Redis，TTL 建议 **5~10 分钟**。
   - PC 端 `lookup/confirm` 接口对单个登录用户做严格限流（如 5 次/分钟），且对整个短码表限制错误尝试，配对确认后立即原子删除短码（单次有效）。
3. **「设备归属」与「绑定文章」解耦，支持 PC 端随时热切换**：
   - 眼镜端持有的 `access_token` 绑定的是 **`device_binding_id`**（代表「用户 U 的这台眼镜上的项目 P」），而不是写死某篇 Notion `page_id`。
   - 用户之后在 PC 端中台想把这副眼镜的笔记**换绑到另一篇 Notion 文章**，或者**切换成中台本地自建文档**，只需在 PC 端修改目标文章配置，**眼镜端完全不需要重新生成短码或重新配对**，下一条笔记立即写入新文章！
4. **一键吊销与状态回显**：
   - PC 端中台展示所有已绑定的 Rokid 项目/设备列表（含最后同步时间与目标文章名），支持一键「解绑/吊销」，眼镜端下次调用收到 `401 DEVICE_REVOKED` 时自动切回「生成新短码」界面。

---

## 4. 「图文追加」核心业务模型与写入管道

### 4.1 解决 Notion 单页膨胀的三种文章写入策略
在 PC 端输入短码并选定目标 Notion 文章（或 Database）时，中台支持三种写入策略（各 Rokid 项目可配置默认策略，用户也可按需调整）：

1. **`append_to_page`（直接追加到选定文章）**：直接调用 Notion `blocks.children.append` 往所选文章末尾追加带时间戳的图文块，最直观，适合明确对应某一篇具体文档的场景。
2. **`daily_subpage`（在选定文章/父页下按日自动建子页）**：自动按用户时区查找或创建 `YYYY-MM-DD` 子页并追加当天记录，避免长期高频记录导致单一 Notion 文章超过数千 Block 而卡顿。
3. **`entry_as_page`（每条笔记在选定 Database/父页下独立成页）**：适合每条记录较长（如一次完整会议/多图巡检）需要独立标题和标签归档的场景。

### 4.2 图文追加执行流（单步流式存盘 + Outbox 异步写回）

```mermaid
sequenceDiagram
    participant SDK as Rokid 项目 (DocHub SDK)
    participant Server as DocHub Server (API + 内联Worker)
    participant Disk as 本地媒体卷 (宿主机Nginx静态分发)
    participant PG as PostgreSQL (Entry + Outbox)
    participant Notion as 用户选定的 Notion 文章

    opt 如果包含图片/附件
        SDK->>Server: POST /v1/media/upload (multipart/form-data 流式上传)
        Server->>Disk: 通过 StorageAdapter 流式落盘 ./data/uploads/<uuid>.<ext>
        Server->>PG: 写入 media_assets (含公网 HTTPS URL)
        Server-->>SDK: 返回 asset_id & public_url
    end

    SDK->>Server: POST /v1/entries (Idempotency-Key + blocks + asset_ids)
    Server->>PG: 根据 Token 的 device_binding_id 查当前绑定的文章，写入 note_entries + outbox_jobs

    alt 当前绑定为 local_native (中台本地文档)
        Server-->>SDK: 201 Created (status: "synced", entry_id)
    else 当前绑定为 notion_oauth (用户 Notion 文章)
        Server-->>SDK: 202 Accepted (status: "queued", entry_id)
        Server->>PG: 同进程 BullMQ Worker 消费 outbox_job (按 user_provider_conn_id 限流 <= 2.5 req/s)
        Server->>Server: 将 Canonical Blocks + Nginx 永久图片 HTTPS URL 转为 Notion Blocks
        Server->>Notion: 写入目标文章 (blocks.children.append / pages.create)
        Notion-->>Server: 返回 external_page_id & block_ids
        Server->>PG: 更新状态为 synced；若 429 自动退避重试，若 401/404 通知 PC 端重授权或文章已被删
    end
```

### 4.3 标准化图文块模型（Canonical Note Blocks）
无论目标文章是 Notion 还是未来的本地自建文档，写入请求与本地存储统一采用简洁的 JSON 结构：

```json
{
  "title": "展台灵感记录",
  "occurred_at": "2026-12-26T10:30:00Z",
  "tags": ["硬件", "灵感"],
  "blocks": [
    { "type": "paragraph", "text": "在展台看到一款极轻的波导镜片方案，需要后续跟进供应商。" },
    { "type": "image", "asset_id": "ast_01J...", "caption": "现场拍摄样机" },
    { "type": "todo", "text": "周一整理供应商联系方式", "checked": false }
  ]
}
```

---

## 5. REST API 契约与 SDK 示例

### 5.1 核心 REST API 清单

| 角色 | Method & Path | 说明 |
| :--- | :--- | :--- |
| **眼镜端配对** | `POST /v1/pairing/start` | 携带 `X-Project-Key` 生成 `short_code` 与 `poll_token` |
| | `POST /v1/pairing/poll` | 眼镜端凭 `poll_token` 轮询配对结果，成功后拿回 `access_token` / `refresh_token` |
| | `POST /v1/auth/refresh` | 刷新眼镜端 `access_token` |
| **PC 端绑定** | `POST /v1/pairing/lookup` | PC 端登录用户提交短码，预览对应的 Rokid 项目与设备信息 |
| | `POST /v1/pairing/confirm` | 提交短码 + 选定的目标文章（Notion Page/DB 或本地文档）+ 写入策略，完成绑定 |
| | `GET /v1/bindings` | 查看当前用户所有已绑定的 Rokid 设备与文章列表 |
| | `PATCH /v1/bindings/:id` | **热切换目标文章**或修改写入策略（眼镜端免重绑） |
| | `DELETE /v1/bindings/:id` | 解绑并立即吊销对应眼镜设备 Token |
| **Notion 管理** | `GET /v1/providers/notion/oauth/start` | PC 端发起 Notion Public Integration OAuth 授权 |
| | `GET /v1/providers/notion/pages?q=...` | 搜索/列出用户已授权的 Notion 文章与 Database 供绑定选择 |
| **眼镜端写入** | `POST /v1/media/upload` | 单步流式上传图片，经 `StorageAdapter` 落盘本地卷（未来切 S3 时接口保持兼容或透明升级） |
| | `POST /v1/entries` | **核心接口**：向当前已绑定的文章追加图文笔记（带 `Idempotency-Key`；可选 `slot_key` 支持单项目多槽位） |
| | `GET /v1/entries` | 查询当前绑定下的历史图文记录及同步状态 |

### 5.2 JavaScript SDK 设计与使用示例（含完整 TypeScript `.d.ts` 类型定义）

- **交付形态**：独立包 `@dochub/sdk`，使用 `tsup` 编译输出 **ESM (`.mjs`) + CJS (`.cjs`) + 完整 TypeScript 声明文件 (`.d.ts`)**，基于标准 Web `fetch` 与 `FormData/Blob`，零重依赖，兼容 JS/TS 项目与主流运行时（Node.js / Bun / 浏览器 / JS 引擎）。
- **内置封装能力**：短码配对轮询、Access Token 过期自动 Refresh、自动生成 `Idempotency-Key`、统一的 `hub.media.upload()`（屏蔽底层本地上传或未来 S3 直传的差异）。

```js
import { DocHubClient } from '@dochub/sdk';

const hub = new DocHubClient({
  baseUrl: 'https://api.dochub.yourdomain.com',
  projectKey: process.env.DOCHUB_PROJECT_KEY,
  // 可选：注入持久化钩子，token 自动刷新时回调保存
  onTokensUpdated: (tokens) => saveToLocalStorage(tokens),
});

// --- 首次绑定流（眼镜端 HUD 显示短码，用户去 PC 端输入短码选文章） ---
const pairing = await hub.pairing.start({
  deviceName: 'Rokid Glasses #1',
  slotKey: 'default', // 单文章项目直接用 default，多文章项目可按需区分槽位
});
showOnGlassesHUD(`请在 PC 端输入绑定码: ${pairing.shortCode}`);

const bound = await hub.pairing.waitForConfirmation(pairing.pollToken, {
  intervalMs: 2500,
  timeoutMs: 300_000,
});
// bound: { accessToken, refreshToken, targetTitle: '我的 Rokid 灵感库' }
hub.setTokens(bound.accessToken, bound.refreshToken);

// --- 日常使用：追加图文笔记（眼镜端完全无需知道 article_id 或 Notion 细节） ---
const photo = await hub.media.upload({
  file: imageBlobOrBuffer,
  mimeType: 'image/jpeg',
});

await hub.entries.append({
  title: '路过展台记录',
  blocks: [
    { type: 'paragraph', text: '把语音转写和拍照合并为同一条图文卡片。' },
    { type: 'image', assetId: photo.assetId, caption: '现场拍照' },
  ],
});
```

---

## 6. 核心数据库模型（PostgreSQL + RLS）

```mermaid
erDiagram
    USER ||--o{ USER_PROVIDER_CONN : "authorizes"
    USER ||--o{ DEVICE_BINDING : "owns"
    PROJECT ||--o{ SLOT_DEF : "declares"
    PROJECT ||--o{ DEVICE_BINDING : "authenticates"
    SLOT_DEF ||--o{ DEVICE_BINDING : "targets"
    USER_PROVIDER_CONN ||--o{ DEVICE_BINDING : "writes via"
    DEVICE_BINDING ||--o{ NOTE_ENTRY : "records"
    NOTE_ENTRY ||--o{ OUTBOX_JOB : "dispatches"
    USER ||--o{ MEDIA_ASSET : "uploads"

    USER {
        uuid id PK
        string pocket_id_sub UK
        string email
        string display_name
        jsonb groups
        string timezone
        timestamp created_at
    }
    PROJECT {
        uuid id PK
        string project_key UK
        string name
        string secret_hash
        jsonb settings
    }
    SLOT_DEF {
        uuid id PK
        uuid project_id FK
        string slot_key
        string display_name
        string default_strategy
    }
    USER_PROVIDER_CONN {
        uuid id PK
        uuid user_id FK
        string provider_type
        string external_workspace_id
        string external_workspace_name
        bytea encrypted_access_token
        string status
    }
    DEVICE_BINDING {
        uuid id PK
        uuid owner_user_id FK
        uuid project_id FK
        uuid slot_def_id FK
        uuid provider_conn_id FK
        string device_name
        string refresh_token_hash
        string provider_type
        string write_strategy
        string external_target_id
        string external_target_title
        jsonb runtime_cache
        timestamp revoked_at
    }
    NOTE_ENTRY {
        uuid id PK
        uuid binding_id FK
        uuid owner_user_id
        string idempotency_key UK
        string title
        jsonb blocks
        jsonb tags
        string external_page_id
        string sync_status
        timestamp occurred_at
    }
    OUTBOX_JOB {
        uuid id PK
        uuid entry_id FK
        uuid owner_user_id
        uuid provider_conn_id FK
        string status
        int attempts
        text last_error
        timestamp next_retry_at
    }
    MEDIA_ASSET {
        uuid id PK
        uuid owner_user_id
        string sha256
        string storage_driver
        string storage_key
        string public_url
        string mime_type
        int size_bytes
    }
```

> [!NOTE]
> 临时短码（`short_code` ↔ `poll_token` ↔ `project_id / device_name / status`）属于短生命周期易失状态，直接存 **Redis（带 10 分钟 TTL）** 即可，无需污染 PostgreSQL 主库；配对确认瞬间再在 PostgreSQL 事务内落库 `DEVICE_BINDING`。

---

## 7. 技术栈选型与轻量级 Docker Compose 部署架构

### 7.1 推荐技术栈（TypeScript 全栈 Monorepo）
- **后端核心（API + 内联 Worker）**：**Fastify + TypeScript** + **Zod** + `@fastify/swagger`（自动输出 OpenAPI 3.1）；通过环境变量 `RUN_MODE=all | api | worker` 控制——早期 `all` 单进程运行最省内存，未来业务增长时零代码拆出独立 Worker 容器
- **数据库 & ORM**：**PostgreSQL 16-alpine**（开启 RLS 行级隔离）+ **Drizzle ORM**
- **短码缓存 & 异步队列**：**Redis 7-alpine + BullMQ**（短码 TTL 存储 + 按用户 Notion 连接独立限流）
- **媒体存储层（`StorageAdapter` 抽象）**：早期使用 `LocalDiskStorage`（写入宿主机挂载卷 `./data/uploads`，由宿主机现有 Nginx 直接静态分发，读取不走 Node.js）；代码层保留 `StorageAdapter` 接口，未来切外部 S3 / Cloudflare R2 或自建 MinIO 仅需更换驱动配置
- **认证 IdP**：直接复用宿主机已有 **Pocket ID**（仅需新建 1 个给 PC 端 Web 中台用的 OIDC PKCE Client）
- **PC 端工作台**：**Next.js (React) + Tailwind CSS + shadcn/ui**（standalone 精简模式打包）

### 7.2 独立 VPS 极简 4 容器 Docker Compose 编排

整套核心栈仅包含 **4 个容器**，闲置内存仅 **~250 ~ 380 MB**，全部端口仅绑定 `127.0.0.1` 交由宿主机现有 Nginx 反代：

| 容器服务 | 职责 | 端口绑定（仅宿主机回环）与持久化卷 |
| :--- | :--- | :--- |
| **`dochub-portal`** | Next.js PC 端工作台（Pocket ID 登录 / 短码绑定 / 设备管理 / 本地文档） | `127.0.0.1:3100:3000` |
| **`dochub-server`** | Fastify API + 内联 BullMQ Worker（`RUN_MODE=all`） | `127.0.0.1:4100:4000`；挂载 `./data/uploads:/app/uploads` |
| **`postgres`** | PostgreSQL 16 核心数据与 RLS 隔离存储 | 仅 Compose 内网 `5432`；卷 `pg_data` |
| **`redis`** | Redis 7（开启 AOF），存短码 TTL、队列与限流状态 | 仅 Compose 内网 `6379`；卷 `redis_data` |

#### 与宿主机已有 Nginx & Pocket ID 的对接清单
1. **宿主机 Nginx 反代（无需多开额外存储子域名，2 条域名即可起步）**：
   - `app.yourdomain.com` → `http://127.0.0.1:3100`（PC 端工作台）
   - `api.yourdomain.com`：
     - `location /media/` → `alias /path/to/dochub/data/uploads/;`（关闭 `autoindex off;`，加长缓存头，**图片访问直出 Nginx 零 Node 开销**，给 Notion 稳定抓取）
     - `location /` → `http://127.0.0.1:4100`（调大 `client_max_body_size 20m;` 供单步图片上传）
2. **宿主机 Pocket ID 对接**：
   - 在现有 Pocket ID 后台新增 1 个 OIDC Client，Callback URL 填 `https://app.yourdomain.com/api/auth/callback/pocket-id`。
   - 将 `POCKET_ID_ISSUER_URL`、`POCKET_ID_CLIENT_ID`、`POCKET_ID_CLIENT_SECRET` 写入本项目 `.env` 即可。

> [!IMPORTANT]
> **核心数据备份范围**：本项目所有持久化状态仅包含 PostgreSQL（`pg_data`）与本地图片目录（`./data/uploads`），宿主机一条定时脚本即可完成全量备份。

---

## 8. 向「未来本地自建文档服务」与高负载的平滑演进

1. **Phase 1（MVP 极简闭环）**：
   - 4 容器 Docker Compose 编排（Portal + Server(API+Worker) + PG + Redis，对接宿主机 Nginx & Pocket ID）+ 眼镜端短码生成/轮询 + PC 端输入短码选 Notion 文章绑定 + 本地卷图片上传 + `note_entries` 落盘与 Outbox 异步写回 Notion + `@dochub/sdk`（JS + `.d.ts`）。
2. **Phase 2（开箱即用本地文档）**：
   - 在 PC 端输入短码选择目标文章时，除了选 Notion 页面，增加 **「新建/选择中台本地文档」** 选项；在 PC 端直接浏览、搜索、导出 Markdown，没有 Notion 的用户零门槛可用。
3. **Phase 3（完整自建文档工作台）**：
   - 在 PC 端接入 **Tiptap / BlockNote** 块级编辑器，支持对本地文档进行富文本编辑、目录组织与 Notion 一键迁入本地；整个演进过程中，**眼镜端已绑定的所有 Rokid 项目零改代码、免重新配对**。
