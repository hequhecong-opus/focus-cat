/**
 * FridayNotifyServer — agent 任务派发员对星期五开放的通知回调端
 *
 * 作用：让 friday（星期五）能反向调用agent 任务派发员的灵动岛 / 灵宠通知通道。
 * 链路：friday agent 决策 → POST /api/cat-notify → 本 server 构造 CatAlert
 *       → onNotify 回调 → showCatNotification → expandNotchWithAlert / triggerSpiritPet
 *
 * 设计要点：
 * - 纯 http 模块，不 import index.ts（避免循环依赖与 Electron 副作用）；
 *   由 index.ts 在 app ready 后注入 onNotify 回调。
 * - 仅监听 127.0.0.1（外网不可达）。本地无鉴权——与 friday 的 skipAuthForLocalhost 对齐，
 *   agent 任务派发员日常启动无需配置任何环境变量。
 * - onNotify 为 fire-and-forget：通知是异步渲染，HTTP 立即 200 返回，不阻塞 friday。
 */

import http from 'http';
import { CatAlert } from '../shared/types';
import type { ScreenshotService } from './screenshot-service';
import { getDatabase } from './database';

/** friday 调用时的请求体 */
interface NotifyRequestBody {
  /** 通知正文（必填）→ CatAlert.message */
  body: string;
  /** 可选标题，会拼到 message 前 */
  title?: string;
  /** 等级 1-4，默认 2（normal 区间，走灵动岛） */
  level?: 1 | 2 | 3 | 4;
  /** emoji，可选；不传则无 emoji（friday 通知不显示猫 icon，区别于 cat-advisor） */
  emoji?: string;
  /**
   * 通道：notch=强制灵动岛，spirit=强制灵宠，auto=按 level 自动分类（默认）。
   * 第1步验证灵动岛，默认 notch。
   */
  channel?: 'notch' | 'spirit' | 'auto';
  /**
   * 客户端幂等 id（可选，向后兼容）。friday 侧生成的唯一 id，
   * 用于去重（重试/网络抖动时避免重复入库）。
   */
  id?: string;
  /**
   * 过期时间（可选，单位：分钟）。相对 received_at 的存活期，
   * 超过未读视为失效（初版仅落库，不主动删除；NULL=永不过期）。
   */
  ttl?: number;
}

/** 透传给 onNotify 的请求级上下文（持久化用） */
export interface NotifyRequestContext {
  /** friday 侧客户端幂等 id（may be null） */
  ext_id?: string | null;
  /** 标题（独立于 body，落库时拆开存） */
  title?: string | null;
  /** 过期毫秒（已由 ttl 分钟换算） */
  ttl_ms?: number | null;
}

/** onNotify 返回值：用于响应体回写 id / stored */
export interface NotifyHandleResult {
  /** 新插入记录的 DB id（去重命中时为既有记录 id） */
  id?: number;
  /** true=新增入库；false=去重命中 */
  stored?: boolean;
}

export interface FridayNotifyServerOptions {
  /** 监听端口，默认 8091 */
  port?: number;
  /**
   * Friday 主动补屏用的截屏服务（granted 后调 captureAndAnalyze 立即截屏 + VLM 分析）。
   * 未注入则 /api/screenshot/take-now 返 500（路由仍存在但不工作）。
   */
  screenshotService?: ScreenshotService;
  /**
   * 人工审批 UI 回调（Gate 2）：弹 modal 让用户点"允许/拒绝"。
   * 返回 'granted'/'denied'；20s 无响应由本模块 Promise.race 兜底为 'timeout'（→ 408）。
   * 实现须强制 default-deny（defaultId/cancelId=拒绝）。
   */
  requestApproval?: (reason: string, hint?: string) => Promise<ApprovalResult>;
  /**
   * 收到合法请求后注入的回调（通常是 持久化 + showCatNotification）。
   * 返回 { id, stored } 会写入响应体，供 friday 判重；返回 void 则不回写。
   */
  onNotify: (alert: CatAlert, ctx: NotifyRequestContext) => NotifyHandleResult | void;
  /** server 级错误回调（如 EADDRINUSE 端口占用）；不传则仅 console.warn */
  onError?: (err: Error) => void;
}

function clampLevel(level: unknown): 1 | 2 | 3 | 4 {
  const n = typeof level === 'number' ? level : 2;
  if (n === 1 || n === 3 || n === 4) return n;
  return 2;
}

