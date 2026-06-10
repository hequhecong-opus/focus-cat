import React, { useState, useEffect, useCallback } from 'react';
import {
  AgentTaskAnalysis, AgentTaskEntry, AgentTaskDetail, ProjectTaskGroup,
} from '../../shared/types';

const STATUS_CONFIG: Record<string, { emoji: string; label: string; className: string }> = {
  '运行成功': { emoji: '✅', label: '成功', className: 'at-status-success' },
  '部分成功': { emoji: '🟡', label: '部分成功', className: 'at-status-partial' },
  '运作中': { emoji: '🔄', label: '运行中', className: 'at-status-running' },
  '重试中': { emoji: '🔁', label: '重试中', className: 'at-status-running' },
  '多次重试失败': { emoji: '❌', label: '失败', className: 'at-status-failed' },
  '等待人工决策': { emoji: '⏳', label: '待决策', className: 'at-status-waiting' },
  '用户中止': { emoji: '⏹️', label: '已中止', className: 'at-status-cancelled' },
};

export function AgentTaskPage() {
  const [analysis, setAnalysis] = useState<AgentTaskAnalysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [filterProject, setFilterProject] = useState<string | null>(null);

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
        <button className="btn-small" onClick={loadData} style={{ marginTop: 4 }}>
          刷新
        </button>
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
