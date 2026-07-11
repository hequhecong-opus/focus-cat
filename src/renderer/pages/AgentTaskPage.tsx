import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  AgentTaskAnalysis, AgentTaskEntry, AgentTaskDetail, ProjectTaskGroup,
  AgentTaskSummary,
  DailyTaskAnalysis, DailyTaskSummary, DailyTaskContribution,
  DAILY_SATURATION_MINUTES,
} from '../../shared/types';
import {
  loadAgentTaskCache, saveAgentTaskCache, formatCacheAge, AgentTaskCache,
} from '../utils/agent-task-cache';
import {
  GroupKind, StatusClass, classifyStatus, classifyPriority,
  bucketByGroupKind, sortedKeys, successRateOf,
} from '../utils/clustering';

const STATUS_CONFIG: Record<string, { emoji: string; label: string; className: string }> = {
  '运行成功': { emoji: '✅', label: '成功', className: 'at-status-success' },
  '部分成功': { emoji: '🟡', label: '部分成功', className: 'at-status-partial' },
  '运作中': { emoji: '🔄', label: '运行中', className: 'at-status-running' },
  '重试中': { emoji: '🔁', label: '重试中', className: 'at-status-running' },
  '多次重试失败': { emoji: '❌', label: '失败', className: 'at-status-failed' },
  '等待人工决策': { emoji: '⏳', label: '待决策', className: 'at-status-waiting' },
  '用户中止': { emoji: '⏹️', label: '已中止', className: 'at-status-cancelled' },
};

// 扁平化：删除原 inner tab(总览/每日产能)，把 daily 纳入 view 切换，
// 与 TimelinePage 的「分布/列表」单层 view 模式对齐——一页只有一个 view 切换条。
type ViewMode = 'board' | 'list' | 'daily';

