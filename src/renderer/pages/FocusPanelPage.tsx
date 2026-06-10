import React, { useState, useEffect, useCallback } from 'react';

interface FlowInfo {
  state: string;
  durationMinutes: number;
  flowDurationMinutes: number;
  flowDescription?: string;
}

interface AlertRecord {
  timestamp: number;
  message: string;
  level: number;
}

const STATE_CONFIG: Record<string, { emoji: string; label: string; color: string; desc: string }> = {
  idle: { emoji: '😴', label: '空闲', color: '#9e9e9e', desc: '随时准备好，等你开始' },
  warming_up: { emoji: '🐱', label: '热身中', color: '#ff9800', desc: '正在进入状态，保持住' },
  in_flow: { emoji: '😼', label: '心流中', color: '#4caf50', desc: '高效专注中，不打扰你' },
  distracted: { emoji: '😿', label: '走神了', color: '#f44336', desc: '注意力跑远了，拉回来' },
  recovering: { emoji: '🙀', label: '恢复中', color: '#ff9800', desc: '重新找回节奏，别急' },
};

export function FocusPanelPage() {
  const [flow, setFlow] = useState<FlowInfo>({ state: 'idle', durationMinutes: 0, flowDurationMinutes: 0 });
  const [stats, setStats] = useState({ insightCount: 0, focusMinutes: 0, topActivity: null as string | null });
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);

  const loadData = useCallback(async () => {
    const [flowResult, alertsResult] = await Promise.all([
      window.focusCatApi.getFlowState(),
      window.focusCatApi.getTodayAlerts(),
    ]);
    setFlow(flowResult);
    setAlerts(alertsResult);

    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
    const statsResult = await window.focusCatApi.getTodayStats(todayStart.getTime(), todayEnd.getTime());
    setStats(statsResult);
  }, []);

  useEffect(() => {
    loadData();
    const timer = setInterval(loadData, 3000);
    return () => clearInterval(timer);
  }, [loadData]);

  const config = STATE_CONFIG[flow.state] || STATE_CONFIG.idle;
  const sessionMinutes = flow.state === 'in_flow' ? flow.flowDurationMinutes : flow.durationMinutes;

  return (
    <div>
      <h1 className="page-title">专注面板</h1>
      <p className="page-subtitle">此刻的专注，都会被记住</p>

      <div className="focus-hero" style={{ borderLeftColor: config.color }}>
        <div className="focus-hero-left">
          <div className="focus-emoji">{config.emoji}</div>
        </div>
        <div className="focus-hero-right">
          <div className="focus-state-label" style={{ color: config.color }}>{config.label}</div>
          <div className="focus-state-desc">
            {flow.flowDescription && (flow.state === 'in_flow' || flow.state === 'recovering')
              ? flow.flowDescription
              : config.desc}
          </div>
          <div className="focus-timer">{fmtDuration(sessionMinutes)}</div>
          <div className="focus-timer-label">{flow.state === 'in_flow' ? '本次心流时长' : '当前状态持续'}</div>
        </div>
      </div>

      <div className="stats-row">
        <div className="stat-item">
          <div className="stat-value">{fmtHours(stats.focusMinutes)}</div>
          <div className="stat-label">今日专注</div>
        </div>
        <div className="stat-item">
          <div className="stat-value">{stats.insightCount}</div>
          <div className="stat-label">记录条数</div>
        </div>
        <div className="stat-item">
          <div className="stat-value">{activityLabel(stats.topActivity)}</div>
          <div className="stat-label">主要工作</div>
        </div>
        <div className="stat-item">
          <div className="stat-value">{alerts.length}</div>
          <div className="stat-label">今日提醒</div>
        </div>
      </div>

      <div className="alert-section">
        <h3 className="section-title">今日提醒</h3>
        {alerts.length === 0 ? (
          <div className="alert-empty">今天还没有提醒，继续保持 ✨</div>
        ) : (
          <div className="alert-list">
            {[...alerts].reverse().map((alert, i) => (
              <div className="alert-item" key={i}>
                <div className="alert-time">{fmtTime(alert.timestamp)}</div>
                <div className="alert-message">{alert.message}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function fmtDuration(minutes: number): string {
  if (minutes < 1) return '< 1 分钟';
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function fmtHours(m: number): string { return `${(m / 60).toFixed(1)}h`; }

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

function activityLabel(a: string | null): string {
  const m: Record<string, string> = { coding: '开发', ai_collab: 'AI 协作', browsing: '浏览', chatting: '沟通', designing: '设计', reading_docs: '阅读', debugging: '调试', meeting: '会议', idle: '空闲', entertainment: '娱乐', unknown: '--' };
  return a ? m[a] || a : '--';
}
