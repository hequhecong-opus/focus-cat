import Database from 'better-sqlite3';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { DailyReport, WorkModeStats, ScreenshotInsight, GitSnapshot } from '../shared/types';

const DATA_DIR = path.join(os.homedir(), '.focuscat');
const LEGACY_DATA_DIR = path.join(os.homedir(), '.flowcoach');
const DB_PATH = path.join(DATA_DIR, 'focuscat.db');

let database: Database.Database | null = null;

export function getDataDir(): string {
  return DATA_DIR;
}

/** 将旧目录 .flowcoach 迁移到 .focuscat（保留数据，清理废弃文件） */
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
    console.log('[Database] Migrated .flowcoach → .focuscat');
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

  database = new Database(DB_PATH);
  database.pragma('journal_mode = WAL');
  database.pragma('foreign_keys = ON');
  initializeSchema(database);
  return database;
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS window_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      app_name TEXT NOT NULL,
      window_title TEXT NOT NULL,
      bundle_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS keyboard_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      key_count INTEGER NOT NULL,
      interval_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_switch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      from_app TEXT NOT NULL,
      to_app TEXT NOT NULL,
      from_bundle_id TEXT NOT NULL,
      to_bundle_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      narrative TEXT NOT NULL,
      mode_stats TEXT NOT NULL,
      suggestions TEXT NOT NULL,
      total_work_minutes INTEGER NOT NULL,
      deep_work_minutes INTEGER NOT NULL,
      longest_flow_minutes INTEGER NOT NULL,
      flow_interruptions INTEGER NOT NULL,
      extended_data TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_time INTEGER NOT NULL,
      end_time INTEGER,
      duration_minutes INTEGER,
      interruptions INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS mouse_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      move_pixels INTEGER NOT NULL,
      move_count INTEGER NOT NULL,
      click_count INTEGER NOT NULL,
      scroll_delta_y INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS browser_url_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      url TEXT NOT NULL,
      domain TEXT NOT NULL,
      browser_app TEXT NOT NULL,
      browser_bundle_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      idle_seconds INTEGER NOT NULL,
      screen_count INTEGER NOT NULL,
      battery_level INTEGER NOT NULL,
      is_charging INTEGER NOT NULL,
      mic_in_use INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS screen_lock_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      is_locked INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clipboard_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      source_app TEXT NOT NULL,
      source_bundle_id TEXT NOT NULL,
      content_type TEXT NOT NULL,
      content_length INTEGER NOT NULL
    );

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

    CREATE TABLE IF NOT EXISTS git_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp INTEGER NOT NULL,
      project_path TEXT NOT NULL,
      project_name TEXT NOT NULL,
      current_branch TEXT NOT NULL,
      recent_commits TEXT NOT NULL,
      uncommitted_changed_files INTEGER NOT NULL DEFAULT 0,
      uncommitted_insertions INTEGER NOT NULL DEFAULT 0,
      uncommitted_deletions INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_window_events_ts ON window_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_keyboard_events_ts ON keyboard_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_app_switch_ts ON app_switch_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_daily_reports_date ON daily_reports(date);
    CREATE INDEX IF NOT EXISTS idx_mouse_events_ts ON mouse_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_browser_url_ts ON browser_url_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_system_events_ts ON system_events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_screenshot_insights_ts ON screenshot_insights(timestamp);
    CREATE INDEX IF NOT EXISTS idx_git_snapshots_ts ON git_snapshots(timestamp);
  `);

  // Migration: 给已有的 daily_reports 表添加 extended_data 列
  try {
    db.prepare('ALTER TABLE daily_reports ADD COLUMN extended_data TEXT').run();
  } catch {
    // 列已存在时会报错，忽略
  }
}

export function insertWindowEvent(timestamp: number, appName: string, windowTitle: string, bundleId: string): void {
  const db = getDatabase();
  db.prepare('INSERT INTO window_events (timestamp, app_name, window_title, bundle_id) VALUES (?, ?, ?, ?)')
    .run(timestamp, appName, windowTitle, bundleId);
}

export function insertKeyboardEvent(timestamp: number, keyCount: number, intervalMs: number): void {
  const db = getDatabase();
  db.prepare('INSERT INTO keyboard_events (timestamp, key_count, interval_ms) VALUES (?, ?, ?)')
    .run(timestamp, keyCount, intervalMs);
}

export function insertAppSwitchEvent(
  timestamp: number, fromApp: string, toApp: string, fromBundleId: string, toBundleId: string
): void {
  const db = getDatabase();
  db.prepare(
    'INSERT INTO app_switch_events (timestamp, from_app, to_app, from_bundle_id, to_bundle_id) VALUES (?, ?, ?, ?, ?)'
  ).run(timestamp, fromApp, toApp, fromBundleId, toBundleId);
}

export function saveDailyReport(report: DailyReport): void {
  const db = getDatabase();
  const extendedData = JSON.stringify({
    workTimeline: report.workTimeline || null,
    diagnosis: report.diagnosis || null,
    structuredSuggestions: report.structuredSuggestions || null,
  });
  db.prepare(`
    INSERT OR REPLACE INTO daily_reports
      (date, narrative, mode_stats, suggestions, total_work_minutes, deep_work_minutes, longest_flow_minutes, flow_interruptions, extended_data, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    report.date,
    report.narrative,
    JSON.stringify(report.modeStats),
    JSON.stringify(report.suggestions),
    report.totalWorkMinutes,
    report.deepWorkMinutes,
    report.longestFlowMinutes,
    report.flowInterruptions,
    extendedData,
    Date.now()
  );
}

