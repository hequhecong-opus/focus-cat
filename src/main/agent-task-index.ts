import fs from 'fs';
import path from 'path';
import os from 'os';

/**
 * 单条 agent 任务（INDEX.md 行解析结果）— notch 抽屉所需字段。
 * 完整 10 列在 agent-task-monitor.ts 的 AgentTaskEntry 中。
 *
 * 新增字段（用于灵动岛运行中高亮 / 完成态时长展示 / header 汇总）：
 *  - startTime / endTime：保留原始字符串（endTime 运行中行为空）
 *  - durationMinutes：分钟时长，向下取整。运行中 = now - start；
 *    已完成 = end - start，end 空时兜底 endMs = startMs（=0min，防 NaN）
 *  - isRunning：状态 ∈ {"运作中","重试中"} 时为 true，控制排序与渲染分支
 */
export interface AgentTaskTodayRow {
  taskId: string;
  summary: string;
  status: string;
  priority: string;
  /** 形如 `./20260629_204806_xxx.md`，方便 UI 拼接展示或外链 */
  taskFileLink: string;
  /** 开始时间字符串（如 `2026-06-30 17:29:31`），来自 INDEX.md cells[2] */
  startTime: string;
  /** 结束时间字符串，已完成任务有值，运行中为空字符串 */
  endTime: string;
  /** 任务时长（分钟，向下取整）— 运行中 = now-start；已完成 = end-start */
  durationMinutes: number;
  /** 是否运行中：状态 ∈ {"运作中","重试中"} */
  isRunning: boolean;
}

/** 取本机本地日期 YYYY-MM-DD（INDEX.md 的"开始时间"列写的是本地时间 +08:00，不能用 UTC）。 */
export function getTodayLocal(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 默认 INDEX.md 路径：~/agentTask/INDEX.md */
export function getDefaultIndexPath(): string {
  return path.join(os.homedir(), 'agentTask', 'INDEX.md');
}

/**
 * 解析时间字符串为毫秒时间戳。与 agent-task-monitor.parseTimeToMs 行为对齐：
 * `"2026-06-30 17:29:31"` → `Date("2026-06-30T17:29:31").getTime()`（按本地时区）。
 * 空串 / 非法格式返回 0（调用方需识别 0 并兜底，不让 UI 计算出 NaN）。
 */
export function parseTimeToMs(timeStr: string): number {
  if (!timeStr || !timeStr.trim()) return 0;
  const date = new Date(timeStr.replace(' ', 'T'));
  return isNaN(date.getTime()) ? 0 : date.getTime();
}

/** 状态 → 是否运行中。单一来源，渲染层 / 排序层共用避免漂移。 */
export function isRunningStatus(status: string): boolean {
  return status === '运作中' || status === '重试中';
}

/**
 * 解析 INDEX.md 内容（纯函数，便于单测/脚本验证）。
 * 跳过：空行、`#` 开头注释/标题、`|---` 分隔行、`Task ID` 表头行、非 `|` 起始行、列数 < 10 的破损行。
 * 取第 3 列（"开始时间"）的 `YYYY-MM-DD` 前缀与 today 比对。
 *
 * 任何解析异常（行列对不齐）单行跳过，不影响其余行。
 *
 * @param now 用于运行中行计算 durationMinutes 的"当前时刻"。便于单测注入固定时间；
 *   生产路径 listTodayAgentTasks 默认传 Date.now()。
 */
export function parseTodayFromContent(
  content: string,
  today: string = getTodayLocal(),
  now: number = Date.now(),
): AgentTaskTodayRow[] {
  const lines = content.split('\n');
  const rows: AgentTaskTodayRow[] = [];

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('|---')) continue;
    if (!trimmed.startsWith('|')) continue;
    if (trimmed.includes('Task ID')) continue;

    // split('|') 会在首尾产生空元素，去掉
    const rawCells = trimmed.split('|');
    const cells = rawCells.slice(1, rawCells.length - 1).map((c) => c.trim());
    if (cells.length < 10) continue;

    const startTime = cells[2];
    if (!startTime) continue;
    const datePrefix = startTime.slice(0, 10);
    if (datePrefix !== today) continue;

    const endTime = cells[3] || '';
    const status = cells[4];
    const running = isRunningStatus(status);

    // 时长计算：运行中 → now-start；已完成 → end-start（end 空兜底 endMs=startMs → 0min，防 NaN）
    const startMs = parseTimeToMs(startTime);
    let durationMinutes = 0;
    if (startMs > 0) {
      const endMs = running ? now : (parseTimeToMs(endTime) || startMs);
      const diff = endMs - startMs;
      durationMinutes = diff > 0 ? Math.max(1, Math.ceil(diff / 60000)) : 0;
    }

    rows.push({
      taskId: cells[0],
      summary: cells[1],
      status,
      priority: cells[6] || '',
      taskFileLink: cells[9],
      startTime,
      endTime,
      durationMinutes,
      isRunning: running,
    });
  }

  return rows;
}

/**
 * 累计所有行 durationMinutes 总和（运行中 + 已完成都计入）。
 * 用于灵动岛 header 的「N 项 · 8h32m」累计展示。
 */
export function getTotalDurationMinutes(rows: AgentTaskTodayRow[]): number {
  let total = 0;
  for (const r of rows) {
    if (typeof r.durationMinutes === 'number' && r.durationMinutes > 0) {
      total += r.durationMinutes;
    }
  }
  return total;
}

/**
 * 读取 ~/agentTask/INDEX.md 并返回今日所有任务行。
 * - 文件缺失 / 解析异常：console.warn，返回空数组（UI 走"今日暂无 agent 任务"空态，不崩溃）
 *
 * 排序规则：
 *  1. 运行中（isRunning=true）置顶
 *  2. 同组内按 taskId 字符串字典序 desc（taskId 前缀 `YYYYMMDD_HHMMSS` 0 padding 定长，
 *     字符串 desc 等价时间 desc，最新最前）
 */
export function listTodayAgentTasks(
  indexPath: string = getDefaultIndexPath(),
  today: string = getTodayLocal(),
): AgentTaskTodayRow[] {
  try {
    const content = fs.readFileSync(indexPath, 'utf-8');
    const rows = parseTodayFromContent(content, today);
    rows.sort((a, b) => {
      // 运行中置顶：true 排在 false 前面
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      return b.taskId.localeCompare(a.taskId);
    });
    return rows;
  } catch (err) {
    console.warn('[AgentTaskIndex] read/parse failed:', err);
    return [];
  }
}
