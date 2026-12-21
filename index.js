/**
 * GitHubM Edge Worker —— 单文件（一个 Worker，三个入口）
 *   /gh/**                GitHub 原生出口网关（上游路径表写死，不做开放代理）
 *   /v1/chat/completions  模型转发，SSE 原样透传
 *   /v1/**                访问统计 /v1/hit · /v1/summary · /v1/export · /v1/achievements
 *
 * 零外部依赖：npx wrangler deploy 直接上传本文件，也可以整段粘进 Cloudflare 控制台。
 * Durable Object 由文件末尾统一导出，迁移与额度变量写在 wrangler.toml。
 */
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// ── 1. 工具层：CORS / JSON 响应 / SHA-256 / 额度响应头常量 ──
var GATEWAY_VERSION = "2.0.0";
var QUOTA_HEADERS = {
  endpoint: "X-Gateway-Endpoint",
  scope: "X-Gateway-Quota-Scope",
  limit: "X-Gateway-Quota-Limit",
  used: "X-Gateway-Quota-Used",
  remaining: "X-Gateway-Quota-Remaining",
  reset: "X-Gateway-Quota-Reset",
  reason: "X-Gateway-Quota-Reason",
  burstLimit: "X-Gateway-Burst-Limit",
  burstRemaining: "X-Gateway-Burst-Remaining",
  burstReset: "X-Gateway-Burst-Reset",
  bytesLimit: "X-Gateway-Bytes-Limit",
  bytesRemaining: "X-Gateway-Bytes-Remaining"
};
var BASE_ALLOWED_METHODS = "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS";
var BASE_ALLOWED_HEADERS = [
  "Authorization",
  "Content-Type",
  "Accept",
  "If-None-Match",
  "If-Modified-Since",
  "Range",
  "X-GitHub-Api-Version",
  "X-GitHub-Sso",
  "x-llm-provider",
  "x-llm-upstream",
  "HTTP-Referer",
  "X-Title"
].join(",");
var BASE_EXPOSED_HEADERS = [
  "ETag",
  "Link",
  "Content-Disposition",
  "Content-Length",
  "Retry-After",
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-RateLimit-Reset",
  "X-RateLimit-Used",
  "X-RateLimit-Resource",
  "X-OAuth-Scopes",
  "X-Accepted-OAuth-Scopes",
  "GitHub-Authentication-Token-Expiration",
  ...Object.values(QUOTA_HEADERS)
].join(",");
function allowedOrigins(env) {
  return (env.GATEWAY_ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}
__name(allowedOrigins, "allowedOrigins");
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") ?? "";
  const allowList = allowedOrigins(env);
  const headers = {
    "Access-Control-Allow-Methods": BASE_ALLOWED_METHODS,
    "Access-Control-Allow-Headers": BASE_ALLOWED_HEADERS,
    "Access-Control-Expose-Headers": BASE_EXPOSED_HEADERS,
    "Access-Control-Max-Age": "86400"
  };
  if (allowList.length === 0 || allowList.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
  } else if (origin && allowList.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers.Vary = "Origin";
  } else if (origin) {
    headers.Vary = "Origin";
  }
  return headers;
}
__name(corsHeaders, "corsHeaders");
function jsonResponse(data, status, request, env, extraHeaders) {
  const headers = new Headers(corsHeaders(request, env));
  headers.set("Content-Type", "application/json; charset=utf-8");
  for (const [key, value] of Object.entries(extraHeaders ?? {})) headers.set(key, value);
  return new Response(JSON.stringify(data), { status, headers });
}
__name(jsonResponse, "jsonResponse");
function emptyCorsResponse(request, env, status = 204) {
  return new Response(null, { status, headers: corsHeaders(request, env) });
}
__name(emptyCorsResponse, "emptyCorsResponse");
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(sha256Hex, "sha256Hex");
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
}
__name(safeEqual, "safeEqual");
function envNumber(raw, fallback) {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
__name(envNumber, "envNumber");

// ── 2. 身份：GitHub Token → 用户（哈希后作 DO 名，缓存 10 分钟）──
var AUTH_CACHE_SECONDS = 600;
function readBearerToken(request) {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() || null : null;
}
__name(readBearerToken, "readBearerToken");
async function authenticate(request) {
  const token = readBearerToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const cacheKey = new Request(`https://githubm-internal.internal/auth/${tokenHash}`, {
    method: "GET"
  });
  const cache = caches.default;
  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const user = await cached.json();
      if (Number.isFinite(user.id) && typeof user.login === "string") return user;
    }
  } catch {
  }
  try {
    const response = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "GitHubM-Gateway"
      }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (typeof payload.id !== "number" || typeof payload.login !== "string") return null;
    const user = { id: payload.id, login: payload.login };
    try {
      await cache.put(
        cacheKey,
        new Response(JSON.stringify(user), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `private, max-age=${AUTH_CACHE_SECONDS}`
          }
        })
      );
    } catch {
    }
    return user;
  } catch {
    return null;
  }
}
__name(authenticate, "authenticate");
async function userQuotaKey(user, env) {
  return sha256Hex(`quota:${user.id}:${env.STATS_SECRET ?? "githubm"}`);
}
__name(userQuotaKey, "userQuotaKey");

// ../shared/visitStatsClock.ts
var VISIT_TIME_ZONE = "Asia/Shanghai";
var VISIT_WINDOW_MINUTES = 10;
var VISIT_WINDOW_MS = VISIT_WINDOW_MINUTES * 60 * 1e3;
var visitDayFormatter = new Intl.DateTimeFormat("en", {
  timeZone: VISIT_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});
