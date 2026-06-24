/**
 * 任务聚类工具函数（pure，无副作用）
 * 供 AgentTaskPage 看板的「按天/按类型/按周/按月」维度切换使用。
 * 所有函数输入 AgentTaskEntry[]，输出按桶键分组的 Map。
 */
import { AgentTaskEntry } from '../../shared/types';

export type GroupKind = 'day' | 'agent' | 'week' | 'month';

/** 日期字符串 → YYYY-MM-DD（容错：无秒/无日期均安全） */
export function dayKey(timeStr: string): string {
  return (timeStr || '').slice(0, 10);
}

/** 日期字符串 → YYYY-MM */
export function monthKey(timeStr: string): string {
  return (timeStr || '').slice(0, 7);
}

/** 日期字符串 → ISO 8601 周号 "YYYY-Www" */
export function isoWeek(timeStr: string): string {
  if (!timeStr) return '';
  const date = new Date(timeStr.replace(' ', 'T'));
  if (isNaN(date.getTime())) return '';
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNum = 1 + Math.round(((d.getTime() - yearStart.getTime()) / 86400000 - 3 + ((yearStart.getUTCDay() || 7) - 1) + 7) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;
}

/** Agent 归并键：大小写归一，保留首次出现的原始拼写用于展示 */
export function agentKey(agent: string): string {
  return (agent || '未知').toLowerCase();
}

function bucketize(
  tasks: AgentTaskEntry[],
  keyFn: (t: AgentTaskEntry) => string,
): Map<string, AgentTaskEntry[]> {
  const map = new Map<string, AgentTaskEntry[]>();
  for (const t of tasks) {
    const k = keyFn(t);
    if (!k) continue;
    const arr = map.get(k);
    if (arr) arr.push(t);
    else map.set(k, [t]);
  }
  return map;
}

export function bucketByDay(tasks: AgentTaskEntry[]): Map<string, AgentTaskEntry[]> {
  return bucketize(tasks, t => dayKey(t.startTime));
}

export function bucketByMonth(tasks: AgentTaskEntry[]): Map<string, AgentTaskEntry[]> {
  return bucketize(tasks, t => monthKey(t.startTime));
}

export function bucketByWeek(tasks: AgentTaskEntry[]): Map<string, AgentTaskEntry[]> {
  return bucketize(tasks, t => isoWeek(t.startTime));
}

export function bucketByAgent(tasks: AgentTaskEntry[]): Map<string, AgentTaskEntry[]> {
  return bucketize(tasks, t => agentKey(t.agent));
}

/** 通用桶分组入口 */
export function bucketByGroupKind(tasks: AgentTaskEntry[], kind: GroupKind): Map<string, AgentTaskEntry[]> {
  switch (kind) {
    case 'day': return bucketByDay(tasks);
    case 'week': return bucketByWeek(tasks);
    case 'month': return bucketByMonth(tasks);
    case 'agent': return bucketByAgent(tasks);
  }
}

/** 按桶键升序排序的数组（用于时间序列趋势图） */
export function sortedKeys(map: Map<string, AgentTaskEntry[]>): string[] {
  return Array.from(map.keys()).sort();
}

/** 状态归并：把历史变体归到标准类 */
export type StatusClass = 'success' | 'partial' | 'running' | 'failed' | 'waiting' | 'cancelled' | 'other';

export function classifyStatus(status: string): StatusClass {
  const s = status || '';
  if (s.includes('多次重试失败')) return 'failed';
  if (s.includes('等待人工决策')) return 'waiting';
  if (s.includes('中止') || s.includes('已关闭')) return 'cancelled';
  if (s.includes('部分成功')) return 'partial';
  if (s.includes('运作中') || s.includes('重试中')) return 'running';
  if (s.includes('成功')) return 'success';
  return 'other';
}

/** 优先级归并：P0/P1/P2/P3/其他（容错 "P1 当天" "P0 阻塞" "P2本周" 无空格变体） */
export function classifyPriority(priority: string): 'P0' | 'P1' | 'P2' | 'P3' | '其他' {
  const p = (priority || '').trim();
  if (p.startsWith('P0')) return 'P0';
  if (p.startsWith('P1')) return 'P1';
  if (p.startsWith('P2')) return 'P2';
  if (p.startsWith('P3')) return 'P3';
  return '其他';
}

/** 计算一组任务的成功率（百分比，整数） */
export function successRateOf(tasks: AgentTaskEntry[]): number {
  if (tasks.length === 0) return 0;
  const done = tasks.filter(t => {
    const c = classifyStatus(t.status);
    return c === 'success' || c === 'partial';
  }).length;
  return Math.round((done / tasks.length) * 100);
}
