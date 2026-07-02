/**
 * FridayMonitor — 只读聚合 friday 常驻服务的六大维度快照
 *
 * 六大维度：
 *   1. Health   — friday 进程存活、:8090 端口 LISTEN 状态、启动时长、最近日志时间戳
 *   2. Skill    — ~/.friday/workspace/skills/*.skill.md 的 name/priority/triggerEvents/cooldownSec 列表
 *   3. Notify   — SQLite friday_notifications 表今日聚合（total / by-level / by-channel / 最近 20 条）
 *   4. Memory   — ~/.friday/workspace/memory 目录大小、今日 activity-log 行数、historical-notes 数量
 *   5. Performance — 从 /tmp/friday.log tail 出 VLM/inference 相关耗时，估算 p50/p90/成功率
 *   6. Error    — /tmp/friday.log 最近 500 行 error grep 计数 + 最近 2 条 preview
 *
 * 设计约束：
 *  - 只读，不改 friday 端任何代码/数据
 *  - 无第三方依赖，用 node 内置 fs/child_process/net 即可
 *  - 单次 snapshot() 期望 <300ms 完成；失败降级为 { ok:false, error } 每个维度独立不互相拖垮
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import { execSync } from 'child_process';
import Database from 'better-sqlite3';
import type {
  FridayMonitorSnapshot,
  FridaySnapshotHealth,
  FridaySnapshotSkill,
  FridaySkillItem,
  FridaySnapshotNotify,
  FridaySnapshotNotifyItem,
  FridaySnapshotMemory,
  FridaySnapshotPerf,
  FridaySnapshotError,
  FridaySnapshotErrorItem,
} from '../shared/types';

// 重导出以兼容既有 import { FridayMonitorSnapshot } from './friday-monitor'
export type {
  FridayMonitorSnapshot,
  FridaySnapshotHealth,
  FridaySnapshotSkill,
  FridaySkillItem,
  FridaySnapshotNotify,
  FridaySnapshotNotifyItem,
  FridaySnapshotMemory,
  FridaySnapshotPerf,
  FridaySnapshotError,
  FridaySnapshotErrorItem,
};

const FRIDAY_WORKSPACE = path.join(os.homedir(), '.friday', 'workspace');
const SKILLS_DIR = path.join(FRIDAY_WORKSPACE, 'skills');
const MEMORY_DIR = path.join(FRIDAY_WORKSPACE, 'memory');
const ACTIVITY_LOG_DIR = path.join(MEMORY_DIR, 'activity-log');
const HISTORICAL_NOTES_DIR = path.join(MEMORY_DIR, 'historical-notes');
const CONTEXT_STORE_DIR = path.join(MEMORY_DIR, 'context-store');
const FRIDAY_LOG = '/tmp/friday.log';
const FRIDAY_DB = path.join(os.homedir(), '.focuscat', 'focuscat.db');
const FRIDAY_PORT = 8090;

// ===== 类型定义 =====
// 类型定义已提到 src/shared/types.ts（主/渲染共享），本文件仅重导出以兼容既有 import 路径。

// ===== 工具函数 =====

/** 尝试快速探测 127.0.0.1:port 是否 LISTEN（本地 socket connect，2s 超时） */
function checkPortListening(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (result: boolean) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
    try {
      socket.connect(port, '127.0.0.1');
    } catch {
      finish(false);
    }
  });
}

