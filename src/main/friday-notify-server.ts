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
 * - 仅监听 127.0.0.1，Basic Auth 复用 FRIDAY_SERVER_PASSWORD，防止本地其他进程误触。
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
  /** emoji，默认 🐱 */
  emoji?: string;
  /**
   * 通道：notch=强制灵动岛，spirit=强制灵宠，auto=按 level 自动分类（默认）。
   * 第1步验证灵动岛，默认 notch。
   */
  channel?: 'notch' | 'spirit' | 'auto';
}

export interface FridayNotifyServerOptions {
  /** Basic Auth 密码（与 FridayBridge 共用 FRIDAY_SERVER_PASSWORD） */
  password: string;
  /** 监听端口，默认 8091 */
  port?: number;
  /** 收到合法请求后注入的回调（通常是 showCatNotification） */
  onNotify: (alert: CatAlert) => void;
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
    if (raw.length > 65536) {
      tooLarge = true;
      req.destroy();
    }
  });
  req.on('end', () => {
    if (tooLarge) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'payload too large' }));
      return;
    }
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
  const { password, onNotify } = opts;
  const port = opts.port ?? 8091;
  const expectedAuth = 'Basic ' + Buffer.from(`friday:${password}`).toString('base64');

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/cat-notify') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
      return;
    }

    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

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
        emoji: typeof parsed.emoji === 'string' && parsed.emoji ? parsed.emoji : '🐱',
        timestamp: Date.now(),
        category: resolveCategory(parsed.channel, level),
      };

      try {
        onNotify(alert);
      } catch (e) {
        console.warn('[FridayNotifyServer] onNotify threw:', e instanceof Error ? e.message : String(e));
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        level: alert.level,
        channel: alert.category ?? 'auto',
        emoji: alert.emoji,
      }));
    });
  });

  server.on('error', (err) => {
    console.warn('[FridayNotifyServer] server error:', err instanceof Error ? err.message : String(err));
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[FridayNotifyServer] listening on http://127.0.0.1:${port}`);
  });

  return server;
}