function resolveCategory(channel: NotifyRequestBody['channel'], level: 1 | 2 | 3 | 4): 'normal' | 'spirit' | undefined {
  if (channel === 'notch') return 'normal';
  if (channel === 'spirit') return 'spirit';
  // auto: 交由 classifyCatAlert 按 level 阈值（>=3 → spirit）路由
  return undefined;
}

/** 读取并解析一次请求 body；返回 null 表示已自行回写错误响应 */
function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse, done: (parsed: NotifyRequestBody) => void): void {
  let raw = '';
  let tooLarge = false;
  req.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 65536 && !tooLarge) {
      // req.destroy() 后 'end' 事件不再触发，必须在此立即回写 413，否则客户端挂起到自身超时
      tooLarge = true;
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'payload too large' }));
      req.destroy();
    }
  });
  req.on('end', () => {
    if (tooLarge) return; // 已在 data 事件回写 413
    let parsed: NotifyRequestBody;
    try {
      parsed = JSON.parse(raw) as NotifyRequestBody;
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `invalid json: ${e instanceof Error ? e.message : String(e)}` }));
      return;
    }
    done(parsed);
  });
}

// ──────────────────────────────────────────────────────────────────────────
// Friday 主动补屏：人工审批 gate（v2，破除"LLM 自主截屏"的 stalkerware 形状）
//
// friday 信息维度不足时可 POST /api/screenshot/take-now 申请立即截屏 + VLM 分析。
// 每次调用必经 4 道 gate：
//   Gate 0  reason 必填（缺失/空 → 400，不弹通知）
//   Gate 1  频率上限熔断（过去 1h granted ≥ 6 或 24h granted ≥ 30 → 429）
//           限流对象是"批准"而非"请求"：拒绝/超时不计配额，鼓励放心拒绝
//   Gate 2  人工审批 UI（index.ts 注入 requestApproval，modal default-deny，
//           20s 无响应由本模块 Promise.race 兜底为 timeout → 408）
//   Gate 3  审计日志（每次请求写 friday_screenshot_gate_log，5 种 decision）
// granted 后才调 screenshotService.captureAndAnalyze 拿 insight 返回。
// ──────────────────────────────────────────────────────────────────────────

/** 补屏请求体 */
interface ScreenshotRequestBody {
  /** 为什么需要补屏（必填，会显示给用户看） */
  reason: string;
  /** VLM prompt 前缀（可选） */
  hint?: string;
}

/** 人工审批回调返回值（20s 超时由本模块 race 兜底为 'timeout'，不在此类型内） */
export type ApprovalResult = 'granted' | 'denied';

/** audit decision（与 friday_screenshot_gate_log.decision CHECK 约束对齐） */
type GateDecision = 'granted' | 'denied' | 'timeout' | 'rate_limited' | 'bad_request';

/** 小时 / 天 granted 配额（硬约束，不可弱化） */
const HOUR_GRANT_CAP = 6;
const DAY_GRANT_CAP = 30;
/** 人工审批超时：20s 无响应默认拒绝 */
const APPROVAL_TIMEOUT_MS = 20_000;

/** 幂等建表 + 索引（启动时 exec，重复执行无副作用） */
const GATE_DDL = `CREATE TABLE IF NOT EXISTS friday_screenshot_gate_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reason TEXT NOT NULL,
  hint TEXT,
  decision TEXT NOT NULL CHECK(decision IN ('granted','denied','timeout','rate_limited','bad_request')),
  decided_in_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_frsct_gate_log_decision_created ON friday_screenshot_gate_log(decision, created_at);`;

function ensureGateSchema(): void {
  try {
    getDatabase().exec(GATE_DDL);
  } catch (e) {
    console.error('[FridayNotifyServer] gate schema init failed:', e instanceof Error ? e.message : String(e));
  }
}

