# DocHub

面向多 Rokid 项目与多终端用户的文档中台（Document Hub），统一管理各项目向用户个人 Notion 文档或未来中台本地自建文档追加图文笔记的能力。

## 核心特性

- **多项目 × 多用户隔离**：通过 `User × Project × DeviceBinding (Slot)` 路由到用户专属文章，数据库层预留 PostgreSQL RLS 行级隔离。
- **眼镜端短码配对**：眼镜端无网页交互，只需生成短码（如 `K7M9-4X`）；用户在 PC 端通过 **Pocket ID**（Passkey OIDC）登录中台，输入短码并选定目标 Notion 文章（或本地文档）一步完成绑定，且支持 PC 端随时热切换目标文章而眼镜端免重绑。
- **低延迟图文追加**：采用本地先落盘 + Outbox 异步写回 Notion（按用户连接独立限流），图片经 `StorageAdapter` 流式存本地卷并由宿主机 Nginx 静态分发（未来可零代码切 S3/R2）。
- **轻量独立 VPS 部署**：复用宿主机现有 Nginx 与 Pocket ID，Docker Compose 仅运行 4 个核心容器（`portal`、`server(API+Worker同进程)`、`postgres`、`redis`）。
- **REST API + JavaScript SDK**：提供 OpenAPI 3.1 规范及零重依赖的 JS SDK（ESM/CJS + 完整 TypeScript `.d.ts` 类型定义）。
- **GitHub Actions 自动部署与 Agent 监控**：代码合入 `main` 后自动构建推送 GHCR 镜像、SSH 部署至海外 VPS 并执行 `/healthz` 健康校验；异常时自动输出容器日志供 AI Agent 监控排查与修复。

## 目录结构

```text
dochub/
├── apps/
│   ├── server/           # Fastify REST API + 内联 BullMQ Worker (RUN_MODE=all|api|worker)
│   └── portal/           # Next.js PC 端中台工作台 (Pocket ID 登录 / 短码绑定 / 设备管理)
├── packages/
│   ├── canonical-ast/    # 标准化图文块 Schema、校验器与转换工具
│   └── sdk/              # @zcorw/dochub-sdk (JavaScript ESM/CJS + TypeScript .d.ts)
├── deploy/               # 宿主机 Nginx 反代配置模板与 VPS 部署辅助脚本
├── docs/                 # 架构设计文档与技术规格
├── docker-compose.yml    # 4 容器核心部署编排
└── .github/workflows/    # CI 检查与 main 合入自动构建部署流水线
```

## 文档

- 详细架构设计：[docs/architecture.md](docs/architecture.md)
- 项目级 Agent 协作配置：[AGENTS.md](AGENTS.md)
