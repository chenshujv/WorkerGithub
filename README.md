# GithubM-Worker
a github api app which work on worker and use worker's network to avoid somewhere's F**king network.
Thanks to Project GithubM,Which our project based on.
GithubM:https://github.com/qq5855144/GitHubM


[中文](#zh) · [English](#en) · [Français](#fr) · [Русский](#ru)

一个 Cloudflare Worker、一个 `index.js`，同时提供 GitHub 出网网关、模型转发与访问统计。本文档有四种语言，内容一致，代码块与变量名不翻译。

One Cloudflare Worker, one `index.js`, serving a GitHub egress gateway, a model relay and visit statistics. Four languages, identical content; code blocks and identifiers are left untranslated.


---

<a id="zh"></a>

## 中文

一个 Cloudflare Worker，一个 `index.js`，同时承担三件事：

| 入口 | 作用 | 有状态 |
|---|---|---|
| `/gh/**` | GitHub 出口网关：把 `api.github.com` 等六类上游换成固定边缘出口，并按身份限额 | 是（`QuotaGuard`） |
| `/v1/chat/completions` | 模型转发：DeepSeek / OpenAI / Gemini / 通义 / GitHub Models / OpenRouter / 自建 / Workers AI，SSE 原样透传 | 是（按 IP 计数） |
| `/v1/hit` `/v1/summary` `/v1/export` `/v1/achievements` | 访问统计（原 `githubm-stats` 的能力，路径与行为不变） | 是（`StatsCounter`） |

- 单文件：1479 行，55.72 KiB（gzip 13.77 KiB），零运行时依赖
- 一次部署：没有第二个 Worker、没有独立代理项目、没有构建步骤
- 可降级：只上传 `index.js` 也能跑，只是不限额、统计返回 503

### 1. 它解决的问题

浏览器直连 GitHub 有三个绕不过的坎：

1. **出口不可控**——校园网、运营商、代理都会影响 `api.github.com` 的可用性，而客户端无法更换出口 IP
2. **无法限额**——每个页面自己拼请求，没法做「每人每天多少」的统计算
3. **限流只能干等**——GitHub 返回 403/429 时只能按 `x-ratelimit-reset` 死等到下一小时

把请求交给边缘 Worker 后：出口变成 Cloudflare 节点，配额在 Worker 里先判后扣，超额直接 `429` 并说明原因，前端立刻提示而不是进入 65 分钟等待。

### 2. 请求怎么走

```
浏览器 ──► Worker（isolate，路由无状态）
              │
              ├─ /gh/**                ──► api / graphql / uploads / raw / gist / media / codeload / objects / release
              │      └─ 预扣点数 ────────────► QUOTA DO（每用户一个实例 + global）
              ├─ /v1/chat/completions  ──► 各家模型端点（SSE 透传）
              │      └─ 预扣请求数 ──────────► QUOTA DO（每 IP 哈希 + global）
              └─ /v1/**                ──► STATS DO
                                          ▲
                       每天 03:17 UTC cron ┘ 清理过期行与分钟桶
```

一次 `/gh/api/...` 读请求的完整顺序：

1. `OPTIONS` 在本机直接回，不触达上游
2. 读 `Authorization`，Token 哈希 → 用户（缓存 600 秒），未命中才调一次 `/user`
3. 向 `QuotaGuard` 预扣点数（读 1 / 写 2 / GraphQL 5 / 上传 3 / 下载 1）。先判后扣在 DO 单实例内串行，并发不会超扣
4. 按白名单挑请求头转发，`Authorization` 只给 `api` / `graphql` / `uploads`
5. `fetch` 上游，30 秒超时，302 在边缘跟完（zipball、Release 附件不落到浏览器）
6. 回程按白名单透传响应头，`api` 响应强制 `Cache-Control: no-store`
7. body 流式回传。workerd 不允许「流式 body + Content-Length」，所以**只有 HEAD 才回传长度**

下载类请求额外做字节计数：`TransformStream` 边下发边累加，流结束后在 `waitUntil` 里把真实字节写回 DO。所以下一个请求的 `X-Gateway-Bytes-Remaining` 会变小。

### 3. 路由表

`<base>` 是 Worker 地址（`workers.dev`、自定义域或 Pages 转发域名）。

| 路径 | 上游 | 方法 | 成本（点） | 带 Token |
|---|---|---|---|---|
| `/gh/api/<REST 路径>` | `api.github.com` | 任意 | 读 1 / 写 2 | 是 |
| `/gh/graphql` | `api.github.com/graphql` | POST | 5 | 是 |
| `/gh/uploads/<路径>` | `uploads.github.com` | 任意 | 3 | 是 |
| `/gh/raw/<owner>/<repo>/...` | `raw.githubusercontent.com` | GET/HEAD | 1 | 否 |
| `/gh/gist/...` | `gist.githubusercontent.com` | GET/HEAD | 1 | 否 |
| `/gh/media/...` | `media.githubusercontent.com` | GET/HEAD | 1 | 否 |
| `/gh/codeload/...` | `codeload.github.com` | GET/HEAD | 1 | 否 |
| `/gh/objects/...` | `objects.githubusercontent.com` | GET/HEAD | 1 | 否 |
| `/gh/release/<o>/<r>/{releases/download,archive,raw,info}/...` | `github.com` | GET/HEAD | 1 | 否 |
| `/gh/status` | 本地额度快照 | GET | 0 | 是 |
| `/v1/chat/completions` | provider 决定 | POST | 1 + 字节 | 模型 Key |
| `/v1/hit` | 统计 | POST | 0 | 是 |
| `/v1/summary` | 统计 | GET | 0 | 是 |
| `/v1/export` | 统计导出 | GET | 0 | `STATS_SECRET` |
| `/v1/achievements` | 统计 | GET | 0 | 是 |
| `/health` | 健康检查 | GET | 0 | 否 |

**上游域名写死在代码里**，不解析用户传入的 URL（`custom` 模型除外，且必须落在 `ALLOWED_UPSTREAMS` 白名单），所以它不会变成开放代理。

### 4. 额度

按身份存两份计数，外加一个 `global` 实例，均为**北京时间自然日**重置。

| 维度 | 默认 | 变量 |
|---|---|---|
| 单人每日点数 | 3000 | `GATEWAY_DAILY_POINTS` |
| 单人每分钟点数 | 60 | `GATEWAY_MINUTE_POINTS` |
| 单人每日下载字节 | 200 MB | `GATEWAY_DAILY_BYTES` |
| 全站每日点数 | 300000 | `GATEWAY_GLOBAL_DAILY_POINTS` |
| 全站每分钟点数 | 6000 | `GATEWAY_GLOBAL_MINUTE_POINTS` |
| 全站每日字节 | 20 GB | `GATEWAY_GLOBAL_DAILY_BYTES` |
| 单 IP 每日模型请求 | 300 | `LLM_DAILY_REQUESTS` |
| 单 IP 每分钟模型请求 | 20 | `LLM_MINUTE_REQUESTS` |
| 单 IP 每日模型字节 | 200 MB | `LLM_DAILY_BYTES` |
| 全站每日模型请求 | 20000 | `LLM_GLOBAL_DAILY_REQUESTS` |
| 全站每分钟模型请求 | 1200 | `LLM_GLOBAL_MINUTE_REQUESTS` |
| 全站每日模型字节 | 20 GB | `LLM_GLOBAL_DAILY_BYTES` |
| 单请求体上限 | 25 MB | `GATEWAY_MAX_BODY_BYTES` |
| 上游超时 | 30 s | `GATEWAY_TIMEOUT_MS` |

**任意一项写 `"0"` 表示不限制。** 自己一个人用时建议日额度设 0、只在分钟维度留个上限防死循环。

每分钟桶只保留最近 10 次，日表只保留当天，过期数据由 cron 清理。

### 5. 响应头与错误体

每个网关 / 模型响应都带：

```text
X-Gateway-Endpoint: worker
X-Gateway-Quota-Scope: user | global
X-Gateway-Quota-Limit / -Used / -Remaining / -Reset      # Reset 为 epoch 秒
X-Gateway-Burst-Limit / -Remaining / -Reset
X-Gateway-Bytes-Limit / -Remaining
```

超额返回 `429`，并带 `X-Gateway-Quota-Reason: daily | minute | bytes`：

```json
{
  "ok": false,
  "error": "quota_exceeded",
  "scope": "user",
  "reason": "daily",
  "message": "你的账号今日的网关请求额度已用尽，请明天再试或改用直连。",
  "retryAfterMs": 3600000,
  "quota": { "limit": 3000, "used": 3000, "remaining": 0 }
}
```

前端只把「带 `X-Gateway-Quota-Reason` 的 429」当作网关超额；GitHub 自己的 403/429 仍走原有重试逻辑，两者不会混淆。

### 6. 环境变量

**Secret（唯一）**

```bash
npx wrangler secret put STATS_SECRET   # ≥32 位随机串
```

同时用于额度键哈希与 `/v1/export` 鉴权。**设过就别改**——改了历史额度键与统计全部对不上，等于清零。

**开关类**

| 变量 | 默认 | 说明 |
|---|---|---|
| `GATEWAY_DISABLED` | 未设 | 设 `1` 全部 `/gh/**` 返回 503，一键回滚直连 |
| `GATEWAY_ALLOW_ANON_ASSETS` | 未设 | 设 `1` 才允许无 Token 拉下载类资源 |
| `GATEWAY_ALLOWED_ORIGINS` | `*` | 允许的 Origin，逗号分隔；`*` 或空=不限制 |
| `ALLOWED_UPSTREAMS` | 空 | `custom` 模型允许的上游域名，逗号分隔；空=禁用 |

其余额度变量见第 4 节，直接写在 `wrangler.toml` 的 `[vars]` 里，也可以部署后在控制台 Variables 改，即时生效。

### 7. 部署

### 方式一：wrangler（推荐）

```bash
cd worker
npm install
npx wrangler secret put STATS_SECRET
npx wrangler deploy
```

会自动创建 `StatsCounter`（迁移 `v1`）、`QuotaGuard`（迁移 `v2`）两个 SQLite Durable Object，并注册每天 03:17 UTC 的清理 cron。**迁移只许追加新 tag，不要改已有 tag。**

### 方式二：只要一个文件

把 `index.js` 贴进控制台（或 `npx wrangler deploy index.js --name githubm-edge`）也能跑：

| 能力 | 没有绑定时的表现 |
|---|---|
| `/health`、`/gh/**`、`/v1/chat/completions` | 正常，但**不限额** |
| `/v1/hit` `/summary` `/export` `/achievements` | `503 stats_binding_missing` |

要限额和统计，就必须带 `wrangler.toml` 里的两个 DO 绑定与迁移，没有替代方案。

### 入口地址

- 默认：`https://<name>.<子域>.workers.dev`
- 该账号 `workers.dev` 返回 `1101` 时，两种绕法：绑自定义域（`[[routes]]` + `custom_domain = true`），或用 `stats-pages/` 的 Pages 项目做 Service Binding 透明转发

### 8. 本地运行

```bash
cd worker
npm install
npx wrangler dev --port 8787
```

本地回环允许 `http://`，线上必须 `https://`。Durable Object 在本地用 SQLite 模拟，数据在 `.wrangler/state`（已 gitignore）。

### 9. 前端接入

```bash
VITE_GATEWAY_URL=https://gh.example.com pnpm build
```

或者运行时覆盖，不用重新构建：

```js
localStorage.setItem('githubm_gateway_base', 'https://gh.example.com'); // 配了即默认启用
localStorage.setItem('githubm_gateway_enabled', '0');                   // 关掉回直连
```

启用后 GitHub 请求与 AI 请求都从 Worker 出网；`custom` 类型模型保持直连，除非用户在设置里显式填了代理地址。

### 10. 验证清单

```bash
BASE=https://gh.example.com
curl -s -o /dev/null -w '%{http_code}\n' $BASE/health                      # 200
curl -s -o /dev/null -w '%{http_code}\n' $BASE/gh/status                   # 401（匿名不给快照）
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS $BASE/v1/chat/completions   # 204
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/status               # 额度 JSON
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/api/zen              # 200，点数减 1
```

### 11. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 所有请求 503 | `GATEWAY_DISABLED=1` | 删掉该变量重新部署 |
| `401 missing_authorization` | 没带 Token（或 `Authorization` 被前端吞掉） | 检查请求头 |
| `403 forbidden_upstream` | `/gh/release/...` 后面不是四类允许路径 | 检查路径 |
| `429 reason=minute` | 触发每分钟桶 | 等 `retryAfterMs`，或调高 `*_MINUTE_*` |
| `429 reason=bytes` | 当日字节额度用尽 | 调高 `*_BYTES` 或设 `0` |
| `503 stats_binding_missing` | 没绑 `STATS` | 用完整 `wrangler.toml` 部署 |
| 额度一直是满额、超额也不拦 | 没绑 `QUOTA` | 同上 |
| `1101` / `1042` | 该账号 `workers.dev` 路由异常 | 绑自定义域或走 Pages 转发 |
| 统计页空白 | 换过 Worker 名，DO 是新命名空间 | 数据不会迁移，属预期 |

### 12. 安全边界

- 上游域名写死，不做任意 URL 转发，不成为开放代理
- Token 只用于 `api` / `graphql` / `uploads`，下载类请求一律剥离，避免落到 CDN 日志
- 不保存请求体、不保存 Token，只存计数；Worker 侧无持久日志
- 私有响应 `Cache-Control: no-store`，CDN 不留副本
- `custom` 模型上游必须显式加入 `ALLOWED_UPSTREAMS`
- **`cloudflare` 通道不校验凭据**，走 `env.AI`，地址泄露即等于 AI 额度泄露——不用就别绑 `[ai]`

### 13. 它不负责的

- **Markdown 远程图片、用户头像、成就图标**仍由浏览器直连 GitHub CDN：`<img>` 带不了 `Authorization`，改写等于把 Token 交给第三方
- **git 协议**（clone / push over HTTPS）：应用只做 zip 下载，不做 git 传输
- **缓存优化**：`no-store` 是拿延迟换「额度准确」，回退页面可能重拉

### 14. 文件结构

```
worker/
├── index.js        # 全部逻辑；内部按注释分 7 段
├── wrangler.toml   # DO 绑定、迁移、cron、默认额度
├── package.json    # 只依赖 wrangler
└── README.md       # 本文档，中文 / English / Français / Русский 四语合一
```

`index.js` 分段顺序：工具层（CORS / JSON / 哈希 / 额度头）→ 身份 → `QuotaGuard` → GitHub 网关 → 模型转发 → 访问统计 → 路由入口。文件末尾统一导出 `StatsCounter`、`QuotaGuard`。


---

<a id="en"></a>

## English

One Cloudflare Worker, one `index.js`, three jobs at once:

| Entry point | Purpose | Stateful |
|---|---|---|
| `/gh/**` | GitHub egress gateway: routes `api.github.com` and five other upstreams through a fixed edge egress, with per-identity quotas | Yes (`QuotaGuard`) |
| `/v1/chat/completions` | Model relay: DeepSeek / OpenAI / Gemini / Qwen / GitHub Models / OpenRouter / custom / Workers AI, SSE passed through untouched | Yes (counted per IP) |
| `/v1/hit` `/v1/summary` `/v1/export` `/v1/achievements` | Visit statistics (the former `githubm-stats`, same paths, same behaviour) | Yes (`StatsCounter`) |

- Single file: 1479 lines, 55.72 KiB (13.77 KiB gzipped), zero runtime dependencies
- One deployment: no second Worker, no separate proxy project, no build step
- Degrades gracefully: `index.js` alone still runs — just without quotas, and statistics return 503

### 1. What problem it solves

A browser talking to GitHub directly hits three walls:

1. **Egress is out of your control** — campus networks, ISPs and proxies all affect `api.github.com`, and a client cannot change its own egress IP
2. **No way to cap usage** — every page builds its own requests, so there is no per-user accounting
3. **Rate limits mean dead waiting** — a 403/429 from GitHub can only be waited out until `x-ratelimit-reset`

With an edge Worker in front: egress becomes a Cloudflare node, quotas are checked and deducted before the request leaves, and exceeding them returns `429` with a reason, so the UI can say so immediately instead of waiting out a 65-minute window.

### 2. Request flow

```
Browser ──► Worker (isolate, stateless routing)
              │
              ├─ /gh/**                ──► api / graphql / uploads / raw / gist / media / codeload / objects / release
              │      └─ reserve points ──────► QUOTA DO (one instance per user + global)
              ├─ /v1/chat/completions  ──► model endpoints (SSE passthrough)
              │      └─ reserve request ─────► QUOTA DO (per IP hash + global)
              └─ /v1/**                ──► STATS DO
                                          ▲
                      daily 03:17 UTC cron ┘ purge expired rows and minute buckets
```

A single `GET /gh/api/...` in order:

1. `OPTIONS` answers locally, never reaching upstream
2. Read `Authorization`, hash the token to a user (cached 600 s), call `/user` only on a miss
3. Reserve points from `QuotaGuard` (read 1 / write 2 / GraphQL 5 / upload 3 / download 1). Check-then-deduct runs serially inside one DO instance, so concurrency cannot overspend
4. Forward an allow-listed set of request headers; `Authorization` only goes to `api` / `graphql` / `uploads`
5. `fetch` upstream with a 30 s timeout; 302s are followed at the edge (zipballs and release assets never hit the browser)
6. Pass back an allow-listed set of response headers; `api` responses are forced to `Cache-Control: no-store`
7. Stream the body back. workerd rejects "streaming body + Content-Length", so **only HEAD responses carry a length**

Download routes additionally count bytes: a `TransformStream` accumulates while streaming, and on flush the real byte count is written back to the DO inside `waitUntil`. That is why `X-Gateway-Bytes-Remaining` shrinks on the next request.

### 3. Routes

`<base>` is the Worker address (`workers.dev`, a custom domain, or a Pages forwarding domain).

| Path | Upstream | Methods | Cost (points) | Sends token |
|---|---|---|---|---|
| `/gh/api/<REST path>` | `api.github.com` | any | read 1 / write 2 | yes |
| `/gh/graphql` | `api.github.com/graphql` | POST | 5 | yes |
| `/gh/uploads/<path>` | `uploads.github.com` | any | 3 | yes |
| `/gh/raw/<owner>/<repo>/...` | `raw.githubusercontent.com` | GET/HEAD | 1 | no |
| `/gh/gist/...` | `gist.githubusercontent.com` | GET/HEAD | 1 | no |
| `/gh/media/...` | `media.githubusercontent.com` | GET/HEAD | 1 | no |
| `/gh/codeload/...` | `codeload.github.com` | GET/HEAD | 1 | no |
| `/gh/objects/...` | `objects.githubusercontent.com` | GET/HEAD | 1 | no |
| `/gh/release/<o>/<r>/{releases/download,archive,raw,info}/...` | `github.com` | GET/HEAD | 1 | no |
| `/gh/status` | local quota snapshot | GET | 0 | yes |
| `/v1/chat/completions` | chosen provider | POST | 1 + bytes | model key |
| `/v1/hit` | statistics | POST | 0 | yes |
| `/v1/summary` | statistics | GET | 0 | yes |
| `/v1/export` | statistics export | GET | 0 | `STATS_SECRET` |
| `/v1/achievements` | statistics | GET | 0 | yes |
| `/health` | health check | GET | 0 | no |

**Upstream hosts are hard-coded.** User-supplied URLs are never resolved — the only exception is the `custom` model provider, whose host must appear in `ALLOWED_UPSTREAMS`. It cannot become an open proxy.

### 4. Quotas

Two counters per identity plus one `global` instance, all resetting at **Beijing midnight**.

| Dimension | Default | Variable |
|---|---|---|
| Points per user per day | 3000 | `GATEWAY_DAILY_POINTS` |
| Points per user per minute | 60 | `GATEWAY_MINUTE_POINTS` |
| Download bytes per user per day | 200 MB | `GATEWAY_DAILY_BYTES` |
| Points site-wide per day | 300000 | `GATEWAY_GLOBAL_DAILY_POINTS` |
| Points site-wide per minute | 6000 | `GATEWAY_GLOBAL_MINUTE_POINTS` |
| Bytes site-wide per day | 20 GB | `GATEWAY_GLOBAL_DAILY_BYTES` |
| Model requests per IP per day | 300 | `LLM_DAILY_REQUESTS` |
| Model requests per IP per minute | 20 | `LLM_MINUTE_REQUESTS` |
| Model bytes per IP per day | 200 MB | `LLM_DAILY_BYTES` |
| Model requests site-wide per day | 20000 | `LLM_GLOBAL_DAILY_REQUESTS` |
| Model requests site-wide per minute | 1200 | `LLM_GLOBAL_MINUTE_REQUESTS` |
| Model bytes site-wide per day | 20 GB | `LLM_GLOBAL_DAILY_BYTES` |
| Max request body | 25 MB | `GATEWAY_MAX_BODY_BYTES` |
| Upstream timeout | 30 s | `GATEWAY_TIMEOUT_MS` |

**Any value set to `"0"` means unlimited.** For solo use, set daily limits to 0 and keep only a per-minute ceiling as a runaway guard.

Minute buckets keep the last 10 entries; daily tables keep only the current day; expired data is purged by cron.

### 5. Response headers and error body

Every gateway / model response carries:

```text
X-Gateway-Endpoint: worker
X-Gateway-Quota-Scope: user | global
X-Gateway-Quota-Limit / -Used / -Remaining / -Reset      # Reset is epoch seconds
X-Gateway-Burst-Limit / -Remaining / -Reset
X-Gateway-Bytes-Limit / -Remaining
```

Exceeding a quota returns `429` with `X-Gateway-Quota-Reason: daily | minute | bytes`:

```json
{
  "ok": false,
  "error": "quota_exceeded",
  "scope": "user",
  "reason": "daily",
  "message": "你的账号今日的网关请求额度已用尽，请明天再试或改用直连。",
  "retryAfterMs": 3600000,
  "quota": { "limit": 3000, "used": 3000, "remaining": 0 }
}
```

The frontend treats only a 429 carrying `X-Gateway-Quota-Reason` as a gateway quota error; GitHub's own 403/429 keep the existing retry path, so the two never get confused.

### 6. Environment variables

**Secret (the only one)**

```bash
npx wrangler secret put STATS_SECRET   # >= 32 random characters
```

Used both as the quota-key hash salt and as `/v1/export` authorisation. **Set it once and never change it** — changing it invalidates every quota key and all statistics, effectively a reset.

**Switches**

| Variable | Default | Meaning |
|---|---|---|
| `GATEWAY_DISABLED` | unset | `1` makes every `/gh/**` return 503 — a one-flag rollback to direct access |
| `GATEWAY_ALLOW_ANON_ASSETS` | unset | `1` allows token-less download requests |
| `GATEWAY_ALLOWED_ORIGINS` | `*` | Allowed origins, comma-separated; `*` or empty means unrestricted |
| `ALLOWED_UPSTREAMS` | empty | Hosts allowed for the `custom` model provider, comma-separated; empty disables it |

The quota variables from section 4 live in `[vars]` in `wrangler.toml`, or can be edited in the dashboard after deployment and take effect immediately.

### 7. Deployment

### Option 1: wrangler (recommended)

```bash
cd worker
npm install
npx wrangler secret put STATS_SECRET
npx wrangler deploy
```

This creates two SQLite Durable Objects — `StatsCounter` (migration `v1`) and `QuotaGuard` (migration `v2`) — and registers the daily 03:17 UTC cleanup cron. **Migrations may only append new tags; never edit an existing tag.**

### Option 2: one file only

Pasting `index.js` into the dashboard (or `npx wrangler deploy index.js --name githubm-edge`) also works:

| Capability | Behaviour without bindings |
|---|---|
| `/health`, `/gh/**`, `/v1/chat/completions` | work, but **no quotas** |
| `/v1/hit` `/summary` `/export` `/achievements` | `503 stats_binding_missing` |

Quotas and statistics require the two DO bindings and migrations from `wrangler.toml`; there is no alternative.

### Entry address

- Default: `https://<name>.<subdomain>.workers.dev`
- If `workers.dev` on your account returns `1101`, either bind a custom domain (`[[routes]]` + `custom_domain = true`) or use the `stats-pages/` Pages project as a Service Binding pass-through

### 8. Running locally

```bash
cd worker
npm install
npx wrangler dev --port 8787
```

Loopback may use `http://`; production must use `https://`. Durable Objects are emulated locally with SQLite, with state under `.wrangler/state` (gitignored).

### 9. Wiring up the frontend

```bash
VITE_GATEWAY_URL=https://gh.example.com pnpm build
```

Or override at runtime without rebuilding:

```js
localStorage.setItem('githubm_gateway_base', 'https://gh.example.com'); // configured means enabled
localStorage.setItem('githubm_gateway_enabled', '0');                   // switch back to direct
```

Once enabled, both GitHub requests and AI requests leave through the Worker; `custom` models stay direct unless the user explicitly configured a proxy address.

### 10. Verification checklist

```bash
BASE=https://gh.example.com
curl -s -o /dev/null -w '%{http_code}\n' $BASE/health                      # 200
curl -s -o /dev/null -w '%{http_code}\n' $BASE/gh/status                   # 401 (no snapshot without a token)
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS $BASE/v1/chat/completions   # 204
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/status               # quota JSON
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/api/zen              # 200, one point deducted
```

### 11. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Everything returns 503 | `GATEWAY_DISABLED=1` | remove the variable and redeploy |
| `401 missing_authorization` | no token sent (or `Authorization` stripped by the frontend) | check request headers |
| `403 forbidden_upstream` | path after `/gh/release/...` is not one of the four allowed forms | check the path |
| `429 reason=minute` | per-minute bucket exhausted | wait `retryAfterMs`, or raise `*_MINUTE_*` |
| `429 reason=bytes` | daily byte quota exhausted | raise `*_BYTES` or set `0` |
| `503 stats_binding_missing` | `STATS` not bound | deploy with the full `wrangler.toml` |
| Quota always reads full, nothing is ever blocked | `QUOTA` not bound | same as above |
| `1101` / `1042` | `workers.dev` routing broken on this account | bind a custom domain or forward via Pages |
| Statistics page is empty | the Worker was renamed, so the DO namespace is new | data does not migrate; this is expected |

### 12. Security boundaries

- Upstream hosts are hard-coded; no arbitrary URL forwarding, so it is not an open proxy
- The token is only sent to `api` / `graphql` / `uploads`; download routes always strip it so it never lands in CDN logs
- No request bodies, no tokens stored — only counters; no persistent logs on the Worker side
- Private responses are `Cache-Control: no-store`, so nothing is left in CDN caches
- `custom` model upstreams must be explicitly listed in `ALLOWED_UPSTREAMS`
- **The `cloudflare` channel checks no credentials** and spends `env.AI` — leaking the address equals leaking your Workers AI quota. Don't bind `[ai]` if you don't use it

### 13. What it does not cover

- **Remote Markdown images, user avatars, achievement icons** still load from GitHub CDNs in the browser: `<img>` cannot carry `Authorization`, and rewriting the URL would hand the token to a third party
- **The git protocol** (clone / push over HTTPS): the app only does zip downloads, not git transport
- **Cache optimisation**: `no-store` trades latency for accurate quota accounting, so going back a page may refetch

### 14. File layout

```
worker/
├── index.js        # all logic; internally split into 7 commented sections
├── wrangler.toml   # DO bindings, migrations, cron, default quotas
├── package.json    # depends on wrangler only
└── README.md       # this document, in Chinese / English / French / Russian
```

Section order inside `index.js`: helpers (CORS / JSON / hashing / quota headers) → identity → `QuotaGuard` → GitHub gateway → model relay → statistics → router. `StatsCounter` and `QuotaGuard` are exported at the end of the file.


---

<a id="fr"></a>

## Français

Un seul Worker Cloudflare, un seul `index.js`, trois rôles à la fois :

| Point d'entrée | Rôle | Avec état |
|---|---|---|
| `/gh/**` | Passerelle de sortie GitHub : `api.github.com` et cinq autres amonts sortent par une adresse de périphérie fixe, avec des quotas par identité | Oui (`QuotaGuard`) |
| `/v1/chat/completions` | Relais de modèles : DeepSeek / OpenAI / Gemini / Qwen / GitHub Models / OpenRouter / personnalisé / Workers AI, flux SSE transmis tel quel | Oui (compté par IP) |
| `/v1/hit` `/v1/summary` `/v1/export` `/v1/achievements` | Statistiques de visites (l'ancien `githubm-stats`, mêmes chemins, même comportement) | Oui (`StatsCounter`) |

- Fichier unique : 1479 lignes, 55,72 Kio (13,77 Kio gzip), aucune dépendance à l'exécution
- Un seul déploiement : pas de second Worker, pas de projet proxy séparé, pas d'étape de build
- Dégradation propre : `index.js` seul fonctionne encore — simplement sans quotas, et les statistiques renvoient 503

### 1. Le problème résolu

Un navigateur qui appelle GitHub directement bute sur trois obstacles :

1. **La sortie réseau n'est pas maîtrisée** — réseaux universitaires, opérateurs et proxys conditionnent la disponibilité de `api.github.com`, et un client ne peut pas changer son IP de sortie
2. **Aucun plafonnement possible** — chaque page construit ses propres requêtes, impossible de tenir une comptabilité par utilisateur
3. **La limitation impose l'attente** — face à un 403/429 de GitHub, il ne reste qu'à attendre `x-ratelimit-reset`

Avec un Worker en périphérie : la sortie devient un nœud Cloudflare, les quotas sont vérifiés puis débités avant l'envoi, et un dépassement renvoie `429` avec un motif, que l'interface peut afficher immédiatement au lieu d'attendre 65 minutes.

### 2. Parcours d'une requête

```
Navigateur ──► Worker (isolate, routage sans état)
                 │
                 ├─ /gh/**                ──► api / graphql / uploads / raw / gist / media / codeload / objects / release
                 │      └─ débit de points ────► QUOTA DO (une instance par utilisateur + global)
                 ├─ /v1/chat/completions  ──► points d'accès des modèles (SSE tel quel)
                 │      └─ débit de requête ───► QUOTA DO (par hachage d'IP + global)
                 └─ /v1/**                ──► STATS DO
                                             ▲
                     cron quotidien 03:17 UTC ┘ purge des lignes expirées et des seaux minute
```

Déroulé d'un `GET /gh/api/...` :

1. `OPTIONS` répond localement, sans toucher l'amont
2. Lecture de `Authorization`, hachage du jeton vers un utilisateur (cache 600 s), appel à `/user` seulement en cas d'absence
3. Débit de points via `QuotaGuard` (lecture 1 / écriture 2 / GraphQL 5 / envoi 3 / téléchargement 1). Vérification puis débit s'exécutent en série dans une seule instance DO : pas de dépassement concurrent
4. Transfert d'une liste blanche d'en-têtes de requête ; `Authorization` n'est transmis qu'à `api` / `graphql` / `uploads`
5. `fetch` vers l'amont, délai de 30 s, les 302 sont suivis en périphérie (zipballs et pièces jointes de release n'atteignent jamais le navigateur)
6. Retour d'une liste blanche d'en-têtes de réponse ; les réponses `api` sont forcées en `Cache-Control: no-store`
7. Le corps est renvoyé en flux. workerd refuse « corps en flux + Content-Length », donc **seules les réponses HEAD portent une longueur**

Les routes de téléchargement comptent en plus les octets : un `TransformStream` accumule pendant la diffusion, et à la fermeture le total réel est réécrit dans le DO via `waitUntil`. C'est pourquoi `X-Gateway-Bytes-Remaining` diminue à la requête suivante.

### 3. Table des routes

`<base>` est l'adresse du Worker (`workers.dev`, domaine personnalisé ou domaine de redirection Pages).

| Chemin | Amont | Méthodes | Coût (points) | Transmet le jeton |
|---|---|---|---|---|
| `/gh/api/<chemin REST>` | `api.github.com` | quelconque | lecture 1 / écriture 2 | oui |
| `/gh/graphql` | `api.github.com/graphql` | POST | 5 | oui |
| `/gh/uploads/<chemin>` | `uploads.github.com` | quelconque | 3 | oui |
| `/gh/raw/<owner>/<repo>/...` | `raw.githubusercontent.com` | GET/HEAD | 1 | non |
| `/gh/gist/...` | `gist.githubusercontent.com` | GET/HEAD | 1 | non |
| `/gh/media/...` | `media.githubusercontent.com` | GET/HEAD | 1 | non |
| `/gh/codeload/...` | `codeload.github.com` | GET/HEAD | 1 | non |
| `/gh/objects/...` | `objects.githubusercontent.com` | GET/HEAD | 1 | non |
| `/gh/release/<o>/<r>/{releases/download,archive,raw,info}/...` | `github.com` | GET/HEAD | 1 | non |
| `/gh/status` | instantané local des quotas | GET | 0 | oui |
| `/v1/chat/completions` | fournisseur choisi | POST | 1 + octets | clé du modèle |
| `/v1/hit` | statistiques | POST | 0 | oui |
| `/v1/summary` | statistiques | GET | 0 | oui |
| `/v1/export` | export des statistiques | GET | 0 | `STATS_SECRET` |
| `/v1/achievements` | statistiques | GET | 0 | oui |
| `/health` | contrôle de santé | GET | 0 | non |

**Les hôtes amont sont figés dans le code.** Aucune URL fournie par l'utilisateur n'est résolue — seule exception : le fournisseur `custom`, dont l'hôte doit figurer dans `ALLOWED_UPSTREAMS`. Il ne peut pas devenir un proxy ouvert.

### 4. Quotas

Deux compteurs par identité, plus une instance `global`, tous remis à zéro à **minuit heure de Pékin**.

| Dimension | Valeur par défaut | Variable |
|---|---|---|
| Points par utilisateur et par jour | 3000 | `GATEWAY_DAILY_POINTS` |
| Points par utilisateur et par minute | 60 | `GATEWAY_MINUTE_POINTS` |
| Octets téléchargés par utilisateur et par jour | 200 Mo | `GATEWAY_DAILY_BYTES` |
| Points pour tout le site par jour | 300000 | `GATEWAY_GLOBAL_DAILY_POINTS` |
| Points pour tout le site par minute | 6000 | `GATEWAY_GLOBAL_MINUTE_POINTS` |
| Octets pour tout le site par jour | 20 Go | `GATEWAY_GLOBAL_DAILY_BYTES` |
| Requêtes de modèle par IP et par jour | 300 | `LLM_DAILY_REQUESTS` |
| Requêtes de modèle par IP et par minute | 20 | `LLM_MINUTE_REQUESTS` |
| Octets de modèle par IP et par jour | 200 Mo | `LLM_DAILY_BYTES` |
| Requêtes de modèle pour tout le site par jour | 20000 | `LLM_GLOBAL_DAILY_REQUESTS` |
| Requêtes de modèle pour tout le site par minute | 1200 | `LLM_GLOBAL_MINUTE_REQUESTS` |
| Octets de modèle pour tout le site par jour | 20 Go | `LLM_GLOBAL_DAILY_BYTES` |
| Taille maximale du corps | 25 Mo | `GATEWAY_MAX_BODY_BYTES` |
| Délai amont | 30 s | `GATEWAY_TIMEOUT_MS` |

**Toute valeur à `"0"` signifie « illimité ».** En usage personnel, mettez les limites journalières à 0 et gardez seulement un plafond par minute comme garde-fou.

Les seaux minute conservent les 10 dernières entrées, les tables journalières uniquement le jour courant ; le cron purge le reste.

### 5. En-têtes de réponse et corps d'erreur

Chaque réponse passerelle / modèle porte :

```text
X-Gateway-Endpoint: worker
X-Gateway-Quota-Scope: user | global
X-Gateway-Quota-Limit / -Used / -Remaining / -Reset      # Reset en secondes epoch
X-Gateway-Burst-Limit / -Remaining / -Reset
X-Gateway-Bytes-Limit / -Remaining
```

Un dépassement renvoie `429` avec `X-Gateway-Quota-Reason: daily | minute | bytes` :

```json
{
  "ok": false,
  "error": "quota_exceeded",
  "scope": "user",
  "reason": "daily",
  "message": "你的账号今日的网关请求额度已用尽，请明天再试或改用直连。",
  "retryAfterMs": 3600000,
  "quota": { "limit": 3000, "used": 3000, "remaining": 0 }
}
```

Le frontend ne considère comme dépassement de passerelle que les 429 portant `X-Gateway-Quota-Reason` ; les 403/429 de GitHub suivent le mécanisme de nouvelle tentative existant, les deux ne se confondent jamais.

### 6. Variables d'environnement

**Secret (le seul)**

```bash
npx wrangler secret put STATS_SECRET   # >= 32 caractères aléatoires
```

Sert à la fois de sel pour le hachage des clés de quota et d'autorisation pour `/v1/export`. **Définissez-le une fois, ne le changez plus** : le changer invalide toutes les clés de quota et toutes les statistiques, autrement dit une remise à zéro.

**Interrupteurs**

| Variable | Défaut | Rôle |
|---|---|---|
| `GATEWAY_DISABLED` | non définie | `1` fait renvoyer 503 à tout `/gh/**` — retour au direct en un drapeau |
| `GATEWAY_ALLOW_ANON_ASSETS` | non définie | `1` autorise les téléchargements sans jeton |
| `GATEWAY_ALLOWED_ORIGINS` | `*` | Origines autorisées, séparées par des virgules ; `*` ou vide = aucune restriction |
| `ALLOWED_UPSTREAMS` | vide | Hôtes autorisés pour le fournisseur `custom`, séparés par des virgules ; vide = désactivé |

Les variables de quota de la section 4 se placent dans `[vars]` de `wrangler.toml`, ou se modifient dans la console après déploiement (effet immédiat).

### 7. Déploiement

### Option 1 : wrangler (recommandé)

```bash
cd worker
npm install
npx wrangler secret put STATS_SECRET
npx wrangler deploy
```

Cela crée deux Durable Objects SQLite — `StatsCounter` (migration `v1`) et `QuotaGuard` (migration `v2`) — et enregistre le cron de nettoyage quotidien à 03:17 UTC. **Les migrations ne peuvent qu'ajouter de nouveaux tags ; ne modifiez jamais un tag existant.**

### Option 2 : un seul fichier

Coller `index.js` dans la console (ou `npx wrangler deploy index.js --name githubm-edge`) fonctionne aussi :

| Capacité | Comportement sans bindings |
|---|---|
| `/health`, `/gh/**`, `/v1/chat/completions` | fonctionnent, mais **sans quotas** |
| `/v1/hit` `/summary` `/export` `/achievements` | `503 stats_binding_missing` |

Les quotas et les statistiques exigent les deux bindings DO et les migrations de `wrangler.toml` ; il n'existe pas d'alternative.

### Adresse d'entrée

- Par défaut : `https://<name>.<sous-domaine>.workers.dev`
- Si `workers.dev` renvoie `1101` sur votre compte, deux solutions : lier un domaine personnalisé (`[[routes]]` + `custom_domain = true`), ou utiliser le projet Pages `stats-pages/` comme relais via Service Binding

### 8. Exécution locale

```bash
cd worker
npm install
npx wrangler dev --port 8787
```

La boucle locale autorise `http://` ; la production exige `https://`. Les Durable Objects sont émulés localement avec SQLite, l'état résidant dans `.wrangler/state` (ignoré par git).

### 9. Branchement du frontend

```bash
VITE_GATEWAY_URL=https://gh.example.com pnpm build
```

Ou surcharge à l'exécution, sans reconstruire :

```js
localStorage.setItem('githubm_gateway_base', 'https://gh.example.com'); // configuré = activé
localStorage.setItem('githubm_gateway_enabled', '0');                   // retour au direct
```

Une fois activé, les requêtes GitHub et les requêtes IA sortent par le Worker ; les modèles `custom` restent en direct sauf si l'utilisateur a explicitement renseigné une adresse de proxy.

### 10. Liste de vérification

```bash
BASE=https://gh.example.com
curl -s -o /dev/null -w '%{http_code}\n' $BASE/health                      # 200
curl -s -o /dev/null -w '%{http_code}\n' $BASE/gh/status                   # 401 (pas d'instantané sans jeton)
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS $BASE/v1/chat/completions   # 204
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/status               # JSON des quotas
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/api/zen              # 200, un point débité
```

### 11. Dépannage

| Symptôme | Cause | Correctif |
|---|---|---|
| Tout renvoie 503 | `GATEWAY_DISABLED=1` | supprimer la variable et redéployer |
| `401 missing_authorization` | jeton absent (ou `Authorization` supprimé par le frontend) | vérifier les en-têtes |
| `403 forbidden_upstream` | le chemin après `/gh/release/...` n'est pas l'une des quatre formes autorisées | vérifier le chemin |
| `429 reason=minute` | seau minute épuisé | attendre `retryAfterMs`, ou augmenter `*_MINUTE_*` |
| `429 reason=bytes` | quota d'octets journalier épuisé | augmenter `*_BYTES` ou mettre `0` |
| `503 stats_binding_missing` | `STATS` non lié | déployer avec le `wrangler.toml` complet |
| Le quota affiche toujours le maximum, rien n'est bloqué | `QUOTA` non lié | idem |
| `1101` / `1042` | routage `workers.dev` défaillant sur ce compte | lier un domaine ou passer par Pages |
| Page de statistiques vide | Worker renommé, donc nouvel espace de noms DO | les données ne migrent pas, c'est attendu |

### 12. Limites de sécurité

- Hôtes amont figés, aucun transfert d'URL arbitraire : ce n'est pas un proxy ouvert
- Le jeton n'est transmis qu'à `api` / `graphql` / `uploads` ; les routes de téléchargement le retirent toujours pour qu'il n'apparaisse jamais dans les journaux CDN
- Aucun corps de requête ni jeton stocké, seulement des compteurs ; pas de journal persistant côté Worker
- Les réponses privées sont en `Cache-Control: no-store`, rien ne reste en cache CDN
- Les amonts `custom` doivent être explicitement inscrits dans `ALLOWED_UPSTREAMS`
- **Le canal `cloudflare` ne vérifie aucun identifiant** et consomme `env.AI` : une fuite d'adresse équivaut à une fuite de votre quota Workers AI. Ne liez pas `[ai]` si vous ne l'utilisez pas

### 13. Ce qu'il ne couvre pas

- **Images Markdown distantes, avatars, icônes de succès** restent chargés depuis les CDN GitHub par le navigateur : `<img>` ne peut pas porter `Authorization`, et réécrire l'URL reviendrait à confier le jeton à un tiers
- **Le protocole git** (clone / push via HTTPS) : l'application ne fait que des téléchargements zip
- **L'optimisation du cache** : `no-store` échange de la latence contre une comptabilité exacte, un retour arrière peut donc recharger

### 14. Arborescence

```
worker/
├── index.js        # toute la logique ; 7 sections commentées
├── wrangler.toml   # bindings DO, migrations, cron, quotas par défaut
├── package.json    # dépend uniquement de wrangler
└── README.md       # ce document, en chinois / anglais / français / russe
```

Ordre des sections dans `index.js` : utilitaires (CORS / JSON / hachage / en-têtes de quota) → identité → `QuotaGuard` → passerelle GitHub → relais de modèles → statistiques → routeur. `StatsCounter` et `QuotaGuard` sont exportés en fin de fichier.


---

<a id="ru"></a>

## Русский

Один Cloudflare Worker, один `index.js`, три задачи одновременно:

| Точка входа | Назначение | С состоянием |
|---|---|---|
| `/gh/**` | Шлюз исходящих запросов к GitHub: `api.github.com` и ещё пять апстримов выходят через фиксированный адрес периферии, с квотами по личности | Да (`QuotaGuard`) |
| `/v1/chat/completions` | Прокси моделей: DeepSeek / OpenAI / Gemini / Qwen / GitHub Models / OpenRouter / свой / Workers AI, поток SSE передаётся как есть | Да (учёт по IP) |
| `/v1/hit` `/v1/summary` `/v1/export` `/v1/achievements` | Статистика посещений (бывший `githubm-stats`, те же пути и поведение) | Да (`StatsCounter`) |

- Один файл: 1479 строк, 55,72 КиБ (13,77 КиБ в gzip), без зависимостей во время работы
- Одно развёртывание: второго Worker нет, отдельного прокси-проекта нет, шага сборки нет
- Мягкая деградация: один `index.js` тоже работает — просто без квот, а статистика отвечает 503

### 1. Какую задачу решает

Прямое обращение браузера к GitHub упирается в три стены:

1. **Исходящий адрес не контролируется** — кампусная сеть, оператор и прокси влияют на доступность `api.github.com`, а клиент не может сменить свой исходящий IP
2. **Нельзя ограничить расход** — каждая страница собирает запросы сама, поштучного учёта по пользователю нет
3. **Лимиты означают ожидание** — при 403/429 от GitHub остаётся только ждать `x-ratelimit-reset`

С Worker на периферии: исходящий адрес становится узлом Cloudflare, квота проверяется и списывается до отправки, при превышении возвращается `429` с причиной, и интерфейс сообщает об этом сразу, а не через 65 минут ожидания.

### 2. Путь запроса

```
Браузер ──► Worker (isolate, маршрутизация без состояния)
              │
              ├─ /gh/**                ──► api / graphql / uploads / raw / gist / media / codeload / objects / release
              │      └─ списание баллов ────► QUOTA DO (экземпляр на пользователя + global)
              ├─ /v1/chat/completions  ──► точки доступа моделей (SSE как есть)
              │      └─ списание запроса ───► QUOTA DO (по хешу IP + global)
              └─ /v1/**                ──► STATS DO
                                          ▲
                     cron в 03:17 UTC ежедневно ┘ очистка просроченных строк и минутных корзин
```

Порядок обработки одного `GET /gh/api/...`:

1. `OPTIONS` отвечает локально, не доходя до апстрима
2. Читается `Authorization`, токен хешируется в пользователя (кеш 600 с), `/user` вызывается только при промахе
3. У `QuotaGuard` резервируются баллы (чтение 1 / запись 2 / GraphQL 5 / загрузка 3 / скачивание 1). Проверка и списание идут последовательно в одном экземпляре DO, поэтому параллельные запросы не могут перерасходовать квоту
4. Пересылается белый список заголовков запроса; `Authorization` передаётся только в `api` / `graphql` / `uploads`
5. `fetch` к апстриму, таймаут 30 с, ответы 302 дорабатываются на периферии (zipball и вложения релизов не доходят до браузера)
6. Обратно передаётся белый список заголовков ответа; для `api` принудительно ставится `Cache-Control: no-store`
7. Тело отдаётся потоком. workerd не допускает «потоковое тело + Content-Length», поэтому **длину содержат только ответы HEAD**

На маршрутах скачивания дополнительно считаются байты: `TransformStream` накапливает их по ходу отдачи, а при закрытии реальный объём записывается в DO внутри `waitUntil`. Поэтому `X-Gateway-Bytes-Remaining` на следующем запросе уменьшается.

### 3. Таблица маршрутов

`<base>` — адрес Worker (`workers.dev`, собственный домен или домен пересылки Pages).

| Путь | Апстрим | Методы | Стоимость (баллы) | Передаёт токен |
|---|---|---|---|---|
| `/gh/api/<путь REST>` | `api.github.com` | любые | чтение 1 / запись 2 | да |
| `/gh/graphql` | `api.github.com/graphql` | POST | 5 | да |
| `/gh/uploads/<путь>` | `uploads.github.com` | любые | 3 | да |
| `/gh/raw/<owner>/<repo>/...` | `raw.githubusercontent.com` | GET/HEAD | 1 | нет |
| `/gh/gist/...` | `gist.githubusercontent.com` | GET/HEAD | 1 | нет |
| `/gh/media/...` | `media.githubusercontent.com` | GET/HEAD | 1 | нет |
| `/gh/codeload/...` | `codeload.github.com` | GET/HEAD | 1 | нет |
| `/gh/objects/...` | `objects.githubusercontent.com` | GET/HEAD | 1 | нет |
| `/gh/release/<o>/<r>/{releases/download,archive,raw,info}/...` | `github.com` | GET/HEAD | 1 | нет |
| `/gh/status` | локальный снимок квот | GET | 0 | да |
| `/v1/chat/completions` | выбранный провайдер | POST | 1 + байты | ключ модели |
| `/v1/hit` | статистика | POST | 0 | да |
| `/v1/summary` | статистика | GET | 0 | да |
| `/v1/export` | выгрузка статистики | GET | 0 | `STATS_SECRET` |
| `/v1/achievements` | статистика | GET | 0 | да |
| `/health` | проверка живости | GET | 0 | нет |

**Хосты апстримов зашиты в код.** URL, переданный пользователем, никогда не разыменовывается — единственное исключение — провайдер `custom`, чей хост должен входить в `ALLOWED_UPSTREAMS`. Открытым прокси он быть не может.

### 4. Квоты

Два счётчика на личность плюс экземпляр `global`; сброс — в **полночь по Пекину**.

| Измерение | По умолчанию | Переменная |
|---|---|---|
| Баллов на пользователя в день | 3000 | `GATEWAY_DAILY_POINTS` |
| Баллов на пользователя в минуту | 60 | `GATEWAY_MINUTE_POINTS` |
| Байт скачивания на пользователя в день | 200 МБ | `GATEWAY_DAILY_BYTES` |
| Баллов на весь сайт в день | 300000 | `GATEWAY_GLOBAL_DAILY_POINTS` |
| Баллов на весь сайт в минуту | 6000 | `GATEWAY_GLOBAL_MINUTE_POINTS` |
| Байт на весь сайт в день | 20 ГБ | `GATEWAY_GLOBAL_DAILY_BYTES` |
| Запросов к моделям с одного IP в день | 300 | `LLM_DAILY_REQUESTS` |
| Запросов к моделям с одного IP в минуту | 20 | `LLM_MINUTE_REQUESTS` |
| Байт моделей с одного IP в день | 200 МБ | `LLM_DAILY_BYTES` |
| Запросов к моделям на весь сайт в день | 20000 | `LLM_GLOBAL_DAILY_REQUESTS` |
| Запросов к моделям на весь сайт в минуту | 1200 | `LLM_GLOBAL_MINUTE_REQUESTS` |
| Байт моделей на весь сайт в день | 20 ГБ | `LLM_GLOBAL_DAILY_BYTES` |
| Максимальный размер тела запроса | 25 МБ | `GATEWAY_MAX_BODY_BYTES` |
| Таймаут апстрима | 30 с | `GATEWAY_TIMEOUT_MS` |

**Любое значение `"0"` означает «без ограничения».** При личном использовании поставьте суточные лимиты в 0, а минутный потолок оставьте как защиту от зацикливания.

Минутные корзины хранят последние 10 записей, суточные таблицы — только текущий день; просроченное вычищается по cron.

### 5. Заголовки ответа и тело ошибки

Каждый ответ шлюза и моделей содержит:

```text
X-Gateway-Endpoint: worker
X-Gateway-Quota-Scope: user | global
X-Gateway-Quota-Limit / -Used / -Remaining / -Reset      # Reset в секундах epoch
X-Gateway-Burst-Limit / -Remaining / -Reset
X-Gateway-Bytes-Limit / -Remaining
```

При превышении возвращается `429` с `X-Gateway-Quota-Reason: daily | minute | bytes`:

```json
{
  "ok": false,
  "error": "quota_exceeded",
  "scope": "user",
  "reason": "daily",
  "message": "你的账号今日的网关请求额度已用尽，请明天再试或改用直连。",
  "retryAfterMs": 3600000,
  "quota": { "limit": 3000, "used": 3000, "remaining": 0 }
}
```

Фронтенд считает превышением квоты только 429 с заголовком `X-Gateway-Quota-Reason`; собственные 403/429 GitHub идут по прежней логике повторов, эти случаи не смешиваются.

### 6. Переменные окружения

**Secret (единственный)**

```bash
npx wrangler secret put STATS_SECRET   # >= 32 случайных символов
```

Используется и как соль для хеширования ключей квот, и как авторизация для `/v1/export`. **Задайте один раз и не меняйте** — смена обнуляет все ключи квот и всю статистику.

**Переключатели**

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `GATEWAY_DISABLED` | не задана | `1` заставляет все `/gh/**` отвечать 503 — откат к прямому доступу одним флагом |
| `GATEWAY_ALLOW_ANON_ASSETS` | не задана | `1` разрешает скачивание без токена |
| `GATEWAY_ALLOWED_ORIGINS` | `*` | Разрешённые Origin через запятую; `*` или пусто — без ограничений |
| `ALLOWED_UPSTREAMS` | пусто | Хосты для провайдера `custom` через запятую; пусто — отключено |

Переменные квот из раздела 4 размещаются в `[vars]` файла `wrangler.toml` либо меняются в консоли после развёртывания — изменения применяются сразу.

### 7. Развёртывание

### Вариант 1: wrangler (рекомендуется)

```bash
cd worker
npm install
npx wrangler secret put STATS_SECRET
npx wrangler deploy
```

Создаются два SQLite Durable Object — `StatsCounter` (миграция `v1`) и `QuotaGuard` (миграция `v2`) — и регистрируется cron очистки в 03:17 UTC. **Миграции можно только дополнять новыми тегами; существующие теги менять нельзя.**

### Вариант 2: только один файл

Вставить `index.js` в консоль (или `npx wrangler deploy index.js --name githubm-edge`) тоже работает:

| Возможность | Поведение без привязок |
|---|---|
| `/health`, `/gh/**`, `/v1/chat/completions` | работают, но **без квот** |
| `/v1/hit` `/summary` `/export` `/achievements` | `503 stats_binding_missing` |

Квоты и статистика требуют двух привязок DO и миграций из `wrangler.toml`; альтернативы нет.

### Адрес входа

- По умолчанию: `https://<name>.<субдомен>.workers.dev`
- Если `workers.dev` в вашем аккаунте отдаёт `1101`, есть два пути: привязать собственный домен (`[[routes]]` + `custom_domain = true`) либо использовать проект Pages `stats-pages/` как прозрачную пересылку через Service Binding

### 8. Локальный запуск

```bash
cd worker
npm install
npx wrangler dev --port 8787
```

Для петли разрешён `http://`, в продакшене обязателен `https://`. Durable Objects локально эмулируются на SQLite, состояние лежит в `.wrangler/state` (исключён из git).

### 9. Подключение фронтенда

```bash
VITE_GATEWAY_URL=https://gh.example.com pnpm build
```

Либо переопределение во время работы, без пересборки:

```js
localStorage.setItem('githubm_gateway_base', 'https://gh.example.com'); // задан адрес — значит включено
localStorage.setItem('githubm_gateway_enabled', '0');                   // вернуть прямой доступ
```

После включения и запросы к GitHub, и запросы к моделям выходят через Worker; модели типа `custom` остаются прямыми, если пользователь явно не указал адрес прокси.

### 10. Чек-лист проверки

```bash
BASE=https://gh.example.com
curl -s -o /dev/null -w '%{http_code}\n' $BASE/health                      # 200
curl -s -o /dev/null -w '%{http_code}\n' $BASE/gh/status                   # 401 (без токена снимка нет)
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS $BASE/v1/chat/completions   # 204
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/status               # JSON квот
curl -s -H "Authorization: Bearer $GH_TOKEN" $BASE/gh/api/zen              # 200, списан 1 балл
```

### 11. Диагностика

| Симптом | Причина | Что делать |
|---|---|---|
| Всё отвечает 503 | `GATEWAY_DISABLED=1` | удалить переменную и развернуть заново |
| `401 missing_authorization` | токен не передан (или `Authorization` срезан фронтендом) | проверить заголовки |
| `403 forbidden_upstream` | после `/gh/release/...` не одна из четырёх разрешённых форм | проверить путь |
| `429 reason=minute` | исчерпана минутная корзина | подождать `retryAfterMs` или поднять `*_MINUTE_*` |
| `429 reason=bytes` | исчерпана суточная квота байтов | поднять `*_BYTES` или поставить `0` |
| `503 stats_binding_missing` | не привязан `STATS` | развернуть с полным `wrangler.toml` |
| Квота всегда полная, превышение не блокируется | не привязан `QUOTA` | то же самое |
| `1101` / `1042` | маршрутизация `workers.dev` сломана в аккаунте | привязать домен или идти через Pages |
| Страница статистики пуста | Worker переименован, пространство имён DO новое | данные не переносятся, это ожидаемо |

### 12. Границы безопасности

- Хосты апстримов зашиты, произвольные URL не пересылаются — это не открытый прокси
- Токен передаётся только в `api` / `graphql` / `uploads`; на маршрутах скачивания он всегда срезается, чтобы не попасть в журналы CDN
- Тела запросов и токены не сохраняются, хранятся только счётчики; постоянных журналов на стороне Worker нет
- Приватные ответы помечены `Cache-Control: no-store`, в кеше CDN ничего не остаётся
- Апстримы `custom` обязаны быть явно перечислены в `ALLOWED_UPSTREAMS`
- **Канал `cloudflare` не проверяет учётные данные** и расходует `env.AI`: утечка адреса равна утечке вашей квоты Workers AI. Не привязывайте `[ai]`, если не используете его

### 13. Чего он не делает

- **Удалённые картинки Markdown, аватары, иконки достижений** по-прежнему загружаются браузером напрямую с CDN GitHub: `<img>` не может нести `Authorization`, а переписывание URL означало бы передачу токена третьей стороне
- **Протокол git** (clone / push по HTTPS): приложение делает только скачивание zip
- **Оптимизацию кеша**: `no-store` — это обмен задержки на точный учёт квоты, поэтому возврат на страницу может вызвать повторную загрузку

### 14. Структура файлов

```
worker/
├── index.js        # вся логика; внутри 7 прокомментированных секций
├── wrangler.toml   # привязки DO, миграции, cron, квоты по умолчанию
├── package.json    # зависит только от wrangler
└── README.md       # этот документ: китайский / английский / французский / русский
```

Порядок секций в `index.js`: утилиты (CORS / JSON / хеширование / заголовки квот) → личность → `QuotaGuard` → шлюз GitHub → прокси моделей → статистика → маршрутизатор. `StatsCounter` и `QuotaGuard` экспортируются в конце файла.

> （注：部分内容由豆包 AI 生成）
