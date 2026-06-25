/**
 * FridayNotifyServer — 专注喵对星期五开放的通知回调端
 *
 * 作用：让 friday（星期五）能反向调用专注喵的灵动岛 / 灵宠通知通道。
 * 链路：friday agent 决策 → POST /api/cat-notify → 本 server 构造 CatAlert
 *       → onNotify 回调 → showCatNotification → expandNotchWithAlert / triggerSpiritPet
 *
 * 设计要点：
 * - 纯 http 模块，不 import index.ts（避免循环依赖与 Electron 副作用）；
 *   由 index.ts 在 app ready 后注入 onNotify 回调。
 * - 仅监听 127.0.0.1（外网不可达）。本地无鉴权——与 friday 的 skipAuthForLocalhost 对齐，
 *   专注喵日常启动无需配置任何环境变量。
 * - onNotify 为 fire-and-forget：通知是异步渲染，HTTP 立即 200 返回，不阻塞 friday。
 */

import http from 'http';
import { CatAlert } from '../shared/types';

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

export function createFridayNotifyServer(opts: FridayNotifyServerOptions): http.Server {
  const { onNotify, onError: onErr } = opts;
  const port = opts.port ?? 8091;

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/cat-notify') {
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
