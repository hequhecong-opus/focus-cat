import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  AgentTaskAnalysis, AgentTaskEntry, AgentTaskDetail, ProjectTaskGroup,
} from '../../shared/types';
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

type ViewMode = 'board' | 'list';

export function AgentTaskPage() {
  const [analysis, setAnalysis] = useState<AgentTaskAnalysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<ViewMode>('board');

  const loadData = useCallback(async () => {
    try {
      const result = await window.focusCatApi.getAgentTaskAnalysis();
      setAnalysis(result);
    } catch (error) {
      console.error('Failed to load agent task analysis:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    const timer = setInterval(loadData, 30000);
    return () => clearInterval(timer);
  }, [loadData]);

  if (loading) return <div className="loading-state">加载中...</div>;

  if (!analysis || analysis.summary.totalTasks === 0) {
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

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h1 className="page-title">Agent 任务</h1>
          <p className="page-subtitle">智能监控你的 Agent 伙伴们</p>
        </div>
        <button className="btn-small" onClick={loadData} style={{ marginTop: 4 }}>刷新</button>
      </div>

      <div className="review-tabs at-view-tabs">
        <button className={`review-tab ${view === 'board' ? 'review-tab-active' : ''}`} onClick={() => setView('board')}>
          📊 看板
        </button>
        <button className={`review-tab ${view === 'list' ? 'review-tab-active' : ''}`} onClick={() => setView('list')}>
          📋 列表
        </button>
      </div>

      {view === 'board'
        ? <AgentTaskBoard analysis={analysis} />
        : <AgentTaskListView analysis={analysis} />}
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

// ===== 列表视图（原页面逻辑，100% 保留） =====

function AgentTaskListView({ analysis }: { analysis: AgentTaskAnalysis }) {
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [filterProject, setFilterProject] = useState<string | null>(null);

  const { overallStats, projectGroups, taskDetails } = analysis;
  const tasks = analysis.summary.tasks;

  const filteredTasks = filterProject
    ? tasks.filter(task => {
        const detail = taskDetails.find(d => d.taskId === task.taskId);
        return detail?.projectName === filterProject;
      })
    : tasks;

  return (
    <>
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

// ===== 项目分布（列表视图用） =====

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
              <div className="at-project-bar-container">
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
  // 按开始时间倒序
  const sorted = [...tasks].sort((a, b) => {
    const timeA = new Date(a.startTime.replace(' ', 'T')).getTime() || 0;
    const timeB = new Date(b.startTime.replace(' ', 'T')).getTime() || 0;
    return timeB - timeA;
  });

  return (
    <div className="at-section">
      <h3 className="section-title">任务列表</h3>
      <div className="at-task-list">
        {sorted.map(task => {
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
                  <span className="at-task-summary">{task.summary}</span>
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

              {isExpanded && detail?.lastCheckpoint && (
                <div className="at-task-detail">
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
                </div>
              )}

              {isExpanded && (!detail?.lastCheckpoint) && (
                <div className="at-task-detail">
                  <div className="at-checkpoint">
                    <div className="at-checkpoint-desc" style={{ color: '#aaa' }}>暂无 checkpoint 记录</div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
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

/** 维度桶键 → 展示标签 */
function formatBucketLabel(key: string, dim: GroupKind): string {
  if (dim === 'day') return key.slice(5);            // YYYY-MM-DD → MM-DD
  if (dim === 'month') return key.slice(5);          // YYYY-MM → MM
  if (dim === 'week') return key.slice(5);           // YYYY-Www → Wnn
  return key;
}