function visitDay(timestamp = Date.now()) {
  const parts = visitDayFormatter.formatToParts(timestamp);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return `${year}-${month}-${day}`;
}
__name(visitDay, "visitDay");
function shiftVisitDay(day, offset) {
  const date = /* @__PURE__ */ new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
__name(shiftVisitDay, "shiftVisitDay");

// ── 3. QuotaGuard：点数 + 字节双层配额（Durable Object，SQLite）──
var BEIJING_OFFSET_MS = 8 * 60 * 60 * 1e3;
var DAY_MS = 24 * 60 * 60 * 1e3;
var MINUTE_MS = 60 * 1e3;
function nextBeijingMidnight(now = Date.now()) {
  const shifted = now + BEIJING_OFFSET_MS;
  const dayStart = Math.floor(shifted / DAY_MS) * DAY_MS;
  return dayStart + DAY_MS - BEIJING_OFFSET_MS;
}
__name(nextBeijingMidnight, "nextBeijingMidnight");
function nextMinuteStart(now = Date.now()) {
  return (Math.floor(now / MINUTE_MS) + 1) * MINUTE_MS;
}
__name(nextMinuteStart, "nextMinuteStart");
function remainingOf(limit, used) {
  if (limit <= 0) return -1;
  return Math.max(0, limit - used);
}
__name(remainingOf, "remainingOf");
function buildSnapshot(limits, used, allowed, reason, now = Date.now()) {
  return {
    allowed,
    reason,
    pointsLimit: limits.dailyPoints,
    pointsUsed: used.points,
    pointsRemaining: remainingOf(limits.dailyPoints, used.points),
    minuteLimit: limits.minutePoints,
    minuteUsed: used.minutePoints,
    minuteRemaining: remainingOf(limits.minutePoints, used.minutePoints),
    bytesLimit: limits.dailyBytes,
    bytesUsed: used.bytes,
    bytesRemaining: remainingOf(limits.dailyBytes, used.bytes),
    resetAt: nextBeijingMidnight(now),
    minuteResetAt: nextMinuteStart(now)
  };
}
__name(buildSnapshot, "buildSnapshot");
function normalizeLimits(raw) {
  const pick = /* @__PURE__ */ __name((value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }, "pick");
  return {
    dailyPoints: pick(raw?.dailyPoints),
    minutePoints: pick(raw?.minutePoints),
    dailyBytes: pick(raw?.dailyBytes)
  };
}
__name(normalizeLimits, "normalizeLimits");
var QuotaGuard = class {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_usage (
        day TEXT PRIMARY KEY,
        points INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS minute_usage (
        bucket TEXT PRIMARY KEY,
        points INTEGER NOT NULL DEFAULT 0
      );
    `);
  }
  ctx;
  static {
    __name(this, "QuotaGuard");
  }
  sql;
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/reserve" && request.method === "POST") {
        return this.handleReserve(await request.json());
      }
      if (url.pathname === "/commit" && request.method === "POST") {
        return this.handleCommit(await request.json());
      }
      if (url.pathname === "/peek" && request.method === "POST") {
        return this.handlePeek(await request.json());
      }
    } catch (error) {
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : "quota_error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }
  readUsage(now) {
    const day = visitDay(now);
    const daily = this.sql.exec("SELECT day, points, bytes FROM daily_usage WHERE day = ?", day).toArray()[0];
    const bucket = String(Math.floor(now / MINUTE_MS));
    const minute = this.sql.exec("SELECT bucket, points FROM minute_usage WHERE bucket = ?", bucket).toArray()[0];
    return {
      points: Number(daily?.points ?? 0),
      bytes: Number(daily?.bytes ?? 0),
      minutePoints: Number(minute?.points ?? 0)
    };
  }
  /**
   * 扣点。先判额度再落账，整个过程在一个同步事务里完成，
   * 单实例串行执行，不会出现并发超扣。
   */
  handleReserve(body) {
    const limits = normalizeLimits(body.limits);
    const points = Math.max(0, Math.floor(Number(body.points) || 0));
    const reservedBytes = Math.max(0, Math.floor(Number(body.bytes) || 0));
    const now = Date.now();
    const day = visitDay(now);
    const bucket = String(Math.floor(now / MINUTE_MS));
    const result = this.ctx.storage.transactionSync(() => {
      const usage = this.readUsage(now);
      if (limits.dailyBytes > 0 && reservedBytes > 0 && usage.bytes + reservedBytes > limits.dailyBytes) {
        return buildSnapshot(limits, usage, false, "bytes", now);
      }
      if (limits.dailyPoints > 0 && usage.points + points > limits.dailyPoints) {
        return buildSnapshot(limits, usage, false, "daily", now);
      }
      if (limits.minutePoints > 0 && usage.minutePoints + points > limits.minutePoints) {
        return buildSnapshot(limits, usage, false, "minute", now);
      }
      this.sql.exec(
        `INSERT INTO daily_usage (day, points, bytes) VALUES (?, ?, 0)
         ON CONFLICT(day) DO UPDATE SET points = points + excluded.points`,
        day,
        points
      );
      if (points > 0) {
        this.sql.exec(
          `INSERT INTO minute_usage (bucket, points) VALUES (?, ?)
           ON CONFLICT(bucket) DO UPDATE SET points = points + excluded.points`,
          bucket,
          points
        );
      }
      this.sql.exec("DELETE FROM daily_usage WHERE day < ?", day);
      this.sql.exec(
        "DELETE FROM minute_usage WHERE bucket < ?",
        String(Math.floor(now / MINUTE_MS) - 10)
      );
      const next = {
        points: usage.points + points,
        bytes: usage.bytes,
        minutePoints: usage.minutePoints + points
      };
      return buildSnapshot(limits, next, true, null, now);
    });
    return Response.json(result);
  }
  /** 下载结束后回写实际字节；允许小幅超出（流式请求事前无法精确知道大小）。 */
  handleCommit(body) {
    const limits = normalizeLimits(body.limits);
    const bytes = Math.max(0, Math.floor(Number(body.bytes) || 0));
    const now = Date.now();
    const day = visitDay(now);
    const result = this.ctx.storage.transactionSync(() => {
      if (bytes > 0) {
        this.sql.exec(
          `INSERT INTO daily_usage (day, points, bytes) VALUES (?, 0, ?)
           ON CONFLICT(day) DO UPDATE SET bytes = bytes + excluded.bytes`,
          day,
          bytes
        );
      }
      const usage = this.readUsage(now);
      const reason = limits.dailyBytes > 0 && usage.bytes > limits.dailyBytes ? "bytes" : null;
      return buildSnapshot(limits, usage, reason === null, reason, now);
    });
    return Response.json(result);
  }
  handlePeek(body) {
    const limits = normalizeLimits(body.limits);
    const now = Date.now();
    const usage = this.readUsage(now);
    return Response.json(buildSnapshot(limits, usage, true, null, now));
  }
};
function quotaStub(env, name) {
  return env.QUOTA.get(env.QUOTA.idFromName(name));
}
__name(quotaStub, "quotaStub");
function fallbackSnapshot(limits) {
  return buildSnapshot(limits, { points: 0, bytes: 0, minutePoints: 0 }, true, null);
}
__name(fallbackSnapshot, "fallbackSnapshot");
async function callQuota(env, name, path, body, limits) {
  try {
    const response = await quotaStub(env, name).fetch(
      new Request(`https://quota.internal/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    );
    if (!response.ok) return fallbackSnapshot(limits);
    return await response.json();
  } catch {
    return fallbackSnapshot(limits);
  }
}
__name(callQuota, "callQuota");
async function reserveQuota(env, name, points, limits, bytes = 0) {
  return callQuota(env, name, "reserve", { points, bytes, limits }, limits);
}
__name(reserveQuota, "reserveQuota");
async function commitQuotaBytes(env, name, bytes, limits) {
  return callQuota(env, name, "commit", { bytes, limits }, limits);
}
__name(commitQuotaBytes, "commitQuotaBytes");
async function peekQuota(env, name, limits) {
  return callQuota(env, name, "peek", { limits }, limits);
}
__name(peekQuota, "peekQuota");

// ── 4. GitHub 出网网关：/gh/** 路径表、预扣点数、字节回写 ──
var ROUTES = {
  api: { base: "https://api.github.com", kind: "api" },
  graphql: { base: "https://api.github.com/graphql", kind: "graphql" },
  raw: { base: "https://raw.githubusercontent.com", kind: "asset", forwardLength: true },
  gist: { base: "https://gist.githubusercontent.com", kind: "asset", forwardLength: true },
  media: { base: "https://media.githubusercontent.com", kind: "asset", forwardLength: true },
  codeload: { base: "https://codeload.github.com", kind: "asset", forwardLength: true },
  objects: { base: "https://objects.githubusercontent.com", kind: "asset", forwardLength: true },
  uploads: { base: "https://uploads.github.com", kind: "assetUpload" },
  release: {
    base: "https://github.com",
    kind: "asset",
    forwardLength: true,
    pathPattern: /^\/[^/]+\/[^/]+\/(?:releases\/download|archive|raw|info)\//
  }
};
var COST = {
  apiRead: 1,
  apiWrite: 2,
  graphql: 5,
  upload: 3,
  asset: 1
};
var FORWARD_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "if-none-match",
  "if-modified-since",
  "range",
  "x-github-api-version",
  "x-github-sso"
];
var FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "link",
  "retry-after",
  "location",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-used",
  "x-ratelimit-resource",
  "x-oauth-scopes",
  "x-accepted-oauth-scopes",
  "github-authentication-token-expiration",
  "cache-control"
];
var API_TIMEOUT_MS = 3e4;
function userLimits(env) {
  return {
    dailyPoints: envNumber(env.GATEWAY_DAILY_POINTS, 3e3),
    minutePoints: envNumber(env.GATEWAY_MINUTE_POINTS, 60),
    dailyBytes: envNumber(env.GATEWAY_DAILY_BYTES, 200 * 1024 * 1024)
  };
}
__name(userLimits, "userLimits");
function globalLimits(env) {
  return {
    dailyPoints: envNumber(env.GATEWAY_GLOBAL_DAILY_POINTS, 3e5),
    minutePoints: envNumber(env.GATEWAY_GLOBAL_MINUTE_POINTS, 6e3),
    dailyBytes: envNumber(env.GATEWAY_GLOBAL_DAILY_BYTES, 20 * 1024 * 1024 * 1024)
  };
}
__name(globalLimits, "globalLimits");
function quotaHeaders(snapshot, scope) {
  return {
    [QUOTA_HEADERS.endpoint]: "worker",
    [QUOTA_HEADERS.scope]: scope,
    [QUOTA_HEADERS.limit]: String(snapshot.pointsLimit),
    [QUOTA_HEADERS.used]: String(snapshot.pointsUsed),
    [QUOTA_HEADERS.remaining]: String(snapshot.pointsRemaining),
    [QUOTA_HEADERS.reset]: String(Math.floor(snapshot.resetAt / 1e3)),
    [QUOTA_HEADERS.burstLimit]: String(snapshot.minuteLimit),
    [QUOTA_HEADERS.burstRemaining]: String(snapshot.minuteRemaining),
    [QUOTA_HEADERS.burstReset]: String(Math.ceil(snapshot.minuteResetAt / 1e3)),
    [QUOTA_HEADERS.bytesLimit]: String(snapshot.bytesLimit),
    [QUOTA_HEADERS.bytesRemaining]: String(snapshot.bytesRemaining)
  };
}
__name(quotaHeaders, "quotaHeaders");
function quotaMessage(scope, reason) {
  const who = scope === "global" ? "全站" : "你的账号";
  if (reason === "minute") return `${who}请求过于频繁，已达每分钟出口突发的上限，请稍后重试。`;
  if (reason === "bytes") return `${who}今日的网关下载流量已用尽，请明天再试或改用直连。`;
  return `${who}今日的网关请求额度已用尽，请明天再试或改用直连。`;
}
__name(quotaMessage, "quotaMessage");
function quotaExceeded(request, env, scope, snapshot) {
  const reason = snapshot.reason ?? "daily";
  const retryAt = reason === "minute" ? snapshot.minuteResetAt : snapshot.resetAt;
  return jsonResponse(
    {
      ok: false,
      error: "quota_exceeded",
      scope,
      reason,
      message: quotaMessage(scope, snapshot.reason),
      retryAfterMs: Math.max(0, retryAt - Date.now()),
      quota: {
        limit: snapshot.pointsLimit,
        used: snapshot.pointsUsed,
        remaining: snapshot.pointsRemaining,
        resetAt: snapshot.resetAt,
        burstLimit: snapshot.minuteLimit,
        burstRemaining: snapshot.minuteRemaining,
        bytesLimit: snapshot.bytesLimit,
        bytesRemaining: snapshot.bytesRemaining
      }
    },
    429,
    request,
    env,
    { ...quotaHeaders(snapshot, scope), [QUOTA_HEADERS.reason]: reason }
  );
}
__name(quotaExceeded, "quotaExceeded");
function notFound(request, env, error, status = 404) {
  return jsonResponse({ ok: false, error }, status, request, env);
}
__name(notFound, "notFound");
function parseGatewayPath(pathname) {
  const rest = pathname.slice("/gh".length);
  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return { kind: segments[0], segments: segments.slice(1) };
}
__name(parseGatewayPath, "parseGatewayPath");
function buildUpstreamUrl(route, segments, search) {
  const tail = segments.length > 0 ? `/${segments.join("/")}` : "";
  return `${route.base}${tail}${search}`;
}
__name(buildUpstreamUrl, "buildUpstreamUrl");
function methodAllowed(route, method) {
  if (route.methods) return route.methods.includes(method);
  if (route.kind === "graphql") return method === "POST";
  if (route.kind === "asset") return method === "GET" || method === "HEAD";
  return true;
}
__name(methodAllowed, "methodAllowed");
function requestCost(route, method) {
  if (route.kind === "api") {
    return method === "GET" || method === "HEAD" ? COST.apiRead : COST.apiWrite;
  }
  if (route.kind === "graphql") return COST.graphql;
  if (route.kind === "assetUpload") return COST.upload;
  return COST.asset;
}
__name(requestCost, "requestCost");
function shouldForwardToken(route) {
  return route.kind === "api" || route.kind === "graphql" || route.kind === "assetUpload";
}
__name(shouldForwardToken, "shouldForwardToken");
function buildUpstreamHeaders(request, route) {
  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has("accept")) {
    headers.set("accept", route.kind === "graphql" ? "application/json" : "application/vnd.github+json");
  }
  if (route.kind === "api" && !headers.has("x-github-api-version")) {
    headers.set("x-github-api-version", "2022-11-28");
  }
  headers.set("user-agent", `GitHubM-Gateway/${GATEWAY_VERSION}`);
  if (shouldForwardToken(route)) {
    const authorization = request.headers.get("Authorization");
    if (authorization) headers.set("authorization", authorization);
  }
  return headers;
}
__name(buildUpstreamHeaders, "buildUpstreamHeaders");
function countBytes(stream, onDone) {
  if (!stream) return null;
  let received = 0;
  return stream.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        onDone(received);
      }
    })
  );
}
__name(countBytes, "countBytes");
async function handleStatus(request, env, user, keyName) {
  const [userSnapshot, globalSnapshot] = await Promise.all([
    peekQuota(env, keyName, userLimits(env)),
    peekQuota(env, "global", globalLimits(env))
  ]);
  const headers = {
    ...quotaHeaders(userSnapshot, "user")
  };
  return jsonResponse(
    {
      ok: true,
      version: GATEWAY_VERSION,
      login: user.login,
      endpoint: "worker",
      user: userSnapshot,
      global: globalSnapshot
    },
    200,
    request,
    env,
    { ...headers, "Cache-Control": "no-store" }
  );
}
__name(handleStatus, "handleStatus");
async function handleGateway(request, env, ctx) {
  if (request.method === "OPTIONS") return emptyCorsResponse(request, env);
  if (env.GATEWAY_DISABLED === "1") {
    return notFound(request, env, "gateway_disabled", 503);
  }
  const url = new URL(request.url);
  const parsed = parseGatewayPath(url.pathname);
  if (!parsed) return notFound(request, env, "not_found");
  const user = await authenticate(request);
  const requireToken = env.GATEWAY_ALLOW_ANON_ASSETS !== "1";
  if (!user && requireToken) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
  }
  const quotaKey = user ? `u:${await userQuotaKey(user, env)}` : `ip:${await sha256Hex(`ip:${request.headers.get("CF-Connecting-IP") ?? "unknown"}:${env.STATS_SECRET ?? "githubm"}`)}`;
  if (parsed.kind === "status") {
    if (!user) return jsonResponse({ ok: false, error: "unauthorized" }, 401, request, env);
    return handleStatus(request, env, user, quotaKey);
  }
  const route = ROUTES[parsed.kind];
  if (!route) return notFound(request, env, "unknown_upstream");
  const method = request.method.toUpperCase();
  if (!methodAllowed(route, method)) {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, request, env);
  }
  const upstreamPath = parsed.segments.length > 0 ? `/${parsed.segments.join("/")}` : "";
  if (route.pathPattern && !route.pathPattern.test(upstreamPath)) {
    return jsonResponse({ ok: false, error: "path_not_allowed" }, 403, request, env);
  }
  const maxBody = envNumber(env.GATEWAY_MAX_BODY_BYTES, 25 * 1024 * 1024);
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBody) {
    return jsonResponse({ ok: false, error: "body_too_large" }, 413, request, env);
  }
  const points = requestCost(route, method);
  const limits = userLimits(env);
  const globalCap = globalLimits(env);
  const [userSnapshot, globalSnapshot] = await Promise.all([
    reserveQuota(env, quotaKey, points, limits),
    reserveQuota(env, "global", points, globalCap)
  ]);
  if (!globalSnapshot.allowed) {
    return quotaExceeded(request, env, "global", globalSnapshot);
  }
  if (!userSnapshot.allowed) {
    return quotaExceeded(request, env, "user", userSnapshot);
  }
  const upstreamUrl = buildUpstreamUrl(route, parsed.segments, url.search);
  const headers = buildUpstreamHeaders(request, route);
  const hasBody = method !== "GET" && method !== "HEAD";
  const controller = new AbortController();
  const timeoutMs = route.kind === "api" || route.kind === "graphql" ? envNumber(env.GATEWAY_TIMEOUT_MS, API_TIMEOUT_MS) : 0;
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method,
      headers,
      body: hasBody ? request.body : void 0,
      redirect: "follow",
      signal: controller.signal
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    console.error("[githubm-gateway] upstream failed", upstreamUrl, error instanceof Error ? error.message : error);
    return jsonResponse(
      { ok: false, error: aborted ? "upstream_timeout" : "upstream_unreachable" },
      aborted ? 504 : 502,
      request,
      env,
      quotaHeaders(userSnapshot, "user")
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
  const isDownload = route.kind === "asset" || route.kind === "assetUpload";
  const declaredBytes = Number(upstream.headers.get("content-length") ?? 0);
  if (isDownload && limits.dailyBytes > 0 && Number.isFinite(declaredBytes) && declaredBytes > 0 && userSnapshot.bytesRemaining >= 0 && declaredBytes > userSnapshot.bytesRemaining) {
    await upstream.body?.cancel().catch(() => {
    });
    return quotaExceeded(request, env, "user", { ...userSnapshot, reason: "bytes", allowed: false });
  }
  const responseHeaders = new Headers();
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (route.forwardLength && method === "HEAD") {
    const length = upstream.headers.get("content-length");
    if (length) responseHeaders.set("content-length", length);
  }
  for (const [key, value] of Object.entries(corsHeaders(request, env))) responseHeaders.set(key, value);
  for (const [key, value] of Object.entries(quotaHeaders(userSnapshot, "user"))) responseHeaders.set(key, value);
  const cacheControl = isDownload ? "" : "no-store";
  if (cacheControl) responseHeaders.set("cache-control", cacheControl);
  let body = upstream.body;
  if (isDownload && body) {
    body = countBytes(body, (bytes) => {
      if (bytes <= 0) return;
      ctx.waitUntil(
        commitQuotaBytes(env, quotaKey, bytes, limits).catch(() => void 0)
      );
      ctx.waitUntil(
        commitQuotaBytes(env, "global", bytes, globalCap).catch(() => void 0)
      );
    });
  }
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}
__name(handleGateway, "handleGateway");

