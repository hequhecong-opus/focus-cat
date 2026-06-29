import fs from 'fs';
import path from 'path';
import os from 'os';

/**
 * 单条 agent 任务（INDEX.md 行解析结果）— 只暴露 notch 抽屉需要的 4 个核心字段
 * 完整 10 列在 agent-task-monitor.ts 的 AgentTaskEntry 中。
 */
export interface AgentTaskTodayRow {
  taskId: string;
  summary: string;
  status: string;
  priority: string;
  /** 形如 `./20260629_204806_xxx.md`，方便 UI 拼接展示或外链 */
  taskFileLink: string;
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
 * 解析 INDEX.md 内容（纯函数，便于单测/脚本验证）。
 * 跳过：空行、`#` 开头注释/标题、`|---` 分隔行、`Task ID` 表头行、非 `|` 起始行、列数 < 10 的破损行。
 * 取第 3 列（"开始时间"）的 `YYYY-MM-DD` 前缀与 today 比对。
 *
 * 任何解析异常（行列对不齐）单行跳过，不影响其余行。
 */
export function parseTodayFromContent(
  content: string,
  today: string = getTodayLocal(),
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

    rows.push({
      taskId: cells[0],
      summary: cells[1],
      status: cells[4],
      priority: cells[6] || '',
      taskFileLink: cells[9],
    });
  }

  return rows;
}

/**
 * 读取 ~/agentTask/INDEX.md 并返回今日所有任务行。
 * - 文件缺失 / 解析异常：console.warn，返回空数组（UI 走"今日暂无 agent 任务"空态，不崩溃）
 */
export function listTodayAgentTasks(
  indexPath: string = getDefaultIndexPath(),
  today: string = getTodayLocal(),
): AgentTaskTodayRow[] {
  try {
    const content = fs.readFileSync(indexPath, 'utf-8');
    const rows = parseTodayFromContent(content, today);
    // 按 taskId 字符串字典序 desc 排序：taskId 前缀 `YYYYMMDD_HHMMSS` 为 0 padding 定长字段，
    // 字符串 desc 等价于时间 desc，最新任务排在最前面。空数组/单元素天然 no-op。
    rows.sort((a, b) => b.taskId.localeCompare(a.taskId));
    return rows;
  } catch (err) {
    console.warn('[AgentTaskIndex] read/parse failed:', err);
    return [];
  }
}
