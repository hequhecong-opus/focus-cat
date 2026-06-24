import React, { useState, useEffect, useCallback } from 'react';
import {
  AgentTaskAnalysis, AgentTaskEntry, AgentTaskDetail, ProjectTaskGroup,
  DailyTaskAnalysis, DailyTaskSummary, DailyTaskContribution,
  DAILY_SATURATION_MINUTES,
} from '../../shared/types';
import {
  loadAgentTaskCache, saveAgentTaskCache, formatCacheAge, AgentTaskCache,
} from '../utils/agent-task-cache';

const STATUS_CONFIG: Record<string, { emoji: string; label: string; className: string }> = {
  '运行成功': { emoji: '✅', label: '成功', className: 'at-status-success' },
  '部分成功': { emoji: '🟡', label: '部分成功', className: 'at-status-partial' },
  '运作中': { emoji: '🔄', label: '运行中', className: 'at-status-running' },
  '重试中': { emoji: '🔁', label: '重试中', className: 'at-status-running' },
  '多次重试失败': { emoji: '❌', label: '失败', className: 'at-status-failed' },
  '等待人工决策': { emoji: '⏳', label: '待决策', className: 'at-status-waiting' },
  '用户中止': { emoji: '⏹️', label: '已中止', className: 'at-status-cancelled' },
};

type TabKey = 'overview' | 'daily';

export function AgentTaskPage() {
  // 进入页面时同步读取本地缓存：有缓存则瞬间渲染上次数据，无缓存则渲染骨架屏。
  // 缓存只决定"首屏看到什么"，最新数据始终由后台 loadData 异步拉取后无缝替换。
  const [cache] = useState<AgentTaskCache | null>(() => loadAgentTaskCache());
  const [analysis, setAnalysis] = useState<AgentTaskAnalysis | null>(cache?.analysis ?? null);
  const [dailyAnalysis, setDailyAnalysis] = useState<DailyTaskAnalysis | null>(cache?.dailyAnalysis ?? null);
  // 后台刷新状态：mount 时始终先发起一次后台刷新（从缓存渲染的同时静默拉新）。
  const [refreshing, setRefreshing] = useState(true);
  const [cachedAt, setCachedAt] = useState<number | null>(cache?.cachedAt ?? null);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [filterProject, setFilterProject] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('overview');

  const loadData = useCallback(async () => {
    setRefreshing(true);
    try {
      const [a, d] = await Promise.all([
        window.focusCatApi.getAgentTaskAnalysis(),
        window.focusCatApi.getAgentTaskDailyAnalysis(14),
      ]);
      setAnalysis(a);
      setDailyAnalysis(d);
      const now = Date.now();
      setCachedAt(now);
      // 持久化缓存，供下次进入时即时渲染
      saveAgentTaskCache(a, d, now);
    } catch (error) {
      console.error('Failed to load agent task analysis:', error);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // 后台异步刷新：不阻塞首屏。30s 轮询保持数据新鲜。
    loadData();
    const timer = setInterval(() => loadData(), 30000);
    return () => clearInterval(timer);
  }, [loadData]);

  // 首次且无缓存：渲染骨架屏，而非硬邦邦的"加载中"空白页。
  // 有缓存时 analysis 非 null，直接进入正常渲染分支。
  if (!analysis) {
    return <AgentTaskSkeleton />;
  }

  if (analysis.summary.totalTasks === 0 && !refreshing) {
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

  const { overallStats, projectGroups, taskDetails } = analysis;
  const tasks = analysis.summary.tasks;

  const filteredTasks = filterProject
    ? tasks.filter(task => {
        const detail = taskDetails.find(d => d.taskId === task.taskId);
        return detail?.projectName === filterProject;
      })
    : tasks;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <h1 className="page-title">Agent 任务</h1>
          <p className="page-subtitle">智能监控你的 Agent 伙伴们</p>
        </div>
        <div className="at-refresh-area">
          {cachedAt && !refreshing && (
            <span className="at-cache-age">上次更新 {formatCacheAge(cachedAt)}</span>
          )}
          <button className="btn-small" onClick={() => loadData()} disabled={refreshing} style={{ marginTop: 4 }}>
            {refreshing ? '刷新中...' : '刷新'}
          </button>
        </div>
      </div>

      <div className="at-tabs">
        <button
          className={`at-tab ${activeTab === 'overview' ? 'at-tab-active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          总览
        </button>
        <button
          className={`at-tab ${activeTab === 'daily' ? 'at-tab-active' : ''}`}
          onClick={() => setActiveTab('daily')}
        >
          每日产能
        </button>
      </div>

      {activeTab === 'overview' && (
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
      )}

      {activeTab === 'daily' && (
        <DailyProductivityTab analysis={dailyAnalysis} />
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

      <div className="at-tabs">
        <span className="at-skeleton-tab">总览</span>
        <span className="at-skeleton-tab">每日产能</span>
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
  // 按开始时间倒序
  const sorted = [...tasks].sort((a, b) => {
    const timeA = new Date(a.startTime.replace(' ', 'T')).getTime() || 0;
    const timeB = new Date(b.startTime.replace(' ', 'T')).getTime() || 0;
    return timeB - timeA;
  });

  // P1-AGENT-01: 按天分组（"今天 / 昨天 / MM-DD"），与时间线/热力图心智一致。
  // 默认全部展开；用户可点击 header 折叠。
  const groups = React.useMemo(() => {
    const map = new Map<string, AgentTaskEntry[]>();
    for (const t of sorted) {
      const d = (t.startTime || '').slice(0, 10); // YYYY-MM-DD
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(t);
    }
    // Map insertion order = sorted order; date keys降序
    return Array.from(map.entries());
  }, [sorted]);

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

// ===== 每日产能 Tab =====

function DailyProductivityTab({ analysis }: { analysis: DailyTaskAnalysis | null }) {
  const [expandedDate, setExpandedDate] = useState<string | null>(null);

  if (!analysis || analysis.dailySummaries.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">📅</div>
        <p>暂无每日数据</p>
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
