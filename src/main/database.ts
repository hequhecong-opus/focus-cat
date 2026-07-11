import Database from 'better-sqlite3';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { ScreenshotInsight, TimelineDistribution, DistributionItem } from '../shared/types';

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
