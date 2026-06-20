import { AgentTaskAnalysis, DailyTaskAnalysis } from '../../shared/types';

// AgentTaskPage 即时可见 + 异步刷新的本地缓存层。
// 设计目标：进入页面时先用缓存同步渲染（瞬间有内容），后台再异步拉取最新数据。
// 缓存存活于 localStorage，跨 tab 切换（组件卸载/重挂）与 app 重启均不丢失。
// 缓存仅为"先看到东西"的优化，永远会在后台被刷新覆盖，因此不做强过期校验。

const STORAGE_KEY = 'fc-agent-task-cache-v1';
const SCHEMA_VERSION = 1;
// 7 天外的缓存视为可能过期（结构漂移风险），不再用作首屏渲染。
const MAX_AGE_MS = 1000 * 60 * 60 * 24 * 7;

export interface AgentTaskCache {
  analysis: AgentTaskAnalysis;
  dailyAnalysis: DailyTaskAnalysis;
  cachedAt: number; // epoch ms
  schemaVersion: number;
}

export function loadAgentTaskCache(): AgentTaskCache | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AgentTaskCache;
    if (!parsed || typeof parsed.cachedAt !== 'number') return null;
    if (parsed.schemaVersion !== SCHEMA_VERSION) return null;
    if (Date.now() - parsed.cachedAt > MAX_AGE_MS) return null;
    if (!parsed.analysis || !parsed.dailyAnalysis) return null;
    return parsed;
  } catch {
    // localStorage 不可用或数据损坏时静默降级为"无缓存"，由后台刷新兜底
    return null;
  }
}

export function saveAgentTaskCache(
  analysis: AgentTaskAnalysis,
  dailyAnalysis: DailyTaskAnalysis,
  cachedAt: number = Date.now(),
): void {
  try {
    const payload: AgentTaskCache = { analysis, dailyAnalysis, cachedAt, schemaVersion: SCHEMA_VERSION };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch (error) {
    // 配额超限或隐私模式下写失败不影响功能，仅告警
    console.warn('Failed to persist agent task cache:', error);
  }
}

// 友好展示"上次更新 xx 前"，用于异步刷新时让用户感知到数据新旧。
export function formatCacheAge(cachedAt: number | null): string {
  if (!cachedAt) return '';
  const diffMs = Date.now() - cachedAt;
  if (diffMs < 60_000) return '刚刚';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return `${days}天前`;
}