/** 用 lsof 查监听 :port 的 PID（macOS 常规做法，纯只读） */
function findListeningPid(port: number): number | null {
  try {
    const out = execSync(`lsof -iTCP:${port} -sTCP:LISTEN -n -P`, {
      encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.trim().split('\n').slice(1);
    for (const l of lines) {
      const parts = l.split(/\s+/);
      const pid = Number(parts[1]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  } catch {
    return null;
  }
  return null;
}

/** ps 拿进程启动 elapsed（秒） */
function getProcessUptimeSec(pid: number): number | null {
  try {
    // ps -o etime -p PID 输出如 "[[dd-]hh:]mm:ss"
    const out = execSync(`ps -o etime= -p ${pid}`, {
      encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return parseEtime(out);
  } catch {
    return null;
  }
}

/** 解析 ps etime "[[dd-]hh:]mm:ss" → 秒数 */
export function parseEtime(raw: string): number | null {
  if (!raw) return null;
  // 可能形式：MM:SS / HH:MM:SS / DD-HH:MM:SS
  let days = 0;
  let rest = raw;
  const dashIdx = rest.indexOf('-');
  if (dashIdx >= 0) {
    days = Number(rest.slice(0, dashIdx));
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  let h = 0, m = 0, s = 0;
  if (parts.length === 3) { [h, m, s] = parts; }
  else if (parts.length === 2) { [m, s] = parts; }
  else if (parts.length === 1) { [s] = parts; }
  else return null;
  return days * 86400 + h * 3600 + m * 60 + s;
}

/** 秒数格式化为 "1h 23m" / "10m 6s" */
export function fmtUptime(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60), mm = m % 60;
  if (h < 24) return `${h}h ${mm}m`;
  const d = Math.floor(h / 24), hh = h % 24;
  return `${d}d ${hh}h`;
}

/** 简易 YAML frontmatter 解析（skill.md 顶部 --- ... --- 块）。够用不追求完整规范。 */
function parseSkillFrontmatter(text: string): {
  name?: string;
  priority?: number;
  triggerEvents?: string[];
  cooldownSec?: number;
  id?: string;
} {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) return {};
  const body = m[1];
  const out: any = {};
  const lines = body.split('\n');
  let arrKey: string | null = null;
  const arrBuf: Record<string, string[]> = {};
  for (const rawLine of lines) {
    if (!rawLine.trim()) { arrKey = null; continue; }
    // 数组续行 "  - value"
    const arrItem = rawLine.match(/^\s+-\s+(.+?)\s*$/);
    if (arrItem && arrKey) {
      arrBuf[arrKey] = arrBuf[arrKey] || [];
      arrBuf[arrKey].push(arrItem[1].replace(/^["']|["']$/g, ''));
      continue;
    }
    const kv = rawLine.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) { arrKey = null; continue; }
    const key = kv[1];
    const rawVal = kv[2].trim();
    if (rawVal === '') { arrKey = key; continue; }
    arrKey = null;
    let val: any = rawVal.replace(/^["']|["']$/g, '');
    if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
    out[key] = val;
  }
  Object.assign(out, arrBuf);
  return out;
}

// ===== 维度实现 =====

async function collectHealth(): Promise<FridaySnapshotHealth> {
  try {
    const pid = findListeningPid(FRIDAY_PORT);
    const portListening = await checkPortListening(FRIDAY_PORT);
    const uptimeSec = pid ? getProcessUptimeSec(pid) : null;
    const uptimeText = uptimeSec != null ? fmtUptime(uptimeSec) : null;

    // last log timestamp: tail 最后 1 行，找 [HH:MM:SS.ms] 前缀，用今天当 fallback
    let lastLogAt: number | null = null;
    let lastLogAgoSec: number | null = null;
    try {
      if (fs.existsSync(FRIDAY_LOG)) {
        const buf = tailFileSync(FRIDAY_LOG, 4096);
        const lines = buf.split('\n').filter((l) => l.trim());
        // 从后往前找第一条含时间戳的
        for (let i = lines.length - 1; i >= 0; i--) {
          const m = lines[i].match(/\[(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/);
          if (m) {
            const now = new Date();
            const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(),
              Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 0));
            // 若解析时间比 now 大很多（负增量），可能是昨日日志，回退 1 天
            let ts = dt.getTime();
            if (ts > Date.now() + 60_000) ts -= 86400_000;
            lastLogAt = ts;
            lastLogAgoSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
            break;
          }
        }
      }
    } catch { /* swallow */ }

    return {
      ok: true,
      pid,
      portListening,
      uptimeSec,
      uptimeText,
      lastLogAt,
      lastLogAgoSec,
    };
  } catch (e) {
    return {
      ok: false,
      pid: null,
      portListening: false,
      uptimeSec: null,
      uptimeText: null,
      lastLogAt: null,
      lastLogAgoSec: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 从文件末尾抓最多 N 字节（避免加载整个大 log） */
function tailFileSync(filePath: string, bytes: number): string {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function collectSkill(): FridaySnapshotSkill {
  try {
    if (!fs.existsSync(SKILLS_DIR)) {
      return { ok: true, count: 0, items: [] };
    }
    const files = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith('.skill.md'));
    const todayJsonl = todayActivityLogPath();
    const jsonlContent = todayJsonl && fs.existsSync(todayJsonl)
      ? safeReadTail(todayJsonl, 1024 * 1024) : '';  // 最多 1MB

    const items: FridaySkillItem[] = files.map((f) => {
      const full = path.join(SKILLS_DIR, f);
      let fm: ReturnType<typeof parseSkillFrontmatter> = {};
      try {
        const raw = fs.readFileSync(full, 'utf8');
        fm = parseSkillFrontmatter(raw);
      } catch { /* ignore per-file failure */ }
      const name = String(fm.name || fm.id || f.replace(/\.skill\.md$/, ''));
      const priority = typeof fm.priority === 'number' ? fm.priority : null;
      const triggerEvents = Array.isArray(fm.triggerEvents) ? fm.triggerEvents : [];
      const cooldownSec = typeof fm.cooldownSec === 'number' ? fm.cooldownSec : null;

      // 触发次数：grep skill id/文件名前缀在 activity-log 出现次数（简易 heuristic）
      const idNeedle = String(fm.id || f.replace(/\.skill\.md$/, ''));
      const count = idNeedle && jsonlContent
        ? countOccurrences(jsonlContent, idNeedle) : 0;

      return { name, priority, triggerEvents, cooldownSec, todayTriggerCount: count };
    });
    // 按 priority desc 排（null 落底）
    items.sort((a, b) => {
      if (a.priority == null && b.priority == null) return a.name.localeCompare(b.name);
      if (a.priority == null) return 1;
      if (b.priority == null) return -1;
      return b.priority - a.priority;
    });
    return { ok: true, count: items.length, items };
  } catch (e) {
    return { ok: false, count: 0, items: [], error: e instanceof Error ? e.message : String(e) };
  }
}

function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = hay.indexOf(needle, idx);
    if (found < 0) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

function safeReadTail(filePath: string, bytes: number): string {
  try { return tailFileSync(filePath, bytes); } catch { return ''; }
}

function todayActivityLogPath(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return path.join(ACTIVITY_LOG_DIR, `${y}-${m}-${d}.jsonl`);
}

function collectNotify(): FridaySnapshotNotify {
  let db: Database.Database | null = null;
  try {
    if (!fs.existsSync(FRIDAY_DB)) {
      return { ok: false, todayTotal: 0, byLevel: {}, byChannel: {}, recent: [], error: 'db not found' };
    }
    // 只读打开，避免与主 DB 单例竞争写锁；readonly + fileMustExist
    db = new Database(FRIDAY_DB, { readonly: true, fileMustExist: true });

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    const totalRow = db.prepare(
      'SELECT COUNT(*) AS c FROM friday_notifications WHERE received_at >= ?'
    ).get(startOfDay) as { c: number };
    const todayTotal = totalRow.c;

    const byLevelRows = db.prepare(
      'SELECT level, COUNT(*) AS c FROM friday_notifications WHERE received_at >= ? GROUP BY level'
    ).all(startOfDay) as Array<{ level: number; c: number }>;
    const byLevel: Record<string, number> = {};
    byLevelRows.forEach((r) => { byLevel[String(r.level)] = r.c; });

    const byChannelRows = db.prepare(
      'SELECT channel, COUNT(*) AS c FROM friday_notifications WHERE received_at >= ? GROUP BY channel'
    ).all(startOfDay) as Array<{ channel: string; c: number }>;
    const byChannel: Record<string, number> = {};
    byChannelRows.forEach((r) => { byChannel[r.channel] = r.c; });

    const recentRows = db.prepare(
      `SELECT id, received_at, level, title, body, channel
       FROM friday_notifications
       ORDER BY received_at DESC LIMIT 20`
    ).all() as Array<{ id: number; received_at: number; level: number; title: string | null; body: string; channel: string }>;
    const recent: FridaySnapshotNotifyItem[] = recentRows.map((r) => ({
      id: r.id,
      received_at: r.received_at,
      level: r.level,
      title: r.title,
      bodyPreview: (r.body || '').slice(0, 80),
      channel: r.channel,
    }));

    return { ok: true, todayTotal, byLevel, byChannel, recent };
  } catch (e) {
    return { ok: false, todayTotal: 0, byLevel: {}, byChannel: {}, recent: [], error: e instanceof Error ? e.message : String(e) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function collectMemory(): FridaySnapshotMemory {
  try {
    const totalBytes = fs.existsSync(MEMORY_DIR) ? dirSize(MEMORY_DIR) : 0;
    const totalMB = Math.round(totalBytes / 1024 / 1024 * 100) / 100;

    const todayJsonl = todayActivityLogPath();
    let activityLogTodayLines = 0;
    let activityLogTodayFile: string | null = null;
    if (fs.existsSync(todayJsonl)) {
      activityLogTodayFile = todayJsonl;
      activityLogTodayLines = countLines(todayJsonl);
    }

    const historicalNotesCount = fs.existsSync(HISTORICAL_NOTES_DIR)
      ? fs.readdirSync(HISTORICAL_NOTES_DIR).filter((f) => f.endsWith('.md')).length
      : 0;

    const contextStoreItems = fs.existsSync(CONTEXT_STORE_DIR)
      ? fs.readdirSync(CONTEXT_STORE_DIR).length
      : 0;

    return {
      ok: true,
      totalMB,
      activityLogTodayLines,
      activityLogTodayFile,
      historicalNotesCount,
      contextStoreItems,
    };
  } catch (e) {
    return {
      ok: false,
      totalMB: 0,
      activityLogTodayLines: 0,
      activityLogTodayFile: null,
      historicalNotesCount: 0,
      contextStoreItems: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** 递归目录大小（简单实现，最大深度限制 6） */
function dirSize(dir: string, depth = 0): number {
  if (depth > 6) return 0;
  let total = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) {
        total += dirSize(full, depth + 1);
      } else if (ent.isFile()) {
        total += fs.statSync(full).size;
      }
    } catch { /* per-entry ignore */ }
  }
  return total;
}

/** 快速行计数：不加载整个文件到内存，按 chunk 计数 '\n' */
function countLines(filePath: string): number {
  try {
    const fd = fs.openSync(filePath, 'r');
    const bufSize = 64 * 1024;
    const buf = Buffer.alloc(bufSize);
    let count = 0;
    let bytesRead: number;
    let lastByte = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, bufSize, null)) > 0) {
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 10) count++;
        lastByte = buf[i];
      }
    }
    fs.closeSync(fd);
    // 若文件末尾没有换行但有内容，最后一行也算
    if (lastByte !== 10 && lastByte !== 0) count++;
    return count;
  } catch {
    return 0;
  }
}

function collectPerf(): FridaySnapshotPerf {
  try {
    if (!fs.existsSync(FRIDAY_LOG)) {
      return { ok: true, source: 'no-data', samples: 0, p50Ms: null, p90Ms: null, successRate: null, note: 'no friday.log' };
    }
    // 从 log tail 里 grep VLM/inference 相关耗时行，格式很松，做 best-effort
    const buf = tailFileSync(FRIDAY_LOG, 512 * 1024);  // 最多 512KB
    const lines = buf.split('\n');
    // 匹配几种耗时模式：
    //   "in 1234ms" / "took 1.2s" / "durationMs: 1234"
    const durMs: number[] = [];
    let successCount = 0;
    let vlmCount = 0;
    for (const l of lines) {
      const lower = l.toLowerCase();
      if (!lower.includes('vlm') && !lower.includes('screenshot_insight') && !lower.includes('inference')) continue;
      vlmCount++;
      const inMs = l.match(/in\s+(\d{2,7})\s*ms\b/i);
      const took = l.match(/took\s+(\d+(?:\.\d+)?)\s*s\b/i);
      const dur = l.match(/duration_?ms\D+(\d{2,7})/i);
      let ms: number | null = null;
      if (inMs) ms = Number(inMs[1]);
      else if (took) ms = Math.round(Number(took[1]) * 1000);
      else if (dur) ms = Number(dur[1]);
      if (ms != null && Number.isFinite(ms)) durMs.push(ms);
      if (/✅|success|complete|完成/i.test(l)) successCount++;
    }
    if (durMs.length === 0) {
      return {
        ok: true, source: 'log-grep', samples: 0,
        p50Ms: null, p90Ms: null,
        successRate: vlmCount > 0 ? successCount / vlmCount : null,
        note: vlmCount > 0 ? `${vlmCount} vlm/inference log lines, no explicit duration extracted` : 'no vlm/inference lines in tail window',
      };
    }
    durMs.sort((a, b) => a - b);
    const p50 = durMs[Math.floor(durMs.length * 0.5)];
    const p90 = durMs[Math.floor(durMs.length * 0.9)];
    return {
      ok: true, source: 'log-grep', samples: durMs.length,
      p50Ms: p50, p90Ms: p90,
      successRate: vlmCount > 0 ? Math.min(1, successCount / vlmCount) : null,
    };
  } catch (e) {
    return { ok: false, source: 'no-data', samples: 0, p50Ms: null, p90Ms: null, successRate: null, error: e instanceof Error ? e.message : String(e) };
  }
}

function collectErrors(): FridaySnapshotError {
  try {
    if (!fs.existsSync(FRIDAY_LOG)) {
      return { ok: true, recentErrorCount: 0, windowLines: 0, recent: [] };
    }
    const buf = tailFileSync(FRIDAY_LOG, 256 * 1024);
    const allLines = buf.split('\n').filter((l) => l.length > 0);
    // 取最后 500 行
    const window = allLines.slice(-500);
    const re = /error|failed|exception/i;
    // 排除"errorCount:0" / "no error" 这种误报
    const excludeRe = /error(count|_count)?\s*[:=]\s*0|no\s+error|errors?\s*[:=]\s*\[\]/i;
    const hits: FridaySnapshotErrorItem[] = [];
    for (const l of window) {
      if (excludeRe.test(l)) continue;
      if (re.test(l)) {
        const tsMatch = l.match(/\[(\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)\]/);
        hits.push({ timestamp: tsMatch ? tsMatch[1] : null, line: l.slice(0, 300) });
      }
    }
    const recent = hits.slice(-2);
    return { ok: true, recentErrorCount: hits.length, windowLines: window.length, recent };
  } catch (e) {
    return { ok: false, recentErrorCount: 0, windowLines: 0, recent: [], error: e instanceof Error ? e.message : String(e) };
  }
}

// ===== 对外主入口 =====

export async function getFridayMonitorSnapshot(): Promise<FridayMonitorSnapshot> {
  const t0 = Date.now();
  // 并行采集（Health 需要 await 端口探测；其他 sync 立即完成）
  const [health, skill, notify, memory, perf, errors] = await Promise.all([
    collectHealth(),
    Promise.resolve(collectSkill()),
    Promise.resolve(collectNotify()),
    Promise.resolve(collectMemory()),
    Promise.resolve(collectPerf()),
    Promise.resolve(collectErrors()),
  ]);
  const generatedAt = Date.now();
  // 采集耗时观测（>500ms 提示）
  if (generatedAt - t0 > 500) {
    console.warn(`[FridayMonitor] snapshot slow: ${generatedAt - t0}ms`);
  }
  return { generatedAt, health, skill, notify, memory, perf, errors };
}