export function getDailyReport(date: string): DailyReport | null {
  const db = getDatabase();
  const row = db.prepare('SELECT * FROM daily_reports WHERE date = ?').get(date) as any;
  if (!row) return null;
  return parseDailyReportRow(row);
}

export function getRecentReports(limit: number = 7): DailyReport[] {
  const db = getDatabase();
  const rows = db.prepare('SELECT * FROM daily_reports ORDER BY date DESC LIMIT ?').all(limit) as any[];
  return rows.map(parseDailyReportRow);
}

function parseDailyReportRow(row: any): DailyReport {
  const extended = row.extended_data ? JSON.parse(row.extended_data) : {};
  return {
    date: row.date,
    narrative: row.narrative,
    modeStats: JSON.parse(row.mode_stats) as WorkModeStats[],
    suggestions: JSON.parse(row.suggestions) as string[],
    totalWorkMinutes: row.total_work_minutes,
    deepWorkMinutes: row.deep_work_minutes,
    longestFlowMinutes: row.longest_flow_minutes,
    flowInterruptions: row.flow_interruptions,
    workTimeline: extended.workTimeline || undefined,
    diagnosis: extended.diagnosis || undefined,
    structuredSuggestions: extended.structuredSuggestions || undefined,
  };
}

/** 获取指定日期范围内的窗口事件 */
export function getWindowEvents(startTs: number, endTs: number) {
  const db = getDatabase();
  return db.prepare(
    'SELECT * FROM window_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as Array<{
    timestamp: number; app_name: string; window_title: string; bundle_id: string;
  }>;
}

/** 获取指定日期范围内的 App 切换事件 */
export function getAppSwitchEvents(startTs: number, endTs: number) {
  const db = getDatabase();
  return db.prepare(
    'SELECT * FROM app_switch_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as Array<{
    timestamp: number; from_app: string; to_app: string; from_bundle_id: string; to_bundle_id: string;
  }>;
}

/** 获取指定日期范围内的键盘事件 */
export function getKeyboardEvents(startTs: number, endTs: number) {
  const db = getDatabase();
  return db.prepare(
    'SELECT * FROM keyboard_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as Array<{
    timestamp: number; key_count: number; interval_ms: number;
  }>;
}

