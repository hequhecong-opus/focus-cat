import Database from 'better-sqlite3';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { ScreenshotInsight, TimelineDistribution, DistributionItem, NotificationRecord } from '../shared/types';
// 重导出 NotificationRecord（main 侧消费方沿用 from './database'）
export type { NotificationRecord };

const DATA_DIR = path.join(os.homedir(), '.agent-dispatcher');
const LEGACY_DATA_DIR = path.join(os.homedir(), '.flowcoach');
const DB_PATH = path.join(DATA_DIR, 'agent-dispatcher.db');

let database: Database.Database | null = null;

/** 安全 JSON.parse：损坏时返回 fallback 并告警，避免主进程崩 */
function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    console.warn('[Database] JSON.parse failed, using fallback:', e instanceof Error ? e.message : String(e));
    return fallback;
  }
}

export function getDataDir(): string {
  return DATA_DIR;
}

/** 将旧目录 .flowcoach 迁移到 .agent-dispatcher（保留数据，清理废弃文件） */
function migrateFromLegacyDir(): void {
  if (!fs.existsSync(LEGACY_DATA_DIR)) return;
  if (fs.existsSync(DATA_DIR)) {
    // 新目录已存在，只清理旧目录
    try { fs.rmSync(LEGACY_DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    return;
  }
  try {
    // 先删除旧目录中的废弃文件
    const legacyDataDb = path.join(LEGACY_DATA_DIR, 'data.db');
    const legacyScreenshots = path.join(LEGACY_DATA_DIR, 'screenshots');
    for (const obsolete of [legacyDataDb, `${legacyDataDb}-shm`, `${legacyDataDb}-wal`]) {
      if (fs.existsSync(obsolete)) fs.unlinkSync(obsolete);
    }
    if (fs.existsSync(legacyScreenshots)) fs.rmSync(legacyScreenshots, { recursive: true, force: true });
    // 整个目录重命名
    fs.renameSync(LEGACY_DATA_DIR, DATA_DIR);
    console.log('[Database] Migrated .flowcoach → .agent-dispatcher');
  } catch (error) {
    console.error('[Database] Migration failed, will create fresh dir:', error);
  }
}

export function getDatabase(): Database.Database {
  if (database) return database;

  migrateFromLegacyDir();

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  try {
    database = new Database(DB_PATH);
    database.pragma('journal_mode = WAL');
    database.pragma('foreign_keys = ON');
    initializeSchema(database);
    return database;
  } catch (e) {
    // DB 文件损坏/锁定时抛出会向上冒泡可能崩主进程；此处记录诊断后重抛，调用方应 try/catch
    console.error('[Database] open failed:', e instanceof Error ? e.message : String(e));
    throw e;
  }
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS screenshot_insights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      primary_activity TEXT NOT NULL,
      activity_detail TEXT NOT NULL,
      project_name TEXT,
      content_category TEXT NOT NULL,
      browser_content TEXT,
      has_errors INTEGER NOT NULL DEFAULT 0,
      error_context TEXT,
      is_productive INTEGER NOT NULL DEFAULT 1,
      engagement_level TEXT NOT NULL DEFAULT 'medium',
      multitasking_level TEXT NOT NULL DEFAULT 'single',
      content_drilldown TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_screenshot_insights_ts ON screenshot_insights(timestamp);

    CREATE TABLE IF NOT EXISTS friday_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ext_id TEXT,
      dedup_hash TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      level INTEGER NOT NULL,
      title TEXT,
      body TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '🐱',
      channel TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'friday',
      read_at INTEGER,
      ttl_ms INTEGER,
      display_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_friday_notif_received ON friday_notifications(received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_friday_notif_unread ON friday_notifications(read_at) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_friday_notif_dedup ON friday_notifications(dedup_hash);
    CREATE INDEX IF NOT EXISTS idx_friday_notif_ext ON friday_notifications(ext_id);
  `);
}

export function insertScreenshotInsight(insight: ScreenshotInsight): void {
  const db = getDatabase();
  db.prepare(`INSERT INTO screenshot_insights
    (timestamp, primary_activity, activity_detail, project_name, content_category, browser_content, has_errors, error_context, is_productive, engagement_level, multitasking_level, content_drilldown)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      insight.timestamp, insight.primaryActivity, insight.activityDetail,
      insight.projectName, insight.contentCategory, insight.browserContent,
      insight.hasErrors ? 1 : 0, insight.errorContext,
      insight.isProductive ? 1 : 0, insight.engagementLevel, insight.multitaskingLevel,
      insight.contentDrilldown ? JSON.stringify(insight.contentDrilldown) : null,
    );
}

/** 获取指定日期范围内的截屏理解 */
export function getScreenshotInsights(startTs: number, endTs: number): ScreenshotInsight[] {
  const db = getDatabase();
  const rows = db.prepare(
    'SELECT * FROM screenshot_insights WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as any[];
  return rows.map(r => ({
    timestamp: r.timestamp,
    primaryActivity: r.primary_activity,
    activityDetail: r.activity_detail,
    projectName: r.project_name,
    contentCategory: r.content_category,
    browserContent: r.browser_content,
    hasErrors: r.has_errors === 1,
    errorContext: r.error_context,
    isProductive: r.is_productive === 1,
    engagementLevel: r.engagement_level,
    multitaskingLevel: r.multitasking_level,
    contentDrilldown: r.content_drilldown ? safeJsonParse(r.content_drilldown, null) : null,
  }));
}

/** 获取时间线数据 */
export function getTimelineEntries(startTs: number, endTs: number) {
  const db = getDatabase();
  const rows = db.prepare(
    'SELECT timestamp, primary_activity, activity_detail, content_category FROM screenshot_insights WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp DESC'
  ).all(startTs, endTs) as Array<{
    timestamp: number;
    primary_activity: string;
    activity_detail: string;
    content_category: string;
  }>;
  return rows.map(row => ({
    timestamp: row.timestamp,
    primaryActivity: row.primary_activity,
    activityDetail: row.activity_detail,
    contentCategory: row.content_category,
  }));
}

/** 活动类型标签映射 */
const ACTIVITY_LABELS: Record<string, string> = {
  coding: '编码', ai_collab: 'AI 协作', reading_docs: '阅读文档', browsing: '浏览', chatting: '聊天',
  meeting: '会议', designing: '设计', debugging: '调试', idle: '空闲',
  entertainment: '娱乐', unknown: '其他',
};

/** 工作模式标签映射 */
const WORKMODE_LABELS: Record<string, string> = {
  deep_work: '深度工作', shallow_work: '浅层工作', communication: '沟通协作',
  context_switch_tax: '上下文切换税', low_efficiency: '低效消耗',
  entertainment: '娱乐', unknown: '其他',
};

/** 时间线看板聚合分布：单次范围查询返回活动/项目/工作模式分布 + 小时/每日直方图 */
export function getTimelineDistribution(startTs: number, endTs: number): TimelineDistribution {
  const db = getDatabase();

  // 活动类型分布
  const activityRows = db.prepare(`
    SELECT primary_activity as key, COUNT(*) as cnt
    FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?
    GROUP BY primary_activity ORDER BY cnt DESC
  `).all(startTs, endTs) as Array<{ key: string; cnt: number }>;
  const activityDistribution: DistributionItem[] = activityRows.map(r => ({
    key: r.key, label: ACTIVITY_LABELS[r.key] || r.key, minutes: r.cnt,
  }));

  // 项目分布（空 → '其他'）
  const projectRows = db.prepare(`
    SELECT COALESCE(NULLIF(project_name, ''), '其他') as key, COUNT(*) as cnt
    FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?
    GROUP BY key ORDER BY cnt DESC
  `).all(startTs, endTs) as Array<{ key: string; cnt: number }>;
  const projectDistribution: DistributionItem[] = projectRows.map(r => ({
    key: r.key, label: r.key, minutes: r.cnt,
  }));

  // 工作模式分布（content_category）
  const modeRows = db.prepare(`
    SELECT content_category as key, COUNT(*) as cnt
    FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?
    GROUP BY content_category ORDER BY cnt DESC
  `).all(startTs, endTs) as Array<{ key: string; cnt: number }>;
  const workModeDistribution: DistributionItem[] = modeRows.map(r => ({
    key: r.key, label: WORKMODE_LABELS[r.key] || r.key, minutes: r.cnt,
  }));

  // 小时直方图（24 桶，localtime）
  const hourlyRows = db.prepare(`
    SELECT cast(strftime('%H', timestamp/1000, 'unixepoch', 'localtime') as integer) as hour, COUNT(*) as cnt
    FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?
    GROUP BY hour
  `).all(startTs, endTs) as Array<{ hour: number; cnt: number }>;
  const hourlyHistogram = new Array(24).fill(0);
  for (const r of hourlyRows) {
    if (r.hour >= 0 && r.hour < 24) hourlyHistogram[r.hour] = r.cnt;
  }

  // 每日直方图（范围内每个有数据的日子）
  const dailyRows = db.prepare(`
    SELECT strftime('%Y-%m-%d', timestamp/1000, 'unixepoch', 'localtime') as date, COUNT(*) as cnt
    FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?
    GROUP BY date ORDER BY date ASC
  `).all(startTs, endTs) as Array<{ date: string; cnt: number }>;
  const dailyHistogram = dailyRows.map(r => ({ date: r.date, minutes: r.cnt }));

  const totalMinutes = activityRows.reduce((s, r) => s + r.cnt, 0);

  return {
    activityDistribution, projectDistribution, workModeDistribution,
    hourlyHistogram, dailyHistogram,
    totals: { insightCount: totalMinutes, minutes: totalMinutes },
  };
}

/** 获取热力图聚合数据（按小时聚合，基于截屏洞察） */
export function getHeatmapData(startTs: number, endTs: number) {
  const db = getDatabase();
  const rows = db.prepare(`
    SELECT
      strftime('%Y-%m-%d', timestamp/1000, 'unixepoch', 'localtime') as date,
      cast(strftime('%H', timestamp/1000, 'unixepoch', 'localtime') as integer) as hour,
      count(*) as count
    FROM screenshot_insights
    WHERE timestamp BETWEEN ? AND ?
    GROUP BY date, hour
    ORDER BY date ASC, hour ASC
  `).all(startTs, endTs) as Array<{
    date: string;
    hour: number;
    count: number;
  }>;
  return rows;
}

export function closeDatabase(): void {
  if (database) {
    database.close();
    database = null;
  }
}

// ============================================
// Friday 通知持久化（friday_notifications 表）
// 设计见 ~/agentTask/runs/20260624_230403_friday_notch_persist/artifacts/design.md §2/§5
// ============================================

/** 上限：表行数硬顶 + 保留期（懒 prune，每次 insert 后触发） */
const FRIDAY_NOTIF_MAX_ROWS = 1000;
const FRIDAY_NOTIF_RETAIN_MS = 90 * 24 * 60 * 60 * 1000; // 90 天
/** 无 ext_id 时的去重窗口：同 dedup_hash 在此窗口内视为重复 */
const FRIDAY_NOTIF_DEDUP_WINDOW_MS = 10_000;

/** insert 结果 */
export interface InsertNotificationResult {
  /** 新插入记录的 id；去重命中时为既有记录 id */
  id: number;
  /** true=新增入库；false=去重命中（ext_id 或 dedup_hash 窗口内重复） */
  stored: boolean;
}

/** 计算去重指纹：level|title|body|channel 的 sha256 截断（无需密码学强度，仅做指纹） */
function computeDedupHash(level: number, title: string | null, body: string, channel: string): string {
  const crypto = require('crypto');
  return crypto
    .createHash('sha256')
    .update(`${level}|${title ?? ''}|${body}|${channel}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * 插入一条 friday 通知（含去重）。
 * - ext_id 命中 → stored=false（幂等）
 * - 无 ext_id → dedup_hash 10s 窗口内命中 → stored=false（计 display_count++）
 * - 否则 insert，返回 stored=true
 */
export function insertFridayNotification(
  alert: { level: number; message: string; emoji: string; category?: 'normal' | 'spirit' },
  opts: { source?: string; ext_id?: string | null; title?: string | null; ttl_ms?: number | null },
): InsertNotificationResult {
  const db = getDatabase();
  const receivedAt = Date.now();
  const source = opts.source ?? 'friday';
  const extId = opts.ext_id ?? null;
  const ttlMs = opts.ttl_ms ?? null;
  // body 优先取显式 title/body 拆分；alert.message 已含 title 拼接，此处存拆分后的 body
  const title = opts.title ?? null;
  const body = alert.message;
  const channel: 'normal' | 'spirit' =
    alert.category === 'spirit' ? 'spirit' : alert.category === 'normal' ? 'normal' : 'normal';
  const dedupHash = computeDedupHash(alert.level, title, body, channel);

  // 1. ext_id 幂等
  if (extId) {
    const hit = db
      .prepare('SELECT id FROM friday_notifications WHERE ext_id = ?')
      .get(extId) as { id: number } | undefined;
    if (hit) {
      // 重复显示计次，不更新 read_at
      db.prepare('UPDATE friday_notifications SET display_count = display_count + 1 WHERE id = ?').run(hit.id);
      return { id: hit.id, stored: false };
    }
  }

  // 2. dedup_hash 时间窗口
  const windowCutoff = receivedAt - FRIDAY_NOTIF_DEDUP_WINDOW_MS;
  const hashHit = db
    .prepare('SELECT id FROM friday_notifications WHERE dedup_hash = ? AND received_at >= ? ORDER BY id DESC LIMIT 1')
    .get(dedupHash, windowCutoff) as { id: number } | undefined;
  if (hashHit) {
    db.prepare('UPDATE friday_notifications SET display_count = display_count + 1 WHERE id = ?').run(hashHit.id);
    return { id: hashHit.id, stored: false };
  }

  // 3. insert
  const info = db
    .prepare(
      `INSERT INTO friday_notifications
        (ext_id, dedup_hash, received_at, level, title, body, emoji, channel, source, read_at, ttl_ms, display_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0)`,
    )
    .run(
      extId,
      dedupHash,
      receivedAt,
      alert.level,
      title,
      body,
      alert.emoji,
      channel,
      source,
      ttlMs,
    );

  // 4. 懒 prune（insert 成功后）
  pruneOldNotifications(db);

  return { id: Number(info.lastInsertRowid), stored: true };
}

/** 懒 prune：超 1000 条删尾部 + 超 90 天删除。不抛错（持久化失败不影响显示流）。 */
function pruneOldNotifications(db: Database.Database): void {
  try {
    // 容量上限
    const total = (db.prepare('SELECT COUNT(*) AS c FROM friday_notifications').get() as { c: number }).c;
    if (total > FRIDAY_NOTIF_MAX_ROWS) {
      const excess = total - 950; // 留 buffer
      db.prepare(
        `DELETE FROM friday_notifications
         WHERE id IN (SELECT id FROM friday_notifications ORDER BY received_at ASC LIMIT ?)`,
      ).run(excess);
    }
    // 保留期
    const cutoff = Date.now() - FRIDAY_NOTIF_RETAIN_MS;
    db.prepare('DELETE FROM friday_notifications WHERE received_at < ?').run(cutoff);
  } catch (e) {
    console.warn('[Database] pruneOldNotifications failed:', e instanceof Error ? e.message : String(e));
  }
}

/** 拉取历史通知（最新在上） */
export function listFridayNotifications(opts: {
  limit?: number;
  offset?: number;
  onlyUnread?: boolean;
} = {}): NotificationRecord[] {
  const db = getDatabase();
  const limit = Math.min(opts.limit ?? 200, 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  const where = opts.onlyUnread ? 'WHERE read_at IS NULL' : '';
  const rows = db
    .prepare(
      `SELECT id, ext_id, received_at, level, title, body, emoji, channel, source, read_at, ttl_ms, display_count
       FROM friday_notifications ${where}
       ORDER BY received_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset) as NotificationRecord[];
  return rows;
}

/** 未读计数（read_at IS NULL，走 partial index） */
export function getUnreadNotificationCount(): number {
  const db = getDatabase();
  return (db.prepare('SELECT COUNT(*) AS c FROM friday_notifications WHERE read_at IS NULL').get() as { c: number }).c;
}

/**
 * 标记已读。
 * - { id } 单条标记
 * - { all: true } 全部已读
 * 返回受影响行数。
 */
export function markNotificationsRead(opts: { id?: number; all?: boolean }): number {
  const db = getDatabase();
  const now = Date.now();
  let info: { changes: number };
  if (opts.all) {
    info = db.prepare('UPDATE friday_notifications SET read_at = ? WHERE read_at IS NULL').run(now);
  } else if (opts.id != null) {
    info = db.prepare('UPDATE friday_notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(now, opts.id);
  } else {
    return 0;
  }
  return info.changes;
}

/**
 * 清空通知。
 * - { onlyRead: true } 仅清已读
 * - 默认清全部
 * 返回删除行数。
 */
export function clearNotifications(opts: { onlyRead?: boolean } = {}): number {
  const db = getDatabase();
  let info: { changes: number };
  if (opts.onlyRead) {
    info = db.prepare('DELETE FROM friday_notifications WHERE read_at IS NOT NULL').run();
  } else {
    info = db.prepare('DELETE FROM friday_notifications').run();
  }
  return info.changes;
}