// ── 5. 模型转发：/v1/chat/completions，SSE 透传 ──
var PROVIDERS = {
  deepseek: "https://api.deepseek.com/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  github: "https://models.github.ai/inference/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions"
};
var FORWARD_HEADERS = ["content-type", "accept", "http-referer", "x-title", "user-agent"];
function llmScope(env) {
  return {
    dailyPoints: envNumber(env.LLM_DAILY_REQUESTS, 300),
    minutePoints: envNumber(env.LLM_MINUTE_REQUESTS, 20),
    dailyBytes: envNumber(env.LLM_DAILY_BYTES, 200 * 1024 * 1024)
  };
}
__name(llmScope, "llmScope");
function llmGlobalScope(env) {
  return {
    dailyPoints: envNumber(env.LLM_GLOBAL_DAILY_REQUESTS, 2e4),
    minutePoints: envNumber(env.LLM_GLOBAL_MINUTE_REQUESTS, 1200),
    dailyBytes: envNumber(env.LLM_GLOBAL_DAILY_BYTES, 20 * 1024 * 1024 * 1024)
  };
}
__name(llmGlobalScope, "llmGlobalScope");
function quotaHeaders2(snapshot, scope) {
  return {
    [QUOTA_HEADERS.endpoint]: "worker",
    [QUOTA_HEADERS.scope]: scope,
    [QUOTA_HEADERS.limit]: String(snapshot.pointsLimit),
    [QUOTA_HEADERS.remaining]: String(snapshot.pointsRemaining),
    [QUOTA_HEADERS.used]: String(snapshot.pointsUsed),
    [QUOTA_HEADERS.reset]: String(Math.floor(snapshot.resetAt / 1e3)),
    [QUOTA_HEADERS.burstLimit]: String(snapshot.minuteLimit),
    [QUOTA_HEADERS.burstRemaining]: String(snapshot.minuteRemaining),
    [QUOTA_HEADERS.bytesLimit]: String(snapshot.bytesLimit),
    [QUOTA_HEADERS.bytesRemaining]: String(snapshot.bytesRemaining)
  };
}
__name(quotaHeaders2, "quotaHeaders");
function quotaExceeded2(request, env, scope, snapshot) {
  const reason = snapshot.reason ?? "daily";
  const retryAt = reason === "minute" ? snapshot.minuteResetAt : snapshot.resetAt;
  return jsonResponse(
    {
      ok: false,
      error: "quota_exceeded",
      scope,
      reason,
      message: reason === "minute" ? "模型请求过于频繁，已达每分钟上限，请稍后重试。" : "今日的模型请求额度已用尽，请明天再试或在设置里改用直连。",
      retryAfterMs: Math.max(0, retryAt - Date.now())
    },
    429,
    request,
    env,
    { ...quotaHeaders2(snapshot, scope), [QUOTA_HEADERS.reason]: reason }
  );
}
__name(quotaExceeded2, "quotaExceeded");
function resolveUpstream(request, env) {
  const provider = (request.headers.get("x-llm-provider") || "deepseek").toLowerCase();
  if (provider !== "custom") return PROVIDERS[provider] ?? null;
  const raw = request.headers.get("x-llm-upstream") || "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const allowed = (env.ALLOWED_UPSTREAMS || "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(url.hostname.toLowerCase())) return null;
  return url.toString();
}
__name(resolveUpstream, "resolveUpstream");
function openAiChunk(content) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: String(content) } }] })}