// ===== 新增信号源的 insert/query 函数 =====

export function insertMouseEvent(
  timestamp: number, movePixels: number, moveCount: number, clickCount: number, scrollDeltaY: number
): void {
  const db = getDatabase();
  db.prepare('INSERT INTO mouse_events (timestamp, move_pixels, move_count, click_count, scroll_delta_y) VALUES (?, ?, ?, ?, ?)')
    .run(timestamp, movePixels, moveCount, clickCount, scrollDeltaY);
}

export function insertBrowserUrlEvent(
  timestamp: number, url: string, domain: string, browserApp: string, browserBundleId: string
): void {
  const db = getDatabase();
  db.prepare('INSERT INTO browser_url_events (timestamp, url, domain, browser_app, browser_bundle_id) VALUES (?, ?, ?, ?, ?)')
    .run(timestamp, url, domain, browserApp, browserBundleId);
}

export function insertSystemEvent(
  timestamp: number, idleSeconds: number, screenCount: number, batteryLevel: number, isCharging: boolean, micInUse: boolean
): void {
  const db = getDatabase();
  db.prepare('INSERT INTO system_events (timestamp, idle_seconds, screen_count, battery_level, is_charging, mic_in_use) VALUES (?, ?, ?, ?, ?, ?)')
    .run(timestamp, idleSeconds, screenCount, batteryLevel, isCharging ? 1 : 0, micInUse ? 1 : 0);
}

export function insertScreenLockEvent(timestamp: number, isLocked: boolean): void {
  const db = getDatabase();
  db.prepare('INSERT INTO screen_lock_events (timestamp, is_locked) VALUES (?, ?)')
    .run(timestamp, isLocked ? 1 : 0);
}