function logGateDecision(o: { reason: string; hint?: string; decision: GateDecision; decidedInMs?: number }): boolean {
  try {
    getDatabase()
      .prepare('INSERT INTO friday_screenshot_gate_log (reason, hint, decision, decided_in_ms) VALUES (?, ?, ?, ?)')
      .run(o.reason, o.hint ?? null, o.decision, o.decidedInMs ?? null);
    return true;
  } catch (e) {
    console.error('[FridayNotifyServer] gate audit insert failed:', e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** 过去 1 小时 granted 次数 */
function countGrantedHour(): number {
  try {
    const row = getDatabase()
      .prepare("SELECT COUNT(*) AS c FROM friday_screenshot_gate_log WHERE decision='granted' AND created_at >= datetime('now','localtime','-1 hour')")
      .get() as { c: number } | undefined;
    return row?.c ?? 0;
  } catch (e) {
    console.error('[FridayNotifyServer] gate count(hour) failed:', e instanceof Error ? e.message : String(e));
    return Number.MAX_SAFE_INTEGER; // fail-closed：DB 异常时视为已达上限 → Gate1 触发 429
  }
}

/** 过去 24 小时 granted 次数 */
function countGrantedDay(): number {
  try {
    const row = getDatabase()
      .prepare("SELECT COUNT(*) AS c FROM friday_screenshot_gate_log WHERE decision='granted' AND created_at >= datetime('now','localtime','-1 day')")
      .get() as { c: number } | undefined;
    return row?.c ?? 0;
  } catch (e) {
    console.error('[FridayNotifyServer] gate count(day) failed:', e instanceof Error ? e.message : String(e));
    return Number.MAX_SAFE_INTEGER; // fail-closed：DB 异常时视为已达上限 → Gate1 触发 429
  }
}

/** 429 响应的 resetAt（窗口末尾 ISO 近似值） */
function resetAtIso(withinSeconds: number): string {
  return new Date(Date.now() + withinSeconds * 1000).toISOString();
}

/**
 * POST /api/screenshot/take-now 处理：4 道 gate + granted 后 captureAndAnalyze。
 * 路由在 createFridayNotifyServer 的 createServer 回调里分发到此。
 */
function handleScreenshotTakeNow(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: FridayNotifyServerOptions,
): void {
  const screenshotService = opts.screenshotService;
  const requestApproval = opts.requestApproval;

  // 单点响应守卫：保证只写一次（防 race / catch 双写）
  let responded = false;
  const send = (status: number, body: unknown): void => {
    if (responded) return;
    responded = true;
    try {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    } catch (_) {
      // 客户端已断开，忽略写错
    }
  };

  // 路由存在但 gate 未配置 → 500（不弱化为静默通过）
  if (!screenshotService || !requestApproval) {
    send(500, { ok: false, gate: 'error', error: 'screenshot_gate_not_configured' });
    return;
  }

  readJsonBody(req, res, (parsed) => {
    const body = parsed as unknown as ScreenshotRequestBody;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const hint = typeof body.hint === 'string' && body.hint.trim() ? body.hint.trim() : undefined;

    // Gate 0：reason 必填 + 最小长度 5（与 friday tool isMinLength(5) 对齐；不弹通知，直接 400）
    if (reason.length === 0) {
      logGateDecision({ reason: '', hint, decision: 'bad_request', decidedInMs: 0 });
      send(400, { ok: false, gate: 'bad_request', reason: 'reason_required' });
      return;
    }
    if (reason.length < 5) {
      logGateDecision({ reason, hint, decision: 'bad_request', decidedInMs: 0 });
      send(400, { ok: false, gate: 'bad_request', reason: 'reason_too_short', minLength: 5 });
      return;
    }

    // Gate 1：频率上限熔断（只数 granted；拒绝/超时不计配额）
    if (countGrantedHour() >= HOUR_GRANT_CAP) {
      logGateDecision({ reason, hint, decision: 'rate_limited', decidedInMs: 0 });
      send(429, { ok: false, gate: 'rate_limited', reason: 'hour_cap_6', resetAt: resetAtIso(3600) });
      return;
    }
    if (countGrantedDay() >= DAY_GRANT_CAP) {
      logGateDecision({ reason, hint, decision: 'rate_limited', decidedInMs: 0 });
      send(429, { ok: false, gate: 'rate_limited', reason: 'day_cap_30', resetAt: resetAtIso(86400) });
      return;
    }

    // Gate 2：人工审批（20s 超时默认拒绝）
    const t0 = Date.now();
    Promise.race<ApprovalResult | 'timeout'>([
      requestApproval(reason, hint),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), APPROVAL_TIMEOUT_MS)),
    ]).then(async (decision) => {
      const decidedInMs = Date.now() - t0;

      if (decision === 'denied') {
        logGateDecision({ reason, hint, decision: 'denied', decidedInMs });
        send(403, { ok: false, gate: 'denied', reason: 'user_denied', decidedInMs });
        return;
      } else if (decision === 'timeout') {
        logGateDecision({ reason, hint, decision: 'timeout', decidedInMs });
        send(408, { ok: false, gate: 'timeout', reason: 'user_no_response_in_20s', decidedInMs });
        return;
      } else if (decision === 'granted') {
        // Gate 1 re-check（close TOCTOU：审批 20s 异步窗口内可能已有并发 granted 落库；
        // 此处与下方 logGateDecision 同步连续执行无 await，better-sqlite3 run() 同步 → check→write 不可 interleaved）
        if (countGrantedHour() >= HOUR_GRANT_CAP) {
          logGateDecision({ reason, hint, decision: 'rate_limited', decidedInMs });
          send(429, { ok: false, gate: 'rate_limited', reason: 'hour_cap_6', resetAt: resetAtIso(3600) });
          return;
        }
        if (countGrantedDay() >= DAY_GRANT_CAP) {
          logGateDecision({ reason, hint, decision: 'rate_limited', decidedInMs });
          send(429, { ok: false, gate: 'rate_limited', reason: 'day_cap_30', resetAt: resetAtIso(86400) });
          return;
        }
        // Gate 3：审计 granted（capture 前写；写失败则 500 不 capture，保证"无审计不截屏"）
        const audited = logGateDecision({ reason, hint, decision: 'granted', decidedInMs });
        if (!audited) {
          send(500, { ok: false, gate: 'error', error: 'audit_write_failed' });
          return;
        }
        try {
          const captured = await screenshotService.captureAndAnalyze({ trigger: 'friday-manual', hint, reason });
          if (!captured.insight) {
            send(500, { ok: false, gate: 'error', error: 'capture_or_vlm_failed' });
            return;
          }
          send(200, {
            ok: true,
            gate: 'granted',
            insight: captured.insight,
            screenshotPath: captured.screenshotPath,
            timestamp: new Date().toISOString(),
            decidedInMs,
          });
        } catch (e) {
          send(500, { ok: false, gate: 'error', error: e instanceof Error ? e.message : String(e) });
        }
      } else {
        // 非预期 decision 值——防御性 500（绝不进入 capture）
        send(500, { ok: false, gate: 'error', error: `unexpected_approval_result: ${String(decision)}` });
      }
    }).catch((e) => {
      // requestApproval 不应 reject（dialog 不会 reject）；纯防御，此时未写 granted 审计。
      send(500, { ok: false, gate: 'error', error: e instanceof Error ? e.message : String(e) });
    });
  });
}

