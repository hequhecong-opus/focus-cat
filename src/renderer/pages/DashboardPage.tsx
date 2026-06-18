/**
 * @deprecated since V2 (commit e38339a)
 *
 * V2 重设计后此页面已从主导航中移除。仍保留文件以便 git 历史追溯与潜在回退。
 * 新版主页参见 `FocusPanelPage.tsx`（当下） + `ReviewPage.tsx`（回顾）。
 * 不要在新代码中引用此组件。
 */
import React, { useState, useEffect, useCallback } from 'react';
import { DailyReport, FlowState, WorkModeStats } from '../../shared/types';

function todayDateStr(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = (now.getMonth() + 1).toString().padStart(2, '0');
  const day = now.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

interface DashboardPageProps {
  onSettings: () => void;
}

const FLOW_STATE_DISPLAY: Record<FlowState, { emoji: string; label: string; color: string }> = {
  idle: { emoji: '😺', label: '空闲中', color: '#888' },
  warming_up: { emoji: '😼', label: '正在热身', color: '#f0ad4e' },
  in_flow: { emoji: '😸', label: '心流中', color: '#5cb85c' },
  distracted: { emoji: '🙀', label: '被打断了', color: '#d9534f' },
  recovering: { emoji: '😿', label: '恢复中', color: '#5bc0de' },
};

const MODE_COLORS: Record<string, string> = {
  deep_work: '#5cb85c',
  shallow_work: '#5bc0de',
  communication: '#f0ad4e',
  context_switch_tax: '#d9534f',
  low_efficiency: '#999',
};

export function DashboardPage({ onSettings }: DashboardPageProps) {
  const [flowState, setFlowState] = useState<{ state: FlowState; durationMinutes: number; flowDurationMinutes: number } | null>(null);
  const [report, setReport] = useState<DailyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string>(todayDateStr());

  const loadData = useCallback(async () => {
    try {
      const [stateResult, reportsResult] = await Promise.all([
        window.focusCatApi.getFlowState(),
        window.focusCatApi.getRecentReports(1),
      ]);
      setFlowState(stateResult);
      if (reportsResult.length > 0) {
        setReport(reportsResult[0]);
      }
    } catch (error) {
      console.error('Failed to load dashboard data:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    const interval = setInterval(loadData, 30000);
    return () => clearInterval(interval);
  }, [loadData]);

  const handleGenerateReport = async () => {
    setGenerating(true);
    try {
      const dateParam = selectedDate !== todayDateStr() ? selectedDate : undefined;
      await window.focusCatApi.generateReportNow(dateParam);
      const reports = await window.focusCatApi.getRecentReports(1);
      if (reports.length > 0) {
        setReport(reports[0]);
      }
    } catch (error) {
      console.error('Failed to generate report:', error);
    } finally {
      setGenerating(false);
    }
  };

  if (loading) {
    return (
      <div className="dashboard-page">
        <div className="loading-state">😺 加载中...</div>
      </div>
    );
  }

  const stateInfo = flowState ? FLOW_STATE_DISPLAY[flowState.state] : FLOW_STATE_DISPLAY.idle;

  return (
    <div className="dashboard-page">
      <div className="dashboard-header">
        <h2>专注喵</h2>
        <button className="btn-icon" onClick={onSettings} title="设置">⚙️</button>
      </div>

      {/* 心流状态卡片 */}
      <div className="status-card" style={{ borderLeftColor: stateInfo.color }}>
        <div className="status-emoji">{stateInfo.emoji}</div>
        <div className="status-info">
          <div className="status-label" style={{ color: stateInfo.color }}>{stateInfo.label}</div>
          <div className="status-duration">
            {flowState && flowState.state === 'in_flow'
              ? `已持续 ${flowState.flowDurationMinutes} 分钟`
              : `${flowState?.durationMinutes || 0} 分钟`}
          </div>
        </div>
      </div>

      {/* 日报区域 */}
      <div className="report-section">
        <div className="section-header">
          <h3>📊 工作日报</h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              style={{ fontSize: 13, padding: '2px 6px', borderRadius: 4, border: '1px solid #ddd' }}
            />
            <button
              className="btn-small"
              onClick={handleGenerateReport}
              disabled={generating}
            >
              {generating ? '生成中...' : '立即生成'}
            </button>
          </div>
        </div>

        {report ? (
          <div className="report-content">
            <div className="report-date">{report.date}</div>

            {/* 今日叙事 */}
            <div className="report-narrative">{report.narrative}</div>

            {/* 效率模式分布 */}
            <div className="mode-stats">
              <h4>效率模式</h4>
              <ModeStatsBar modeStats={report.modeStats} totalMinutes={report.totalWorkMinutes} />
              <div className="mode-stats-list">
                {report.modeStats.map((stat) => (
                  <div className="mode-stat-item" key={stat.mode}>
                    <span className="mode-dot" style={{ backgroundColor: MODE_COLORS[stat.mode] || '#999' }} />
                    <span className="mode-label">{stat.label}</span>
                    <span className="mode-duration">{formatDuration(stat.durationMinutes)}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* 关键指标 */}
            <div className="key-metrics">
              <div className="metric-item">
                <div className="metric-value">{formatDuration(report.totalWorkMinutes)}</div>
                <div className="metric-label">总工作时长</div>
              </div>
              <div className="metric-item">
                <div className="metric-value">{formatDuration(report.deepWorkMinutes)}</div>
                <div className="metric-label">深度工作</div>
              </div>
              <div className="metric-item">
                <div className="metric-value">{report.longestFlowMinutes}m</div>
                <div className="metric-label">最长心流</div>
              </div>
              <div className="metric-item">
                <div className="metric-value">{report.flowInterruptions}</div>
                <div className="metric-label">心流打断</div>
              </div>
            </div>

            {/* 提效建议 */}
            {report.suggestions.length > 0 && (
              <div className="suggestions">
                <h4>🐾 提效建议</h4>
                {report.suggestions.map((suggestion, index) => (
                  <div className="suggestion-item" key={index}>
                    <span className="suggestion-icon">💡</span>
                    <span className="suggestion-text">{suggestion}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="empty-report">
            <div className="empty-emoji">😺</div>
            <p>暂无日报数据</p>
            <p className="empty-hint">工作数据收集中，今晚 21:00 会生成第一份日报</p>
          </div>
        )}
      </div>
    </div>
  );
}

function ModeStatsBar({ modeStats, totalMinutes }: { modeStats: WorkModeStats[]; totalMinutes: number }) {
  if (totalMinutes === 0) return null;

  return (
    <div className="mode-bar">
      {modeStats.map((stat) => {
        const percentage = Math.max((stat.durationMinutes / totalMinutes) * 100, 2);
        return (
          <div
            key={stat.mode}
            className="mode-bar-segment"
            style={{
              width: `${percentage}%`,
              backgroundColor: MODE_COLORS[stat.mode] || '#999',
            }}
            title={`${stat.label}: ${stat.durationMinutes}分钟`}
          />
        );
      })}
    </div>
  );
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h${remainingMinutes}m` : `${hours}h`;
}