export function insertClipboardEvent(
  timestamp: number, sourceApp: string, sourceBundleId: string, contentType: string, contentLength: number
): void {
  const db = getDatabase();
  db.prepare('INSERT INTO clipboard_events (timestamp, source_app, source_bundle_id, content_type, content_length) VALUES (?, ?, ?, ?, ?)')
    .run(timestamp, sourceApp, sourceBundleId, contentType, contentLength);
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

export function insertGitSnapshot(snapshot: GitSnapshot): void {
  const db = getDatabase();
  db.prepare(`INSERT INTO git_snapshots
    (timestamp, project_path, project_name, current_branch, recent_commits, uncommitted_changed_files, uncommitted_insertions, uncommitted_deletions)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      snapshot.timestamp, snapshot.projectPath, snapshot.projectName,
      snapshot.currentBranch, JSON.stringify(snapshot.recentCommits),
      snapshot.uncommittedChanges.changedFiles, snapshot.uncommittedChanges.insertions, snapshot.uncommittedChanges.deletions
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
    contentDrilldown: r.content_drilldown ? JSON.parse(r.content_drilldown) : null,
  }));
}

/** 获取指定日期范围内的 Git 快照 */
export function getGitSnapshots(startTs: number, endTs: number): GitSnapshot[] {
  const db = getDatabase();
  const rows = db.prepare(
    'SELECT * FROM git_snapshots WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as any[];
  return rows.map(r => ({
    timestamp: r.timestamp,
    projectPath: r.project_path,
    projectName: r.project_name,
    currentBranch: r.current_branch,
    recentCommits: JSON.parse(r.recent_commits),
    uncommittedChanges: {
      changedFiles: r.uncommitted_changed_files,
      insertions: r.uncommitted_insertions,
      deletions: r.uncommitted_deletions,
    },
  }));
}

/** 获取指定日期范围内的浏览器 URL 事件 */
export function getBrowserUrlEvents(startTs: number, endTs: number) {
  const db = getDatabase();
  return db.prepare(
    'SELECT * FROM browser_url_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as Array<{
    timestamp: number; url: string; domain: string; browser_app: string;
  }>;
}

/** 获取指定日期范围内的系统事件 */
export function getSystemEvents(startTs: number, endTs: number) {
  const db = getDatabase();
  return db.prepare(
    'SELECT * FROM system_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp'
  ).all(startTs, endTs) as Array<{
    timestamp: number; idle_seconds: number; screen_count: number;
    battery_level: number; is_charging: number; mic_in_use: number;
  }>;
}

export function insertFlowSession(startTime: number): number {
  const db = getDatabase();
  const result = db.prepare('INSERT INTO flow_sessions (start_time) VALUES (?)').run(startTime);
  return Number(result.lastInsertRowid);
}

export function endFlowSession(sessionId: number, endTime: number, durationMinutes: number, interruptions: number): void {
  const db = getDatabase();
  db.prepare('UPDATE flow_sessions SET end_time = ?, duration_minutes = ?, interruptions = ? WHERE id = ?')
    .run(endTime, durationMinutes, interruptions, sessionId);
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

/** 获取统计概要 */
export function getTodayStats(startTs: number, endTs: number) {
  const db = getDatabase();

  const eventCount = db.prepare(
    'SELECT COUNT(*) as count FROM window_events WHERE timestamp BETWEEN ? AND ?'
  ).get(startTs, endTs) as { count: number };

  const insightCount = db.prepare(
    'SELECT COUNT(*) as count FROM screenshot_insights WHERE timestamp BETWEEN ? AND ?'
  ).get(startTs, endTs) as { count: number };

  const timeRange = db.prepare(
    'SELECT MIN(timestamp) as firstEventTs, MAX(timestamp) as lastEventTs FROM window_events WHERE timestamp BETWEEN ? AND ?'
  ).get(startTs, endTs) as { firstEventTs: number | null; lastEventTs: number | null };

  const focusMinutes = calcActiveMinutes(db, startTs, endTs);

  const topActivityRow = db.prepare(`
    SELECT primary_activity as topActivity
    FROM screenshot_insights
    WHERE timestamp BETWEEN ? AND ?
    GROUP BY primary_activity
    ORDER BY COUNT(*) DESC
    LIMIT 1
  `).get(startTs, endTs) as { topActivity: string } | undefined;

  return {
    eventCount: eventCount.count,
    insightCount: insightCount.count,
    firstEventTs: timeRange.firstEventTs,
    lastEventTs: timeRange.lastEventTs,
    focusMinutes,
    topActivity: topActivityRow?.topActivity || null,
  };
}

/**
 * 基于 window_events 时间戳序列计算活跃时长。
 * 相邻事件间隔 ≤ 5分钟视为连续活跃，超过则视为中断。
 */
function calcActiveMinutes(db: Database.Database, startTs: number, endTs: number): number {
  const MAX_GAP_MS = 5 * 60 * 1000;
  const timestamps = db.prepare(
    'SELECT timestamp FROM window_events WHERE timestamp BETWEEN ? AND ? ORDER BY timestamp ASC'
  ).pluck().all(startTs, endTs) as number[];

  if (timestamps.length < 2) return timestamps.length > 0 ? 1 : 0;

  let totalMs = 0;
  let segmentStart = timestamps[0];
  let prevTs = timestamps[0];

  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i] - prevTs;
    if (gap > MAX_GAP_MS) {
      totalMs += prevTs - segmentStart;
      segmentStart = timestamps[i];
    }
    prevTs = timestamps[i];
  }
  totalMs += prevTs - segmentStart;

  return Math.round(totalMs / 60000);
}

export function closeDatabase(): void {
  if (database) {
    database.close();
    database = null;
  }
}

// ===== 数据清理策略 =====

/** 聚合归档表 schema（首次调用时创建） */
function ensureArchiveTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archived_daily_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      window_event_count INTEGER NOT NULL DEFAULT 0,
      keyboard_event_count INTEGER NOT NULL DEFAULT 0,
      mouse_event_count INTEGER NOT NULL DEFAULT 0,
      total_key_count INTEGER NOT NULL DEFAULT 0,
      total_click_count INTEGER NOT NULL DEFAULT 0,
      total_move_pixels INTEGER NOT NULL DEFAULT 0,
      active_minutes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);
}

/**
 * 对超过 30 天的高频原始事件进行聚合归档 + 清理。
 * 聚合维度：按天统计 window_events / keyboard_events / mouse_events 的核心指标
 * 清理：删除已聚合的原始行
 * 保留：daily_reports / screenshot_insights / flow_sessions / git_snapshots（不清理）
 *
 * 幂等：已归档日期不会重复处理（archived_daily_stats.date UNIQUE）
 */
export function runDataCleanup(): { archivedDays: number; deletedRows: number } {
  const db = getDatabase();
  ensureArchiveTables(db);

  const cutoffTs = Date.now() - 30 * 24 * 60 * 60 * 1000;
  let archivedDays = 0;
  let deletedRows = 0;

  // 查找需要归档的日期（有 window_events 且早于 30 天前）
  const dates = db.prepare(`
    SELECT DISTINCT strftime('%Y-%m-%d', timestamp/1000, 'unixepoch', 'localtime') as date
    FROM window_events
    WHERE timestamp < ?
    ORDER BY date ASC
  `).pluck().all(cutoffTs) as string[];

  for (const dateStr of dates) {
    // 检查是否已归档
    const existing = db.prepare('SELECT 1 FROM archived_daily_stats WHERE date = ?').get(dateStr);
    if (existing) continue;

    // 计算当天时间范围
    const [year, month, day] = dateStr.split('-').map(Number);
    const dayStart = new Date(year, month - 1, day).getTime();
    const dayEnd = dayStart + 24 * 60 * 60 * 1000;

    // 聚合各表指标
    const windowCount = (db.prepare(
      'SELECT COUNT(*) FROM window_events WHERE timestamp >= ? AND timestamp < ?'
    ).pluck().get(dayStart, dayEnd) as number) || 0;

    const keyboardStats = db.prepare(
      'SELECT COUNT(*) as cnt, COALESCE(SUM(key_count), 0) as total_keys FROM keyboard_events WHERE timestamp >= ? AND timestamp < ?'
    ).get(dayStart, dayEnd) as { cnt: number; total_keys: number };

    const mouseStats = db.prepare(
      'SELECT COUNT(*) as cnt, COALESCE(SUM(click_count), 0) as total_clicks, COALESCE(SUM(move_pixels), 0) as total_pixels FROM mouse_events WHERE timestamp >= ? AND timestamp < ?'
    ).get(dayStart, dayEnd) as { cnt: number; total_clicks: number; total_pixels: number };

    const activeMin = calcActiveMinutes(db, dayStart, dayEnd);

    // 写入归档表
    db.prepare(`
      INSERT OR IGNORE INTO archived_daily_stats
        (date, window_event_count, keyboard_event_count, mouse_event_count, total_key_count, total_click_count, total_move_pixels, active_minutes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      dateStr, windowCount, keyboardStats.cnt, mouseStats.cnt,
      keyboardStats.total_keys, mouseStats.total_clicks, mouseStats.total_pixels,
      activeMin, Date.now()
    );

    // 删除已归档的原始数据
    const r1 = db.prepare('DELETE FROM window_events WHERE timestamp >= ? AND timestamp < ?').run(dayStart, dayEnd);
    const r2 = db.prepare('DELETE FROM keyboard_events WHERE timestamp >= ? AND timestamp < ?').run(dayStart, dayEnd);
    const r3 = db.prepare('DELETE FROM mouse_events WHERE timestamp >= ? AND timestamp < ?').run(dayStart, dayEnd);

    deletedRows += r1.changes + r2.changes + r3.changes;
    archivedDays++;
  }

  if (archivedDays > 0) {
    console.log(`[Database] Data cleanup: archived ${archivedDays} days, deleted ${deletedRows} raw rows`);
  }

  return { archivedDays, deletedRows };
}