export function createFridayNotifyServer(opts: FridayNotifyServerOptions): http.Server {
  ensureGateSchema();
  const { onNotify, onError: onErr } = opts;
  const port = opts.port ?? 8091;

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }
    if (req.url === '/api/screenshot/take-now') {
      // Friday 主动补屏：4 道 gate + 人工审批（详见 handleScreenshotTakeNow）
      handleScreenshotTakeNow(req, res, opts);
      return;
    }
    if (req.url !== '/api/cat-notify') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }

    // localhost-only，无鉴权（与 friday skipAuthForLocalhost 对齐）
    readJsonBody(req, res, (parsed) => {
      const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
      if (!body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'body required' }));
        return;
      }

      const level = clampLevel(parsed.level);
      const message = parsed.title ? `${parsed.title}：${body}` : body;
      const alert: CatAlert = {
        level,
        message,
        emoji: typeof parsed.emoji === 'string' && parsed.emoji ? parsed.emoji : '',
        timestamp: Date.now(),
        category: resolveCategory(parsed.channel, level),
      };

      // 持久化上下文：ext_id / title / ttl（分钟→毫秒）
      const ctx: NotifyRequestContext = {
        ext_id: typeof parsed.id === 'string' && parsed.id ? parsed.id : null,
        title: typeof parsed.title === 'string' && parsed.title ? parsed.title : null,
        ttl_ms: typeof parsed.ttl === 'number' && parsed.ttl > 0 ? Math.round(parsed.ttl * 60_000) : null,
      };

      let result: NotifyHandleResult = {};
      try {
        result = onNotify(alert, ctx) ?? {};
      } catch (e) {
        console.warn('[FridayNotifyServer] onNotify threw:', e instanceof Error ? e.message : String(e));
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        // 持久化结果（向后兼容：旧 friday 不读也兼容）
        id: result.id,
        stored: result.stored,
        level: alert.level,
        channel: alert.category ?? 'auto',
        emoji: alert.emoji,
      }));
    });
  });

  server.on('error', (err) => {
    const e = err instanceof Error ? err : new Error(String(err));
    console.warn('[FridayNotifyServer] server error:', e.message);
    onErr?.(e);
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[FridayNotifyServer] listening on http://127.0.0.1:${port}`);
  });

  return server;
}