export function AgentTaskPage() {
  // 进入页面时同步读取本地缓存：有缓存则瞬间渲染上次数据。
  // 缓存只决定"首屏看到什么"，最新数据始终由后台异步拉取后无缝替换。
  const [cache] = useState<AgentTaskCache | null>(() => loadAgentTaskCache());
  const [analysis, setAnalysis] = useState<AgentTaskAnalysis | null>(cache?.analysis ?? null);
  const [dailyAnalysis, setDailyAnalysis] = useState<DailyTaskAnalysis | null>(cache?.dailyAnalysis ?? null);
  // 无缓存首屏的"快速摘要"：getAgentTaskSummary() 不走 LLM，毫秒级返回任务数/状态/时长。
  // analysis（含 LLM 项目归类）到达前用它先撑起常规数据，analysis 到后无缝替换。
  const [fastSummary, setFastSummary] = useState<AgentTaskSummary | null>(null);
  // 后台刷新状态：mount 时始终先发起一次后台刷新（从缓存渲染的同时静默拉新）。
  const [refreshing, setRefreshing] = useState(true);
  const [cachedAt, setCachedAt] = useState<number | null>(cache?.cachedAt ?? null);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [filterProject, setFilterProject] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [view, setView] = useState<ViewMode>('list');
  // mounted 守卫：防止卸载后异步回调再 setState 触发 React 警告/内存泄漏。
  const mountedRef = useRef(true);

  // 快速加载：不走 LLM，先拿到常规数据（任务数/状态/时长）秒级渲染。
  const loadFastSummary = useCallback(async () => {
    try {
      const summary = await window.agentDispatcherApi.getAgentTaskSummary();
      if (mountedRef.current) setFastSummary(summary);
    } catch (error) {
      console.error('Failed to load agent task summary:', error);
    }
  }, []);

  // 完整加载：含 LLM 项目归类 + 每日产能。后台异步，不阻塞首屏。
  const loadData = useCallback(async () => {
    if (!mountedRef.current) return;
    setRefreshing(true);
    // 防御看门狗：主进程 LLM 已有 20s 超时，这里再兜底 60s 强制解除按钮禁用（须 > 30s 轮询间隔，
    // 否则会与下一次轮询重叠造成 refreshing 抖动），确保极端情况下"刷新"按钮不会永久卡住。
    const watchdog = setTimeout(() => { if (mountedRef.current) setRefreshing(false); }, 60000);
    try {
      // P1 修复：用 allSettled 独立处理每个结果，单点 reject 不再丢另一个的有效数据；
      // 结果为 null/undefined 时不覆盖已有缓存值。
      const [aRes, dRes] = await Promise.allSettled([
        window.agentDispatcherApi.getAgentTaskAnalysis(),
        window.agentDispatcherApi.getAgentTaskDailyAnalysis(14),
      ]);
      if (aRes.status === 'rejected') console.error('Failed to load agent task analysis:', aRes.reason);
      if (dRes.status === 'rejected') console.error('Failed to load agent task daily analysis:', dRes.reason);
      if (!mountedRef.current) return;
      const a = aRes.status === 'fulfilled' ? aRes.value : undefined;
      const d = dRes.status === 'fulfilled' ? dRes.value : undefined;
      if (a) setAnalysis(a);
      if (d) setDailyAnalysis(d);
      // 两份数据都有效时才刷新缓存时间 + 持久化；同时重拉一次 fastSummary
      // 以同步最新任务集（不能直接 setFastSummary(null)，否则新任务在 LLM 到货后
      // 会因 displayAnalysis 退回到纯 cached/analysis 而暂时"消失"直到下一轮轮询）。
      if (a && d) {
        const now = Date.now();
        setCachedAt(now);
        saveAgentTaskCache(a, d, now);
        // 异步重拉 fastSummary（不 await，避免阻塞 finally 中 refreshing 重置）；
        // 合并函数会把 fast 中已在 a 里出现的任务的 projectName 继承下来，无闪烁。
        void loadFastSummary();
      }
    } catch (error) {
      console.error('Failed to load agent task analysis:', error);
    } finally {
      clearTimeout(watchdog);
      if (mountedRef.current) setRefreshing(false);
    }
  }, [loadFastSummary]);

  useEffect(() => {
    // 即使有缓存也要拉一次快速摘要——本地 INDEX.md 扫描毫秒级返回，
    // 与缓存合并后能让"新建 agentTask 立即出现"，不必等 30s 轮询的 LLM 归类。
    loadFastSummary();
    // 后台异步拉完整分析（含 LLM），30s 轮询保持新鲜。
    loadData();
    // P1 修复：页面隐藏时跳过轮询，避免无谓 LLM 调用（getAgentTaskAnalysis 走 LLM，耗时不菲）；
    // 切回可见时立即拉一次以快速恢复新鲜度。
    const timer = setInterval(() => {
      if (document.hidden) return;
      loadData();
    }, 30000);
    const onVisible = () => { if (!document.hidden) loadData(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadData, loadFastSummary]);

  // 渲染优先级：fastSummary + cached/analysis 合并（即时显示新任务，旧任务继承 LLM 项目分类）
  // > 仅 analysis > 仅 fastSummary（首屏兜底）> 骨架屏
  // 关键：当 fastSummary 与 analysis 都在时调用 mergeFastIntoAnalysis，让新增 agentTask
  // 不必等下一轮 LLM 归类（30s）就立即出现在列表/看板中。
  const displayAnalysis = fastSummary
    ? (analysis ? mergeFastIntoAnalysis(fastSummary, analysis) : synthesizePartialAnalysis(fastSummary))
    : analysis;
  // "正在分类项目…"指示器：fastSummary 中有 taskId 不存在于 cached analysis 时为 true
  // （新任务还没被 LLM 归类的过渡态）。
  const classifying = !!fastSummary && hasUnclassifiedTasks(fastSummary, analysis);

  if (!displayAnalysis) {
    return <AgentTaskSkeleton />;
  }

  if (displayAnalysis.summary.totalTasks === 0 && !refreshing) {
    return (
      <div>
        <h1 className="page-title">Agent 任务</h1>
        <p className="page-subtitle">智能监控你的 Agent 伙伴们</p>
        <div className="empty-state">
          <div className="empty-emoji">🤖</div>
          <p>还没有 Agent 任务记录</p>
          <p className="empty-hint">在 ~/agentTask/ 目录下创建任务后，这里会自动展示</p>
        </div>
      </div>
    );
  }

  const { overallStats, projectGroups, taskDetails } = displayAnalysis;
  const tasks = displayAnalysis.summary.tasks;

  const projectFilteredTasks = filterProject
    ? tasks.filter(task => {
        const detail = taskDetails.find(d => d.taskId === task.taskId);
        return detail?.projectName === filterProject;
      })
    : tasks;

  const q = searchQuery.trim().toLowerCase();
  const filteredTasks = q
    ? projectFilteredTasks.filter(task =>
        task.summary.toLowerCase().includes(q) ||
        task.taskId.toLowerCase().includes(q) ||
        (task.agent || '').toLowerCase().includes(q),
      )
    : projectFilteredTasks;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h1 className="page-title">Agent 任务</h1>
          <p className="page-subtitle">智能监控你的 Agent 伙伴们</p>
        </div>
        <div className="at-refresh-area">
          {classifying ? (
            <span className="at-cache-age">正在分类项目…</span>
          ) : cachedAt && !refreshing ? (
            <span className="at-cache-age">上次更新 {formatCacheAge(cachedAt)}</span>
          ) : null}
          <button className="btn-small" onClick={() => loadData()} disabled={refreshing} style={{ marginTop: 4 }}>
            {refreshing ? '刷新中...' : '刷新'}
          </button>
        </div>
      </div>

      {/* 扁平化：原 L2 inner tab(总览/每日产能) + L3 view(看板/列表) 合并为单一 3-way view 切换。
          与 TimelinePage 的「分布/列表」单层 view 模式对齐，减一层认知负担。 */}
      <div className="review-tabs at-view-tabs">
        <button className={`review-tab ${view === 'board' ? 'review-tab-active' : ''}`} onClick={() => setView('board')}>
          📊 看板
        </button>
        <button className={`review-tab ${view === 'list' ? 'review-tab-active' : ''}`} onClick={() => setView('list')}>
          📋 列表
        </button>
        <button className={`review-tab ${view === 'daily' ? 'review-tab-active' : ''}`} onClick={() => setView('daily')}>
          📅 每日产能
        </button>
      </div>

      {view === 'board' && <AgentTaskBoard analysis={displayAnalysis} />}

      {view === 'list' && (
        <>
          <div className="at-search-bar">
            <input
              type="text"
              className="at-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索任务概要 / ID / agent"
            />
            {q && (
              <span className="at-search-count">{filteredTasks.length} 个匹配</span>
            )}
          </div>
          <OverviewStats stats={overallStats} />
          <ProjectDistribution
            groups={projectGroups}
            totalTasks={overallStats.totalTasks}
            activeFilter={filterProject}
            onFilter={setFilterProject}
          />
          <TaskList
            tasks={filteredTasks}
            taskDetails={taskDetails}
            expandedTaskId={expandedTaskId}
            onToggleExpand={(taskId) =>
              setExpandedTaskId(prev => (prev === taskId ? null : taskId))
            }
          />
        </>
      )}

      {view === 'daily' && (
        <DailyProductivityTab analysis={dailyAnalysis} loading={classifying || refreshing} />
      )}
    </div>
  );
}

// ===== 骨架屏（首次无缓存时展示，替代阻塞式"加载中"空白）=====

function AgentTaskSkeleton() {
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h1 className="page-title">Agent 任务</h1>
          <p className="page-subtitle">智能监控你的 Agent 伙伴们</p>
        </div>
        <span className="at-skeleton-hint">加载中…</span>
      </div>

      <div className="review-tabs at-view-tabs">
        <span className="at-skeleton-tab">📊 看板</span>
        <span className="at-skeleton-tab">📋 列表</span>
        <span className="at-skeleton-tab">📅 每日产能</span>
      </div>

      {/* 统计行占位 */}
      <div className="stats-row">
        {Array.from({ length: 4 }).map((_, i) => (
          <div className="stat-item" key={i}>
            <div className="at-skeleton at-skeleton-stat-val" />
            <div className="at-skeleton at-skeleton-stat-label" />
          </div>
        ))}
      </div>

      {/* 项目分布占位 */}
      <div className="at-section">
        <div className="at-skeleton at-skeleton-section-title" />
        <div className="at-project-list">
          {Array.from({ length: 3 }).map((_, i) => (
            <div className="at-project-row" key={i}>
              <div className="at-skeleton at-skeleton-project-label" />
              <div className="at-skeleton at-skeleton-project-bar" />
              <div className="at-skeleton at-skeleton-project-meta" />
            </div>
          ))}
        </div>
      </div>

      {/* 任务列表占位 */}
      <div className="at-section">
        <div className="at-skeleton at-skeleton-section-title" />
        <div className="at-task-list">
          {Array.from({ length: 4 }).map((_, i) => (
            <div className="at-task-card" key={i}>
              <div className="at-task-header">
                <div className="at-skeleton at-skeleton-task-title" />
                <div className="at-skeleton at-skeleton-task-meta" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ===== 看板视图 =====

const DIM_OPTIONS: Array<{ id: GroupKind; label: string }> = [
  { id: 'day', label: '按天' },
  { id: 'agent', label: '按类型' },
  { id: 'week', label: '按周' },
  { id: 'month', label: '按月' },
];

const STATUS_CLASSES: Array<{ id: StatusClass; label: string; color: string }> = [
  { id: 'success', label: '成功', color: '#4caf50' },
  { id: 'partial', label: '部分成功', color: '#ff9800' },
  { id: 'running', label: '运行中', color: '#1565c0' },
  { id: 'failed', label: '失败', color: '#f44336' },
  { id: 'waiting', label: '待决策', color: '#e65100' },
  { id: 'cancelled', label: '已中止', color: '#9e9e9e' },
  { id: 'other', label: '其他', color: '#bdbdbd' },
];

const PRIO_OPTIONS = ['P0', 'P1', 'P2', 'P3', '其他'] as const;

function AgentTaskBoard({ analysis }: { analysis: AgentTaskAnalysis }) {
  const [dim, setDim] = useState<GroupKind>('day');
  const [statusFilter, setStatusFilter] = useState<Set<StatusClass>>(new Set());
  const [agentFilter, setAgentFilter] = useState<Set<string>>(new Set());
  const [prioFilter, setPrioFilter] = useState<Set<string>>(new Set());

  const tasks = analysis.summary.tasks;
  const { taskDetails } = analysis;

  const distinctAgents = useMemo(
    () => Array.from(new Set(tasks.map(t => t.agent || '未知'))).sort(),
    [tasks],
  );

  const filteredTasks = useMemo(() => {
    return tasks.filter(t => {
      if (statusFilter.size > 0 && !statusFilter.has(classifyStatus(t.status))) return false;
      if (agentFilter.size > 0 && !agentFilter.has(t.agent || '未知')) return false;
      if (prioFilter.size > 0 && !prioFilter.has(classifyPriority(t.priority))) return false;
      return true;
    });
  }, [tasks, statusFilter, agentFilter, prioFilter]);

  const filteredStats = useMemo(() => {
    const completed = filteredTasks.filter(t => {
      const c = classifyStatus(t.status);
      return c === 'success' || c === 'partial';
    });
    const durations = filteredTasks
      .map(t => taskDetails.find(d => d.taskId === t.taskId)?.durationMinutes || 0)
      .filter(d => d > 0);
    return {
      totalTasks: filteredTasks.length,
      successRate: filteredTasks.length > 0
        ? Math.round((completed.length / filteredTasks.length) * 100)
        : 0,
      avgDurationMinutes: durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : 0,
      longestTaskMinutes: durations.length > 0 ? Math.max(...durations) : 0,
      totalWorkMinutes: durations.reduce((a, b) => a + b, 0),
    };
  }, [filteredTasks, taskDetails]);

  const statusBreakdown = useMemo(() => {
    const counts = new Map<StatusClass, number>();
    for (const t of filteredTasks) {
      const c = classifyStatus(t.status);
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    return STATUS_CLASSES.map(s => ({ ...s, count: counts.get(s.id) || 0 })).filter(s => s.count > 0);
  }, [filteredTasks]);

  const groups = useMemo(
    () => bucketByGroupKind(filteredTasks, dim),
    [filteredTasks, dim],
  );

  const toggle = <T,>(set: Set<T>, value: T, setter: (s: Set<T>) => void) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value); else next.add(value);
    setter(next);
  };

  const hasFilter = statusFilter.size > 0 || agentFilter.size > 0 || prioFilter.size > 0;
  const clearFilters = () => {
    setStatusFilter(new Set());
    setAgentFilter(new Set());
    setPrioFilter(new Set());
  };

  return (
    <div>
      {/* 维度切换 */}
      <div className="at-dim-row">
        {DIM_OPTIONS.map(o => (
          <button
            key={o.id}
            className={`filter-btn ${dim === o.id ? 'filter-btn-active' : ''}`}
            onClick={() => setDim(o.id)}
          >
            {o.label}
          </button>
        ))}
      </div>

      {/* 筛选条 */}
      <div className="at-filter-bar">
        <FilterDropdown label="状态">
          {STATUS_CLASSES.map(s => (
            <FilterCheck key={s.id} checked={statusFilter.has(s.id)} onChange={() => toggle(statusFilter, s.id, setStatusFilter)}>
              <span style={{ color: s.color }}>●</span> {s.label}
            </FilterCheck>
          ))}
        </FilterDropdown>
        <FilterDropdown label="Agent">
          {distinctAgents.map(a => (
            <FilterCheck key={a} checked={agentFilter.has(a)} onChange={() => toggle(agentFilter, a, setAgentFilter)}>
              {a}
            </FilterCheck>
          ))}
        </FilterDropdown>
        <FilterDropdown label="优先级">
          {PRIO_OPTIONS.map(p => (
            <FilterCheck key={p} checked={prioFilter.has(p)} onChange={() => toggle(prioFilter, p, setPrioFilter)}>
              {p}
            </FilterCheck>
          ))}
        </FilterDropdown>
        {hasFilter && <button className="btn-small" onClick={clearFilters}>清除筛选</button>}
      </div>

      <OverviewStats stats={filteredStats} />

      {/* 状态分布 */}
      {statusBreakdown.length > 0 && (
        <div className="at-section">
          <h3 className="section-title">状态分布</h3>
          <StatusBar items={statusBreakdown} total={filteredTasks.length} />
        </div>
      )}

      {/* 维度分组 */}
      <DimensionGroups dim={dim} groups={groups} taskDetails={taskDetails} />
    </div>
  );
}

function FilterDropdown({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="at-filter-dropdown" tabIndex={0} onBlur={() => setOpen(false)}>
      <button className="at-filter-trigger" onClick={() => setOpen(o => !o)}>
        {label} <span className="at-filter-caret">▾</span>
      </button>
      {open && <div className="at-filter-menu" onClick={e => e.stopPropagation()}>{children}</div>}
    </div>
  );
}

function FilterCheck({ checked, onChange, children }: { checked: boolean; onChange: () => void; children: React.ReactNode }) {
  return (
    <label className="at-filter-item" onClick={e => { e.stopPropagation(); onChange(); }}>
      <span className={`at-checkbox ${checked ? 'at-checkbox-checked' : ''}`}>{checked ? '✓' : ''}</span>
      {children}
    </label>
  );
}

function StatusBar({ items, total }: { items: Array<{ label: string; count: number; color: string }>; total: number }) {
  return (
    <div>
      <div className="at-statusbar">
        {items.map(it => (
          <div key={it.label} className="at-statusbar-seg" style={{ width: `${(it.count / total) * 100}%`, background: it.color }} />
        ))}
      </div>
      <div className="at-statusbar-legend">
        {items.map(it => (
          <span key={it.label} className="at-statusbar-legend-item">
            <span style={{ color: it.color }}>●</span> {it.label}
            <span className="at-statusbar-count">{it.count} · {total > 0 ? Math.round((it.count / total) * 100) : 0}%</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function DimensionGroups({
  dim, groups, taskDetails,
}: {
  dim: GroupKind;
  groups: Map<string, AgentTaskEntry[]>;
  taskDetails: AgentTaskDetail[];
}) {
  if (dim === 'agent') return <AgentDistribution groups={groups} taskDetails={taskDetails} />;
  return <TrendBars groups={groups} dim={dim} taskDetails={taskDetails} />;
}

/** 时间维度（天/周/月）趋势条形图 */
function TrendBars({
  groups, dim, taskDetails,
}: {
  groups: Map<string, AgentTaskEntry[]>;
  dim: GroupKind;
  taskDetails: AgentTaskDetail[];
}) {
  const keys = sortedKeys(groups);
  const maxCount = Math.max(1, ...Array.from(groups.values()).map(g => g.length));
  const dimLabel = dim === 'day' ? '日' : dim === 'week' ? '周' : '月';

  return (
    <div className="at-section">
      <h3 className="section-title">任务趋势（按{dimLabel}）</h3>
      <div className="at-trend-chart">
        {keys.map(k => {
          const list = groups.get(k) || [];
          const success = list.filter(t => {
            const c = classifyStatus(t.status);
            return c === 'success' || c === 'partial';
          }).length;
          const other = list.length - success;
          const heightPct = (list.length / maxCount) * 100;
          return (
            <div key={k} className="at-trend-col" title={`${k} · 共${list.length} · 成功${success}`}>
              <div className="at-trend-bar-wrap">
                <div className="at-trend-bar" style={{ height: `${heightPct}%` }}>
                  <div className="at-trend-bar-success" style={{ height: `${list.length > 0 ? (success / list.length) * 100 : 0}%` }} />
                  <div className="at-trend-bar-other" style={{ height: `${list.length > 0 ? (other / list.length) * 100 : 0}%` }} />
                </div>
              </div>
              <div className="at-trend-count">{list.length}</div>
              <div className="at-trend-label">{formatBucketLabel(k, dim)}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Agent 维度分布（水平条形） */
function AgentDistribution({
  groups, taskDetails,
}: {
  groups: Map<string, AgentTaskEntry[]>;
  taskDetails: AgentTaskDetail[];
}) {
  const entries = Array.from(groups.entries())
    .map(([key, list]) => ({ key, list, original: list[0]?.agent || key }))
    .sort((a, b) => b.list.length - a.list.length);
  const maxCount = Math.max(1, ...entries.map(e => e.list.length));

  return (
    <div className="at-section">
      <h3 className="section-title">Agent 分布</h3>
      <div className="at-project-list">
        {entries.map(({ key, list, original }) => {
          const barWidth = (list.length / maxCount) * 100;
          const durations = list
            .map(t => taskDetails.find(d => d.taskId === t.taskId)?.durationMinutes || 0)
            .filter(d => d > 0);
          const avg = durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0;
          const rate = successRateOf(list);
          return (
            <div key={key} className="at-project-row">
              <div className="at-project-label">
                <span className="at-project-emoji">🤖</span>
                <span className="at-project-name">{original}</span>
              </div>
              <div className="at-project-bar-container">
                <div className="at-project-bar" style={{ width: `${barWidth}%` }} />
              </div>
              <div className="at-project-meta">
                <span className="at-project-count">{list.length} 个</span>
                <span className="at-project-avg" style={{ color: rate >= 80 ? '#4caf50' : rate >= 50 ? '#ff9800' : '#f44336' }}>{rate}%</span>
                {avg > 0 && <span className="at-project-avg">~{formatDuration(avg)}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ===== 概览统计 =====

function OverviewStats({ stats }: { stats: AgentTaskAnalysis['overallStats'] }) {
  return (
    <div className="stats-row">
      <div className="stat-item">
        <div className="stat-value">{stats.totalTasks}</div>
        <div className="stat-label">总任务</div>
      </div>
      <div className="stat-item">
        <div className="stat-value" style={{ color: stats.successRate >= 80 ? '#4caf50' : stats.successRate >= 50 ? '#ff9800' : '#f44336' }}>
          {stats.successRate}%
        </div>
        <div className="stat-label">成功率</div>
      </div>
      <div className="stat-item">
        <div className="stat-value">{formatDuration(stats.avgDurationMinutes)}</div>
        <div className="stat-label">平均时长</div>
      </div>
      <div className="stat-item">
        <div className="stat-value">{formatDuration(stats.totalWorkMinutes)}</div>
        <div className="stat-label">总耗时</div>
      </div>
    </div>
  );
}

// ===== 项目分布 =====

function ProjectDistribution({
  groups, totalTasks, activeFilter, onFilter,
}: {
  groups: ProjectTaskGroup[];
  totalTasks: number;
  activeFilter: string | null;
  onFilter: (project: string | null) => void;
}) {
  if (groups.length === 0) return null;

  const maxCount = Math.max(...groups.map(g => g.taskCount));

  return (
    <div className="at-section">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 className="section-title">项目分布</h3>
        {activeFilter && (
          <button className="btn-small" onClick={() => onFilter(null)}>
            清除筛选
          </button>
        )}
      </div>
      <div className="at-project-list">
        {groups.map(group => {
          const barWidth = maxCount > 0 ? (group.taskCount / maxCount) * 100 : 0;
          const isActive = activeFilter === group.projectName;
          return (
            <div
              key={group.projectName}
              className={`at-project-row ${isActive ? 'at-project-row-active' : ''}`}
              onClick={() => onFilter(isActive ? null : group.projectName)}
            >
              <div className="at-project-label">
                <span className="at-project-emoji">{group.projectEmoji}</span>
                <span className="at-project-name">{group.projectName}</span>
              </div>
              <div
                className="at-project-bar-container"
                title={`${group.taskCount} 个任务（占 ${maxCount} 中的 ${Math.round(barWidth)}%）`}
              >
                <div
                  className="at-project-bar"
                  style={{ width: `${barWidth}%` }}
                />
              </div>
              <div className="at-project-meta">
                <span className="at-project-count">{group.taskCount} 个</span>
                {group.avgDurationMinutes > 0 && (
                  <span className="at-project-avg">~{formatDuration(group.avgDurationMinutes)}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ===== 任务列表 =====

function TaskList({
  tasks, taskDetails, expandedTaskId, onToggleExpand,
}: {
  tasks: AgentTaskEntry[];
  taskDetails: AgentTaskDetail[];
  expandedTaskId: string | null;
  onToggleExpand: (taskId: string) => void;
}) {
  // P1-AGENT-01: 按天分组（"今天 / 昨天 / MM-DD"），与时间线/热力图心智一致。
  // 默认全部展开；用户可点击 header 折叠。
  // P1 修复：把 sort 搬进 useMemo 内部并以 [tasks] 为依赖——
  // 之前 `sorted` 每次渲染都是新数组引用，导致 useMemo([sorted]) 每次都重算。
  const groups = React.useMemo(() => {
    const sorted = [...tasks].sort((a, b) => {
      const timeA = new Date(a.startTime.replace(' ', 'T')).getTime() || 0;
      const timeB = new Date(b.startTime.replace(' ', 'T')).getTime() || 0;
      return timeB - timeA;
    });
    const map = new Map<string, AgentTaskEntry[]>();
    for (const t of sorted) {
      const d = (t.startTime || '').slice(0, 10); // YYYY-MM-DD
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(t);
    }
    // Map insertion order = sorted order; date keys降序
    return Array.from(map.entries());
  }, [tasks]);

  const [collapsedDates, setCollapsedDates] = useState<Set<string>>(new Set());
  const toggleCollapse = (d: string) => {
    setCollapsedDates(prev => {
      const next = new Set(prev);
      if (next.has(d)) next.delete(d); else next.add(d);
      return next;
    });
  };

  const renderCard = (task: AgentTaskEntry) => {
    const detail = taskDetails.find(d => d.taskId === task.taskId);
    const config = STATUS_CONFIG[task.status] || { emoji: '❓', label: task.status, className: '' };
    const isExpanded = expandedTaskId === task.taskId;
    const isAnomaly = task.status === '多次重试失败' || task.status === '等待人工决策';
    const isStuck = task.status === '运作中' && (detail?.durationMinutes || 0) > 120;

    let cardClass = 'at-task-card';
    if (isStuck) cardClass += ' at-task-stuck';
    else if (isAnomaly) cardClass += ' at-task-anomaly';

    return (
      <div key={task.taskId} className={cardClass} onClick={() => onToggleExpand(task.taskId)}>
        <div className="at-task-header">
          <div className="at-task-title-row">
            <span className={`at-task-summary ${isExpanded ? 'at-task-summary-expanded' : ''}`}>{task.summary}</span>
            <span className={`at-status-badge ${config.className}`}>
              {config.emoji} {config.label}
            </span>
          </div>
          <div className="at-task-meta">
            {detail?.projectName && detail.projectName !== '未分类' && (
              <span className="at-task-project">{detail.projectName}</span>
            )}
            <span className="at-task-duration">
              {detail && detail.durationMinutes > 0
                ? formatDuration(detail.durationMinutes)
                : '进行中'}
            </span>
            <span className="at-task-time">{formatStartTime(task.startTime)}</span>
          </div>
        </div>

        {isExpanded && (
          <div className="at-task-detail">
            <div className="at-task-detail-meta">
              <span className="at-task-detail-item">Agent: {task.agent || '未知'}</span>
              <span className="at-task-detail-item">优先级: {task.priority || '—'}</span>
              {task.retryCount > 0 && (
                <span className="at-task-detail-item at-task-detail-retry">重试 {task.retryCount} 次</span>
              )}
              {detail && detail.durationMinutes > 0 && (
                <span className="at-task-detail-item">耗时 {formatDuration(detail.durationMinutes)}</span>
              )}
              {task.outputLink && task.outputLink.trim() && (
                <span className="at-task-detail-item at-task-detail-output">产出: {task.outputLink}</span>
              )}
            </div>
            {detail?.lastCheckpoint ? (
              <div className="at-checkpoint">
                <div className="at-checkpoint-label">最后 Checkpoint</div>
                <div className="at-checkpoint-time">{detail.lastCheckpoint.timestamp}</div>
                <div className="at-checkpoint-desc">{detail.lastCheckpoint.description}</div>
                {detail.lastCheckpoint.nextAction && (
                  <div className="at-checkpoint-next">
                    <strong>Next:</strong> {detail.lastCheckpoint.nextAction}
                  </div>
                )}
              </div>
            ) : (
              <div className="at-checkpoint">
                <div className="at-checkpoint-desc" style={{ color: '#aaa' }}>暂无 checkpoint 记录</div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="at-section">
      <h3 className="section-title">任务列表</h3>
      <div className="at-task-list">
        {groups.map(([date, group]) => {
          const isCollapsed = collapsedDates.has(date);
          return (
            <section key={date} className="at-task-day-group">
              <button
                type="button"
                className="at-task-day-header"
                onClick={() => toggleCollapse(date)}
              >
                <span className="at-task-day-toggle">{isCollapsed ? '▸' : '▾'}</span>
                <span className="at-task-day-label">{humanDayLabel(date)}</span>
                <span className="at-task-day-count">{group.length} 个任务</span>
              </button>
              {!isCollapsed && (
                <div className="at-task-day-body">
                  {group.map(renderCard)}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

// 「今天 / 昨天 / 前天 / MM-DD」标签
function humanDayLabel(date: string): string {
  if (!date) return '未知';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const t = new Date(date + 'T00:00:00');
  const diff = Math.round((today.getTime() - t.getTime()) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  return date.slice(5); // MM-DD
}

// ===== 工具函数 =====

function formatDuration(minutes: number): string {
  if (minutes < 1) return '< 1m';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

function formatStartTime(timeStr: string): string {
  if (!timeStr) return '';
  // "2026-06-10 13:01:30" → "06-10 13:01"
  const match = timeStr.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
  if (!match) return timeStr;
  return `${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
}

// "2026-06-10 13:01:30" → epoch ms（与主进程 parseTimeToMs 对齐）
function parseTimeToMs(timeStr: string): number {
  if (!timeStr) return 0;
  const ms = new Date(timeStr.replace(' ', 'T')).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * 无缓存首屏时，用快速摘要（不走 LLM）合成一份"部分分析"撑起常规数据展示：
 * - 任务数 / 状态 / 成功率 / 时长 / 开始时间 全部可用（从 INDEX.md 扫描即可得到）
 * - projectGroups 留空（项目分布需 LLM 归类，后台到货后无缝补上）
 * - taskDetails 的 projectName 置空（任务卡不显示项目标签）、lastCheckpoint 置空（展开显示"暂无"）
 * 完整 analysis 到达后由组件优先级替换，用户感知为"先有数据→项目分类随后补上"。
 */
function synthesizePartialAnalysis(summary: AgentTaskSummary): AgentTaskAnalysis {
  const { tasks } = summary;
  const now = Date.now();

  const taskDetails: AgentTaskDetail[] = tasks.map(task => {
    const startMs = parseTimeToMs(task.startTime);
    const endMs = task.endTime ? parseTimeToMs(task.endTime) : now;
    const durationMinutes = startMs > 0 ? Math.round((endMs - startMs) / 60000) : 0;
    return { taskId: task.taskId, projectName: '', durationMinutes, lastCheckpoint: null };
  });

  const completedTasks = tasks.filter(t => t.status === '运行成功' || t.status === '部分成功');
  const completedDurations = taskDetails
    .filter(d => completedTasks.some(t => t.taskId === d.taskId))
    .map(d => d.durationMinutes);
  const allDurations = taskDetails.map(d => d.durationMinutes).filter(d => d > 0);

  const overallStats = {
    totalTasks: tasks.length,
    successRate: tasks.length > 0 ? Math.round((completedTasks.length / tasks.length) * 100) : 0,
    avgDurationMinutes: completedDurations.length > 0
      ? Math.round(completedDurations.reduce((a, b) => a + b, 0) / completedDurations.length)
      : 0,
    longestTaskMinutes: allDurations.length > 0 ? Math.max(...allDurations) : 0,
    totalWorkMinutes: allDurations.reduce((a, b) => a + b, 0),
  };

  return { summary, projectGroups: [], overallStats, taskDetails };
}

/**
 * 差量合并 fastSummary 与 cached analysis（方案 B）：
 * - 任务集以 fast.tasks 为权威（INDEX.md 最新一手数据，新增 agentTask 立即生效）
 * - taskDetails：fast 中每个任务都生成一项；已在 cached 中出现的 taskId 继承 projectName/lastCheckpoint，
 *   新 taskId 的 projectName 置 ''、lastCheckpoint 置 null（待 LLM 归类后下一轮覆盖）
 * - projectGroups：继承 cached 的项目分类，过滤掉已不在 fast.tasks 中的 taskId，重算每组 taskCount
 *   （LLM 归类到货后由 analysis 整体替换；新 taskId 在这里暂不入组，等 LLM 给项目名后下一轮才出现）
 * - overallStats：用 fast.tasks 全量重算（公式与 synthesizePartialAnalysis 一致）
 * - summary：直接用 fast
 *
 * 关键效果：新增 agentTask 在下一次 30s 轮询前就出现在列表/看板中，旧任务的项目分类不闪烁。
 */
function mergeFastIntoAnalysis(fast: AgentTaskSummary, cached: AgentTaskAnalysis): AgentTaskAnalysis {
  const { tasks } = fast;
  const now = Date.now();

  // 索引 cached 的 taskDetails 以便 O(1) 查询继承字段
  const cachedDetailById = new Map<string, AgentTaskDetail>();
  for (const d of cached.taskDetails) cachedDetailById.set(d.taskId, d);

  const taskDetails: AgentTaskDetail[] = tasks.map(task => {
    const startMs = parseTimeToMs(task.startTime);
    const endMs = task.endTime ? parseTimeToMs(task.endTime) : now;
    const durationMinutes = startMs > 0 ? Math.round((endMs - startMs) / 60000) : 0;
    const prior = cachedDetailById.get(task.taskId);
    return {
      taskId: task.taskId,
      projectName: prior?.projectName ?? '',
      durationMinutes,
      lastCheckpoint: prior?.lastCheckpoint ?? null,
    };
  });

  // 过滤 cached.projectGroups：移除已不在 fast.tasks 中的 taskId；taskCount 同步重算
  const fastTaskIds = new Set(tasks.map(t => t.taskId));
  const projectGroups: ProjectTaskGroup[] = cached.projectGroups
    .map(group => {
      const filteredTaskIds = group.taskIds.filter(id => fastTaskIds.has(id));
      return {
        ...group,
        taskIds: filteredTaskIds,
        taskCount: filteredTaskIds.length,
      };
    })
    .filter(group => group.taskCount > 0);

  // overallStats 用 fast 全量重算（与 synthesizePartialAnalysis 公式一致）
  const completedTasks = tasks.filter(t => t.status === '运行成功' || t.status === '部分成功');
  const completedDurations = taskDetails
    .filter(d => completedTasks.some(t => t.taskId === d.taskId))
    .map(d => d.durationMinutes);
  const allDurations = taskDetails.map(d => d.durationMinutes).filter(d => d > 0);

  const overallStats = {
    totalTasks: tasks.length,
    successRate: tasks.length > 0 ? Math.round((completedTasks.length / tasks.length) * 100) : 0,
    avgDurationMinutes: completedDurations.length > 0
      ? Math.round(completedDurations.reduce((a, b) => a + b, 0) / completedDurations.length)
      : 0,
    longestTaskMinutes: allDurations.length > 0 ? Math.max(...allDurations) : 0,
    totalWorkMinutes: allDurations.reduce((a, b) => a + b, 0),
  };

  return { summary: fast, projectGroups, overallStats, taskDetails };
}

/**
 * fastSummary 中是否存在 cached analysis 还未归类的新任务。
 * 用于驱动"正在分类项目…"过渡指示器。
 */
function hasUnclassifiedTasks(fast: AgentTaskSummary, cached: AgentTaskAnalysis | null): boolean {
  if (!cached) return true; // 无 cached 时一切都未分类
  const classified = new Set(cached.taskDetails.map(d => d.taskId));
  return fast.tasks.some(t => !classified.has(t.taskId));
}

/** 维度桶键 → 展示标签 */
function formatBucketLabel(key: string, dim: GroupKind): string {
  if (dim === 'day') return key.slice(5);            // YYYY-MM-DD → MM-DD
  if (dim === 'month') return key.slice(5);          // YYYY-MM → MM
  if (dim === 'week') return key.slice(5);           // YYYY-Www → Wnn
  return key;
}
// ===== 每日产能 Tab =====

function DailyProductivityTab({ analysis, loading }: { analysis: DailyTaskAnalysis | null; loading?: boolean }) {
  const [expandedDate, setExpandedDate] = useState<string | null>(null);

  if (!analysis || analysis.dailySummaries.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">📅</div>
        <p>{loading ? '正在统计每日产能…' : '暂无每日数据'}</p>
      </div>
    );
  }

  const { dailySummaries, overallStats } = analysis;
  // 条形图横向比例：以「最长那天」与饱和线 480 中较大者为最大值，保证8h刻度始终可见
  const chartMaxMinutes = Math.max(overallStats.longestDayMinutes, DAILY_SATURATION_MINUTES);

  return (
    <>
      <div className="at-section">
        <h3 className="section-title">总览</h3>
        <div className="at-daily-overview">
          <DailyStatCard label="总天数" value={String(overallStats.totalDays)} />
          <DailyStatCard
            label="饱和天数"
            value={String(overallStats.saturatedDays)}
            highlight={overallStats.saturatedDays > 0}
          />
          <DailyStatCard label="平均每天" value={formatDuration(overallStats.avgDailyMinutes)} />
          <DailyStatCard label="最高单天" value={formatDuration(overallStats.longestDayMinutes)} />
          <DailyStatCard label="总时长" value={formatDuration(overallStats.totalWorkMinutes)} />
        </div>
      </div>

      <div className="at-section">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <h3 className="section-title" style={{ marginBottom: 0 }}>饱和度日历</h3>
          <span className="at-daily-legend">
            <span className="at-daily-legend-item"><span className="at-daily-legend-block at-bar-base" />已运行</span>
            <span className="at-daily-legend-item"><span className="at-daily-legend-block at-bar-overflow" />超出8h</span>
            <span className="at-daily-legend-item"><span className="at-daily-legend-block at-bar-empty" />未达8h</span>
          </span>
        </div>
        <div className="at-daily-list">
          {dailySummaries.map(day => (
            <DailyRow
              key={day.date}
              day={day}
              chartMaxMinutes={chartMaxMinutes}
              isExpanded={expandedDate === day.date}
              onToggle={() => setExpandedDate(expandedDate === day.date ? null : day.date)}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function DailyStatCard({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="at-daily-stat">
      <div className="at-daily-stat-value" style={{ color: highlight ? '#ff9800' : '#333' }}>{value}</div>
      <div className="at-daily-stat-label">{label}</div>
    </div>
  );
}

function DailyRow({
  day, chartMaxMinutes, isExpanded, onToggle,
}: {
  day: DailyTaskSummary;
  chartMaxMinutes: number;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const SAT = DAILY_SATURATION_MINUTES;
  const total = day.totalMinutes;
  const isSaturated = total >= SAT;

  // 三段宽度：基础段(min(total, SAT)) / 溢出段(max(0, total-SAT)) / 空段(SAT-total if total<SAT else 0)
  const baseW = Math.min(total, SAT) / chartMaxMinutes * 100;
  const overflowW = Math.max(0, total - SAT) / chartMaxMinutes * 100;
  const emptyW = (Math.max(0, SAT - total)) / chartMaxMinutes * 100;
  // 饱和线在 chartMax 中的相对位置（百分比）
  const satLinePos = SAT / chartMaxMinutes * 100;

  // 差值文案
  const diff = total - SAT;
  const diffLabel = diff >= 0
    ? `超出 ${formatDuration(diff)}`
    : `差 ${formatDuration(-diff)}`;

  return (
    <div className={`at-daily-row ${isExpanded ? 'at-daily-row-expanded' : ''}`}>
      <div className="at-daily-row-main" onClick={onToggle}>
        <div className="at-daily-date">
          <div className="at-daily-date-md">{day.date.slice(5)}</div>
          <div className="at-daily-date-yr">{day.date.slice(0, 4)}</div>
        </div>
        <div className="at-daily-bar-wrap">
          <div className="at-daily-bar">
            {baseW > 0 && <div className="at-bar-base" style={{ width: `${baseW}%` }} />}
            {overflowW > 0 && <div className="at-bar-overflow" style={{ width: `${overflowW}%` }} />}
            {emptyW > 0 && <div className="at-bar-empty" style={{ width: `${emptyW}%` }} />}
            <div className="at-bar-satline" style={{ left: `${satLinePos}%` }}>
              <span className="at-bar-satline-label">8h</span>
            </div>
          </div>
          <div className="at-daily-meta">
            <span className="at-daily-total">{formatDuration(total)}</span>
            <span className={`at-daily-diff ${isSaturated ? 'at-daily-diff-saturated' : 'at-daily-diff-short'}`}>
              {diffLabel}{isSaturated ? ' 🎯' : ''}
            </span>
            <span className="at-daily-tasks">{day.taskCount} 个任务</span>
          </div>
        </div>
        <div className="at-daily-toggle">{isExpanded ? '▾' : '▸'}</div>
      </div>

      {isExpanded && (
        <DailyDetail day={day} />
      )}
    </div>
  );
}

function DailyDetail({ day }: { day: DailyTaskSummary }) {
  // 按项目分组当天 contributions
  const grouped = new Map<string, { emoji: string; items: DailyTaskContribution[] }>();
  for (const c of day.taskContributions) {
    const key = c.projectName;
    if (!grouped.has(key)) grouped.set(key, { emoji: c.projectEmoji, items: [] });
    grouped.get(key)!.items.push(c);
  }
  const groups = Array.from(grouped.entries())
    .map(([projectName, data]) => ({
      projectName,
      emoji: data.emoji,
      // 同项目内任务按 startTime 倒序（最新的在最上面）
      items: [...data.items].sort((a, b) => (b.startTime || '').localeCompare(a.startTime || '')),
      totalMinutes: data.items.reduce((s, x) => s + x.minutesOnThisDay, 0),
    }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes);

  return (
    <div className="at-daily-detail">
      {groups.map(g => (
        <div key={g.projectName} className="at-daily-group">
          <div className="at-daily-group-title">
            <span className="at-daily-group-emoji">{g.emoji}</span>
            <span className="at-daily-group-name">{g.projectName}</span>
            <span className="at-daily-group-sum">{formatDuration(g.totalMinutes)}</span>
          </div>
          <div className="at-daily-task-list">
            {g.items.map((c, idx) => {
              const config = STATUS_CONFIG[c.status] || { emoji: '❓', label: c.status, className: '' };
              const isCrossDay = c.minutesOnThisDay !== c.totalDurationMinutes;
              return (
                <div key={`${c.taskId}-${idx}`} className="at-daily-task-row">
                  <span className="at-daily-task-summary">{c.summary}</span>
                  <span className="at-daily-task-minutes">{formatDuration(c.minutesOnThisDay)}</span>
                  {isCrossDay && (
                    <span className="at-daily-task-cross" title={`整体时长 ${formatDuration(c.totalDurationMinutes)}`}>跨日</span>
                  )}
                  <span className={`at-status-badge ${config.className}`}>
                    {config.emoji} {config.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
      <div className="at-daily-detail-footer">
        <span>当天合计 <strong>{formatDuration(day.totalMinutes)}</strong></span>
        {/* REV-AT-05 fix: 完成/失败/进行中 用三色 chip，比纯文字+居左更好对比。 */}
        <span style={{ marginLeft: 16, display: 'inline-flex', gap: 8 }}>
          <span className="tag tag-success">完成 {day.completedCount}</span>
          <span className="tag tag-danger">失败 {day.failedCount}</span>
          <span className="tag tag-warning">进行中 {day.inProgressCount}</span>
        </span>
      </div>
    </div>
  );
}