`;
}
__name(openAiChunk, "openAiChunk");
async function handleCloudflareAi(request, env) {
  const ai = env.AI;
  if (!ai?.run) {
    return jsonResponse(
      { ok: false, error: "ai_binding_missing", message: "当前 Worker 未绑定 Workers AI" },
      503,
      request,
      env
    );
  }
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400, request, env);
  }
  const model = body.model || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const stream = body.stream !== false;
  try {
    const result = await ai.run(model, {
      messages,
      stream,
      max_tokens: body.max_tokens ?? 4096
    });
    if (stream && result instanceof ReadableStream) {
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buffer = "";
      const transformed = result.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";
            for (const line of lines) {
              const raw = line.trim();
              if (!raw) continue;
              const data = raw.startsWith("data:") ? raw.slice(5).trim() : raw;
              if (!data || data === "[DONE]") continue;
              try {
                const parsed = JSON.parse(data);
                if (parsed.response !== void 0 && parsed.response !== null && parsed.response !== "") {
                  controller.enqueue(encoder.encode(openAiChunk(parsed.response)));
                }
              } catch {
              }
            }
          },
          flush(controller) {
            if (buffer.trim()) {
              try {
                const parsed = JSON.parse(buffer.trim().replace(/^data:\s*/, ""));
                if (parsed.response !== void 0 && parsed.response !== null && parsed.response !== "") {
                  controller.enqueue(encoder.encode(openAiChunk(parsed.response)));
                }
              } catch {
              }
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        })
      );
      const headers = new Headers(corsHeaders(request, env));
      headers.set("Content-Type", "text/event-stream; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Accel-Buffering", "no");
      return new Response(transformed, { status: 200, headers });
    }
    const content = typeof result === "object" && result && "response" in result ? String(result.response || "") : String(result || "");
    return jsonResponse(
      { model, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] },
      200,
      request,
      env,
      { "Cache-Control": "no-store" }
    );
  } catch (error) {
    return jsonResponse(
      {
        ok: false,
        error: "cloudflare_ai_failed",
        detail: error instanceof Error ? error.message : String(error)
      },
      502,
      request,
      env
    );
  }
}
__name(handleCloudflareAi, "handleCloudflareAi");
function countBytes2(stream, onDone) {
  if (!stream) return null;
  let received = 0;
  return stream.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        onDone(received);
      }
    })
  );
}
__name(countBytes2, "countBytes");
async function handleLlm(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname !== "/v1/chat/completions") return null;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, request, env);
  }
  const provider = (request.headers.get("x-llm-provider") || "deepseek").toLowerCase();
  const authorization = request.headers.get("Authorization") || "";
  if (provider !== "cloudflare" && provider !== "custom" && !authorization) {
    return jsonResponse({ ok: false, error: "missing_authorization" }, 401, request, env);
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const keyName = `llm:ip:${await sha256Hex(`llm:${ip}:${env.STATS_SECRET ?? "githubm"}`)}`;
  const limits = llmScope(env);
  const globalScope = llmGlobalScope(env);
  const [userSnapshot, globalSnapshot] = await Promise.all([
    reserveQuota(env, keyName, 1, limits),
    reserveQuota(env, "llm:global", 1, globalScope)
  ]);
  if (!globalSnapshot.allowed) return quotaExceeded2(request, env, "global", globalSnapshot);
  if (!userSnapshot.allowed) return quotaExceeded2(request, env, "user", userSnapshot);
  if (provider === "cloudflare") return handleCloudflareAi(request, env);
  const upstream = resolveUpstream(request, env);
  if (!upstream) {
    return jsonResponse(
      {
        ok: false,
        error: "unsupported_provider",
        message: "不支持的上游，或该域名未加入 ALLOWED_UPSTREAMS"
      },
      400,
      request,
      env,
      quotaHeaders2(userSnapshot, "user")
    );
  }
  const forward = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) forward.set(name, value);
  }
  if (!forward.has("content-type")) forward.set("content-type", "application/json");
  if (!forward.has("accept")) forward.set("accept", "text/event-stream, application/json");
  if (authorization) forward.set("authorization", authorization);
  forward.set("user-agent", "GitHubM-Gateway/2.0.0");
  let upstreamResponse;
  try {
    upstreamResponse = await fetch(upstream, {
      method: "POST",
      headers: forward,
      body: request.body
    });
  } catch (error) {
    return jsonResponse(
      {
        ok: false,
        error: "upstream_unreachable",
        detail: error instanceof Error ? error.message : String(error)
      },
      502,
      request,
      env,
      quotaHeaders2(userSnapshot, "user")
    );
  }
  const headers = new Headers(corsHeaders(request, env));
  const upstreamType = upstreamResponse.headers.get("content-type") || "";
  headers.set(
    "Content-Type",
    upstreamType.includes("text/event-stream") ? "text/event-stream; charset=utf-8" : upstreamType || "application/json; charset=utf-8"
  );
  headers.set("Cache-Control", "no-store");
  headers.set("X-Accel-Buffering", "no");
  for (const [key, value] of Object.entries(quotaHeaders2(userSnapshot, "user"))) {
    headers.set(key, value);
  }
  const body = countBytes2(upstreamResponse.body, (bytes) => {
    if (bytes <= 0) return;
    ctx.waitUntil(commitQuotaBytes(env, keyName, bytes, limits).catch(() => void 0));
    ctx.waitUntil(commitQuotaBytes(env, "llm:global", bytes, globalScope).catch(() => void 0));
  });
  return new Response(body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers
  });
}
__name(handleLlm, "handleLlm");

// ── 6. 访问统计：/v1/hit · /v1/summary · /v1/export · /v1/achievements ──
var VISIT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
var RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
var MAX_SUMMARY_DAYS = 3650;
var MAX_EXPORT_DAYS = 3650;
var ACHIEVEMENT_CACHE_MS = 6 * 60 * 60 * 1e3;
var STATS_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Authorization,Content-Type",
  "Access-Control-Max-Age": "86400"
};
function json(data, status = 200, cacheControl) {
  const headers = new Headers(STATS_CORS_HEADERS);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (cacheControl) headers.set("Cache-Control", cacheControl);
  return new Response(JSON.stringify(data), { status, headers });
}
__name(json, "json");
function internalJson(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}
__name(internalJson, "internalJson");
function statsCors() {
  return new Response(null, { status: 204, headers: STATS_CORS_HEADERS });
}
__name(statsCors, "statsCors");
function getCounter(env) {
  return env.STATS.get(env.STATS.idFromName("global"));
}
__name(getCounter, "getCounter");
async function readCounterSummary(env, days) {
  return getCounter(env).fetch(
    new Request(`https://stats.internal/summary?days=${days}`, { method: "GET" })
  );
}
__name(readCounterSummary, "readCounterSummary");
async function handleHit(request, env) {
  if (!env.STATS_SECRET || env.STATS_SECRET.length < 16) {
    return json({ ok: false, error: "stats_secret_not_configured" }, 503);
  }
  const user = await authenticate(request);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  const hash = await userIdHash(user, env);
  const payload = await request.json().catch(() => null);
  const visitId = typeof payload?.visitId === "string" && VISIT_ID_PATTERN.test(payload.visitId) ? payload.visitId.toLowerCase() : void 0;
  const response = await getCounter(env).fetch(
    new Request("https://stats.internal/hit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userHash: hash, visitId })
    })
  );
  return json(await response.json(), response.status);
}
__name(handleHit, "handleHit");
async function handleSummary(request, env) {
  if (!env.STATS_SECRET || env.STATS_SECRET.length < 16) {
    return json({ ok: false, error: "stats_secret_not_configured" }, 503);
  }
  const user = await authenticate(request);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const requestedDays = Number.parseInt(url.searchParams.get("days") ?? "7", 10);
  const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), MAX_SUMMARY_DAYS) : 7;
  const response = await readCounterSummary(env, days);
  return json(await response.json(), response.status, "no-store");
}
__name(handleSummary, "handleSummary");
async function handleExport(request, env) {
  if (!env.STATS_SECRET || env.STATS_SECRET.length < 16) {
    return json({ ok: false, error: "stats_secret_not_configured" }, 503);
  }
  const expected = `Bearer ${env.STATS_SECRET}`;
  const authorization = request.headers.get("Authorization") ?? "";
  if (!safeEqual(authorization, expected)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const url = new URL(request.url);
  const requestedDays = Number.parseInt(url.searchParams.get("days") ?? "365", 10);
  const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), MAX_EXPORT_DAYS) : 365;
  const response = await readCounterSummary(env, days);
  return json(await response.json(), response.status, "no-store");
}
__name(handleExport, "handleExport");
function decodeHtml(value) {
  return value.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
__name(decodeHtml, "decodeHtml");
function parseAchievements(html) {
  const result = [];
  const seen = /* @__PURE__ */ new Set();
  const anchorPattern = /<a[^>]+href="\/[^"]*\?achievement=([a-z0-9-]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const imagePattern = /<img[^>]+src="([^"]+)"[^>]*alt="Achievement: ([^"]+)"/i;
  const tierPattern = /achievement-tier-label--([a-z]+)/;
  const countPattern = />x(\d+)</;
  let anchor;
  while ((anchor = anchorPattern.exec(html)) !== null && result.length < 24) {
    const slug = anchor[1].toLowerCase();
    if (seen.has(slug)) continue;
    seen.add(slug);
    const block = anchor[2] ?? "";
    const image = imagePattern.exec(block);
    if (!image) continue;
    const iconUrl = image[1];
    if (!iconUrl.startsWith("https://github.githubassets.com/")) continue;
    const tier = tierPattern.exec(block)?.[1] ?? null;
    const countValue = countPattern.exec(block)?.[1];
    result.push({
      slug,
      name: decodeHtml(image[2]),
      iconUrl,
      tier,
      count: countValue ? Number.parseInt(countValue, 10) || null : null
    });
  }
  return result;
}
__name(parseAchievements, "parseAchievements");
async function handleAchievements(request, env) {
  const user = await authenticate(request);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  const requestedLogin = (new URL(request.url).searchParams.get("login") ?? "").trim();
  const login = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(requestedLogin) ? requestedLogin : user.login;
  const stub = getCounter(env);
  let cached = null;
  try {
    const cachedResponse = await stub.fetch(
      `https://stats.internal/achievements/get?login=${encodeURIComponent(login)}`
    );
    if (cachedResponse.ok) {
      cached = await cachedResponse.json();
    }
  } catch {
  }
  if (cached && Date.now() - cached.fetchedAt < ACHIEVEMENT_CACHE_MS) {
    return json({
      ok: true,
      cached: true,
      generatedAt: new Date(cached.fetchedAt).toISOString(),
      achievements: cached.achievements
    });
  }
  try {
    const response = await fetch(`https://github.com/${encodeURIComponent(login)}?tab=achievements`, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.8",
        "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36 GitHubM"
      }
    });
    if (!response.ok) throw new Error(`GitHub profile HTTP ${response.status}`);
    const achievements = parseAchievements(await response.text());
    if (achievements.length > 0) {
      await stub.fetch("https://stats.internal/achievements/put", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ login, achievements })
      });
      return json({
        ok: true,
        cached: false,
        generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        achievements
      });
    }
    if (cached) {
      return json({
        ok: true,
        cached: true,
        stale: true,
        generatedAt: new Date(cached.fetchedAt).toISOString(),
        achievements: cached.achievements
      });
    }
    return json({ ok: true, cached: false, generatedAt: (/* @__PURE__ */ new Date()).toISOString(), achievements: [] });
  } catch (error) {
    if (cached) {
      return json({
        ok: true,
        cached: true,
        stale: true,
        generatedAt: new Date(cached.fetchedAt).toISOString(),
        achievements: cached.achievements
      });
    }
    console.error(
      "[githubm-stats] achievement fetch failed",
      error instanceof Error ? error.message : error
    );
    return json({ ok: false, error: "achievement_upstream_unavailable" }, 502);
  }
}
__name(handleAchievements, "handleAchievements");
var STATS_PATHS = ["/v1/hit", "/v1/summary", "/v1/export", "/v1/achievements"];
async function handleStatsRoute(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS" && STATS_PATHS.includes(url.pathname)) return statsCors();
  const isStatsPath = STATS_PATHS.includes(url.pathname);
  if (isStatsPath && !env.STATS) {
    return jsonResponse(
      {
        ok: false,
        error: "stats_binding_missing",
        message: "当前 Worker 没有绑定 STATS（StatsCounter），访问统计不可用；网关与模型转发不受影响。"
      },
      503,
      request,
      env
    );
  }
  if (url.pathname === "/v1/hit" && request.method === "POST") {
    return handleHit(request, env);
  }
  if (url.pathname === "/v1/summary" && request.method === "GET") {
    return handleSummary(request, env);
  }
  if (url.pathname === "/v1/export" && request.method === "GET") {
    return handleExport(request, env);
  }
  if (url.pathname === "/v1/achievements" && request.method === "GET") {
    return handleAchievements(request, env);
  }
  return null;
}
__name(handleStatsRoute, "handleStatsRoute");
async function userIdHash(user, env) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${user.id}:${env.STATS_SECRET}`)
  );
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(userIdHash, "userIdHash");
var StatsCounter = class {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_stats (
        day TEXT PRIMARY KEY,
        visits INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS last_hits (
        user_id_hash TEXT PRIMARY KEY,
        last_at INTEGER NOT NULL
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS visit_receipts (
        user_id_hash TEXT NOT NULL,
        visit_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (user_id_hash, visit_id)
      );
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS visit_receipts_received_at ON visit_receipts (received_at)`);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS achievement_cache (
        login TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `);
  }
  ctx;
  static {
    __name(this, "StatsCounter");
  }
  sql;
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/hit" && request.method === "POST") {
      return this.handleHitAsync(request);
    }
    if (url.pathname === "/summary" && request.method === "GET") {
      return this.handleSummary(request);
    }
    if (url.pathname === "/cleanup" && request.method === "POST") {
      return this.handleCleanup();
    }
    if (url.pathname === "/achievements/get" && request.method === "GET") {
      return this.handleAchievementGet(request);
    }
    if (url.pathname === "/achievements/put" && request.method === "POST") {
      return this.handleAchievementPut(request);
    }
    return internalJson({ ok: false, error: "not_found" }, 404);
  }
  async handleHitAsync(request) {
    const body = await request.json();
    const hash = typeof body.userHash === "string" ? body.userHash : "";
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      return internalJson({ ok: false, error: "invalid_user_hash" }, 400);
    }
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const recent = this.sql.exec(`SELECT last_at FROM last_hits WHERE user_id_hash = ?`, hash).toArray()[0];
      const retryAfterMs = recent ? Math.max(0, recent.last_at + VISIT_WINDOW_MS - now) : 0;
      if (body.visitId) {
        const receipt = this.sql.exec(
          `INSERT INTO visit_receipts (user_id_hash, visit_id, received_at) VALUES (?, ?, ?)
           ON CONFLICT(user_id_hash, visit_id) DO NOTHING
           RETURNING visit_id`,
          hash,
          body.visitId,
          now
        ).toArray();
        if (!receipt.length) return internalJson({ ok: true, counted: false, retryAfterMs });
      }
      if (retryAfterMs > 0) return internalJson({ ok: true, counted: false, retryAfterMs });
      this.sql.exec(
        `INSERT INTO last_hits (user_id_hash, last_at) VALUES (?, ?)
         ON CONFLICT(user_id_hash) DO UPDATE SET last_at = excluded.last_at`,
        hash,
        now
      );
      this.sql.exec(
        `INSERT INTO daily_stats (day, visits) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET visits = visits + 1`,
        visitDay(now)
      );
      return internalJson({ ok: true, counted: true, retryAfterMs: VISIT_WINDOW_MS });
    });
  }
  handleSummary(request) {
    const url = new URL(request.url);
    const requestedDays = Number.parseInt(url.searchParams.get("days") ?? "7", 10);
    const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), MAX_EXPORT_DAYS) : 7;
    const today = visitDay();
    const startDay = shiftVisitDay(today, -(days - 1));
    const rows = this.sql.exec(
      `SELECT day AS date, visits FROM daily_stats WHERE day >= ? ORDER BY day`,
      startDay
    ).toArray();
    const byDay = new Map(rows.map((row) => [row.date, Number(row.visits) || 0]));
    const daysList = [];
    let periodVisits = 0;
    let periodActiveDays = 0;
    for (let offset = -(days - 1); offset <= 0; offset += 1) {
      const date = shiftVisitDay(today, offset);
      const visits = byDay.get(date) ?? 0;
      periodVisits += visits;
      if (visits > 0) periodActiveDays += 1;
      daysList.push({ date, visits });
    }
    const total = this.sql.exec(`SELECT COALESCE(SUM(visits), 0) AS visits FROM daily_stats`).one();
    const activeDays = this.sql.exec(`SELECT COUNT(*) AS days FROM daily_stats WHERE visits > 0`).one();
    const summary = {
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      today: { visits: byDay.get(today) ?? 0 },
      period: { days, visits: periodVisits, activeDays: periodActiveDays },
      total: {
        visits: Number(total.visits) || 0,
        activeDays: Number(activeDays.days) || 0
      },
      days: daysList
    };
    return internalJson(summary);
  }
  handleAchievementGet(request) {
    const url = new URL(request.url);
    const login = (url.searchParams.get("login") ?? "").trim();
    if (!login) return internalJson({ ok: false, error: "invalid_login" }, 400);
    const row = this.sql.exec(
      `SELECT payload, fetched_at FROM achievement_cache WHERE login = ?`,
      login
    ).toArray()[0];
    if (!row) return internalJson({ ok: false, error: "not_found" }, 404);
    try {
      return internalJson({
        achievements: JSON.parse(row.payload),
        fetchedAt: Number(row.fetched_at) || 0
      });
    } catch {
      return internalJson({ ok: false, error: "invalid_cache" }, 500);
    }
  }
  async handleAchievementPut(request) {
    const body = await request.json();
    const login = typeof body.login === "string" ? body.login.trim() : "";
    if (!login || !Array.isArray(body.achievements)) {
      return internalJson({ ok: false, error: "invalid_payload" }, 400);
    }
    this.sql.exec(
      `INSERT INTO achievement_cache (login, payload, fetched_at) VALUES (?, ?, ?)
       ON CONFLICT(login) DO UPDATE SET
         payload = excluded.payload,
         fetched_at = excluded.fetched_at`,
      login,
      JSON.stringify(body.achievements),
      Date.now()
    );
    return internalJson({ ok: true });
  }
  handleCleanup() {
    const cutoff = Date.now() - RETENTION_MS;
    this.sql.exec(`DELETE FROM last_hits WHERE last_at < ?`, cutoff);
    this.sql.exec(`DELETE FROM visit_receipts WHERE received_at < ?`, cutoff);
    return internalJson({ ok: true });
  }
};
async function cleanupStats(env) {
  await getCounter(env).fetch(new Request("https://stats.internal/cleanup", { method: "POST" }));
}
__name(cleanupStats, "cleanupStats");

// ── 7. 路由入口：/health · /gh/** · /v1/** · cron 清理 ──
var index_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") {
        return jsonResponse(
          {
            ok: true,
            service: "githubm-edge",
            version: GATEWAY_VERSION,
            gateway: env.GATEWAY_DISABLED === "1" ? "disabled" : "enabled"
          },
          200,
          request,
          env,
          { "Cache-Control": "no-store" }
        );
      }
      if (url.pathname === "/gh" || url.pathname.startsWith("/gh/")) {
        return await handleGateway(request, env, ctx);
      }
      const stats = await handleStatsRoute(request, env);
      if (stats) return stats;
      const llm = await handleLlm(request, env, ctx);
      if (llm) return llm;
      return jsonResponse({ ok: false, error: "not_found" }, 404, request, env);
    } catch (error) {
      console.error(
        "[githubm-gateway] request failed",
        url.pathname,
        error instanceof Error ? error.message : error
      );
      return jsonResponse({ ok: false, error: "internal_error" }, 500, request, env);
    }
  },
  async scheduled(_controller, env) {
    await cleanupStats(env);
  }
};
export {
  QuotaGuard,
  StatsCounter,
  index_default as default
};
