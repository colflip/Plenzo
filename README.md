# Plenzo

[![version](https://img.shields.io/badge/version-1.0.0-blue.svg?style=flat-square)](https://github.com/colflip/plenzo) [![license](https://img.shields.io/badge/license-CC--BY--NC--4.0-green.svg?style=flat-square)](https://github.com/colflip/plenzo/blob/master/LICENSE) [![node](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg?style=flat-square)](https://nodejs.org) [![express](https://img.shields.io/badge/express-4.18.x-000000.svg?style=flat-square)](https://expressjs.com) [![postgresql](https://img.shields.io/badge/postgresql-supported-336791.svg?style=flat-square)](https://www.postgresql.org)

一款面向复杂资源配置的 **AI-Native** 决策与调度引擎，基于 `PostgreSQL`，`JWT` 无状态认证，*RBAC* 多角色权限控制。

前后端分离：`Express.js` 服务端遵循 **Routes → Controllers → Services → DB** 四层分层；客户端为原生 ES Modules *无构建* SPA，采用 *Glassmorphism* 设计语言。面向*教师*、*学生*、*管理员*提供差异化功能——时段管理、课程确认、调度编排、冲突检测、费用与数据导出。`JWT + Bcrypt` 认证经 httpOnly Cookie 下发并带令牌纪元；安全层集成 `Helmet`、`CORS` 白名单、`Joi` 校验、分级限流与 SSRF 护栏。

**✨ AI 功能**：**LLM Tool Calling** 架构，经统一适配器与协议翻译层支持多供应商、多端点故障转移及自定义网关。内置 **16 个工具函数**，覆盖调度、查询、统计与管理；写入采用「预览与确认」。助手支持 Vision API 多模态输入、自适应多轮上下文（`AI_HISTORY_TURNS`）与会话持久化。

数据模型遵循 `3NF`，核心实体为 `teachers`、`students`、`course_sessions`（成对视角由视图 `v_session_pairs` 提供），外键维护引用完整性。一场课 = 一条 `course_sessions` 记录，参与者存于 `teachers`/`students` 两个 JSONB 数组；时段采用时间区间建模，审计表以 `Provenance Tracking` 保障可追溯。`SchemaHelper` 动态结构检测 + `JSONB` 灵活扩展；连接以 `pg` 连接池为主，错误时回退 Neon HTTP 并内置熔断。

```
plenzo/
├── api/
│   └── index.js                  # Vercel Serverless 入口
├── workers/plenzo-router/        # Cloudflare Worker 统一入口（主备回退）
├── src/server/
│   ├── app.js                    # Express 应用（启动即跑迁移）
│   ├── controllers/              # 请求处理（admin/ai/auth/export/schedule/…）
│   ├── routes/                   # 路由注册
│   ├── services/                 # 业务逻辑（AI、调度、费用等）
│   │   └── export/               # 数据导出管线 + 水印资产
│   ├── validators/               # Joi 校验
│   ├── middleware/               # 认证、RBAC、限流、校验、响应信封
│   ├── db/                       # 连接池、迁移、schema.sql
│   │   └── migrations/           # 增量迁移 SQL
│   ├── domain/                   # 领域核心（日历、类型转换）
│   ├── jobs/                     # 定时任务（scheduler、状态流转）
│   ├── utils/                    # 工具与 SSRF 护栏
│   ├── data/                     # AI 模型清单
│   └── __tests__/                # 服务端测试
├── public/                       # 前端 SPA（无构建）
│   ├── admin/ student/ teacher/  # 三端 dashboard.html
│   ├── js/
│   │   ├── core/                 # api-client、event-bus、sync-guards
│   │   ├── components/           # 弹窗、导出、费用管理
│   │   ├── modules/              # admin/ student/ teacher/ shared/
│   │   ├── utils/
│   │   └── libs/                 # chart.umd、html2canvas
│   ├── css/core/ css/modules/
│   ├── assets/                   # 字体、logo、背景
│   └── index.html  404.html
├── tests/                        # unit / frontend / integration / performance
├── scripts/                      # 迁移、环境变量、资产生成脚本
├── docs/                         # 架构 / API / 部署文档
├── package.json  vercel.json
└── LICENSE  README.md
```

## 技术栈

| 模块 | 技术栈 |
| :--- | :--- |
| 前端 | Native JavaScript ES Modules（无构建）+ Static HTML SPA + CSS3 Glassmorphism |
| 服务端 | Node.js + Express.js + RESTful API + 统一响应信封 |
| 数据库 | PostgreSQL + `pg` Pool（连接类错误回退 Neon HTTP）+ JSONB + 视图 `v_session_pairs` |
| 认证与权限 | JWT（httpOnly Cookie + 令牌纪元）+ Bcrypt + RBAC 三级权限 |
| AI | OpenAI-compatible / Anthropic Messages + Tool Calling + Vision + 多端点故障转移 |
| 数据导出 | ExcelJS（6 工作表富文本）+ CSV + html2canvas + Clipboard API |
| 数据同步 | API Client + Event Bus + Request Guards + Client-side Cache |
| 定时任务 | node-cron（常驻进程）/ Vercel Cron（Serverless） |
| 安全 | Helmet + CORS 白名单 + Joi + express-rate-limit + SSRF 护栏 |
| 部署 | Vercel / Render + Cloudflare Worker 统一入口（主备自动回退） |
| 测试 | Jest + node:test（Workers） |

本项目基于 [CC BY-NC 4.0](./LICENSE) 开源。

---

An **AI-Native** decision and scheduling engine for complex resource allocation — `PostgreSQL`, `JWT` stateless auth, *RBAC* multi-role access control.

Decoupled: an `Express.js` server in four layers (**Routes → Controllers → Services → DB**), and a native ES Modules *buildless* SPA with *Glassmorphism* design. Differentiated features for *Teachers*, *Students*, and *Administrators* — availability, course confirmation, scheduling, conflict detection, fees, and export. `JWT + Bcrypt` via httpOnly cookie with a token epoch; `Helmet`, CORS allow-list, `Joi`, rate limiting, SSRF guard.

**✨ AI Features**: **LLM Tool Calling** via a unified adapter and protocol-translation layer — multi-provider, multi-endpoint failover, custom gateways. **16 tools** span scheduling, queries, statistics, and management; writes use preview-and-confirm. Vision API input, adaptive multi-turn context (`AI_HISTORY_TURNS`), session persistence.

Data model follows `3NF`; core entities `teachers`, `students`, `course_sessions` (pair view via `v_session_pairs`), foreign keys enforce integrity. One session = one `course_sessions` row, participants in JSONB arrays. Scheduling uses temporal intervals; audit tables track provenance. `SchemaHelper` + `JSONB` for dynamic schema; `pg` pool with Neon HTTP fallback and circuit breaker.

Released under [CC BY-NC 4.0](./LICENSE).

---

![Traffic Stats](https://raw.githubusercontent.com/colflip/github-profile-repo-analytics/output/generated/traffic_chart.svg)
