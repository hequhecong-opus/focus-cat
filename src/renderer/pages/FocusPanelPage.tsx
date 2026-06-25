import React, { useState, useEffect, useCallback, useRef } from 'react';

interface FocusSessionState {
  status: 'idle' | 'active' | 'paused' | 'break' | 'completed';
  durationMinutes: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  goal: string;
  startedAt: number | null;
  distractionCount: number;
}

interface FocusSessionStats {
  totalSessions: number;
  totalMinutes: number;
  longestSessionMinutes: number;
  todayDeepWorkMinutes: number;
}

interface FlowInfo {
  state: string;
  description: string;
  durationMinutes: number;
}

type SessionPreset = { label: string; minutes: number; icon: string };

const PRESETS: SessionPreset[] = [
  { label: '短冲刺', minutes: 25, icon: '⚡' },
  { label: '深度', minutes: 50, icon: '🎯' },
  { label: '马拉松', minutes: 90, icon: '🏔' },
];

export function FocusPanelPage() {
  const [session, setSession] = useState<FocusSessionState>({
    status: 'idle', durationMinutes: 0, elapsedSeconds: 0,
    remainingSeconds: 0, goal: '', startedAt: null, distractionCount: 0,
  });
  const [stats, setStats] = useState<FocusSessionStats>({
    totalSessions: 0, totalMinutes: 0, longestSessionMinutes: 0, todayDeepWorkMinutes: 0,
  });
  const [flowInfo, setFlowInfo] = useState<FlowInfo>({ state: 'idle', description: '', durationMinutes: 0 });
  const [goalInput, setGoalInput] = useState('');
  const [showGoalInput, setShowGoalInput] = useState(false);
  const ringRef = useRef<SVGCircleElement>(null);

  // Load session state and stats
  useEffect(() => {
    // P1 修复：mounted 守卫，防止异步回调在卸载后 setState；
    // loadData/interval 的 catch 之前静默吞错，改为 console.warn 便于排查。
    let mounted = true;
    const loadData = async () => {
      try {
        const state = await window.focusCatApi.invoke('focus-session:get-state');
        if (mounted && state) setSession(state);
        const s = await window.focusCatApi.invoke('focus-session:get-stats');
        if (mounted && s) setStats(s);
        const flow = await window.focusCatApi.invoke('flow:get-info');
        if (mounted && flow) setFlowInfo(flow);
      } catch (e) { console.warn('[FocusPanel] loadData failed:', e); }
    };
    loadData();

    // Listen for session tick updates
    const cleanup = window.focusCatApi.onSessionTick?.((state: FocusSessionState) => {
      if (mounted) setSession(state);
    });

    // Periodic stats refresh
    const statsInterval = setInterval(async () => {
      try {
        const s = await window.focusCatApi.invoke('focus-session:get-stats');
        if (mounted && s) setStats(s);
        const flow = await window.focusCatApi.invoke('flow:get-info');
        if (mounted && flow) setFlowInfo(flow);
      } catch (e) { console.warn('[FocusPanel] stats refresh failed:', e); }
    }, 10000);

    return () => { mounted = false; cleanup?.(); clearInterval(statsInterval); };
  }, []);

  const startSession = useCallback(async (minutes: number) => {
    try {
      await window.focusCatApi.invoke('focus-session:start', { durationMinutes: minutes, goal: goalInput || undefined });
      setGoalInput('');
      setShowGoalInput(false);
    } catch (e) { console.error('Failed to start session:', e); }
  }, [goalInput]);

  const endSession = useCallback(async () => {
    try { await window.focusCatApi.invoke('focus-session:end'); } catch { /* ignore */ }
  }, []);

  const pauseSession = useCallback(async () => {
    try { await window.focusCatApi.invoke('focus-session:pause'); } catch { /* ignore */ }
  }, []);

  const resumeSession = useCallback(async () => {
    try { await window.focusCatApi.invoke('focus-session:resume'); } catch { /* ignore */ }
  }, []);

  // Format seconds to MM:SS or HH:MM:SS
  const formatTime = (seconds: number): string => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const formatMinutes = (minutes: number): string => {
    if (minutes >= 60) {
      const h = Math.floor(minutes / 60);
      const m = minutes % 60;
      return m > 0 ? `${h}h ${m}m` : `${h}h`;
    }
    return `${minutes}m`;
  };

  // Progress for ring (0 to 1)
  // P1 修复：durationMinutes=0 时分母为 0 → Infinity/NaN，ring 偏移失效。加 denom>0 守卫。
  const denom = session.durationMinutes * 60;
  const progress = (session.status === 'active' || session.status === 'paused') && denom > 0
    ? session.elapsedSeconds / denom
    : 0;

  const ringRadius = 90;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - progress);

  // Determine visual state class
  // P1-FOCUS-04 fix: paused 用独立类，与 active 视觉区分（虚线 + 弱化 stroke）。
  const sessionClass = session.status === 'active' ? 'session-active'
    : session.status === 'paused' ? 'session-paused'
    : session.status === 'break' ? 'session-break'
    : 'session-idle';

  // Augment with flow-state visual cue: distracted -> warning glow on the focus ring
  // (style defined at global.css L525: .session-distracted .focus-ring-progress { stroke: var(--fc-warning); ... })
  const focusRingClass = flowInfo.state === 'distracted'
    ? `${sessionClass} session-distracted`
    : sessionClass;

  // Flow state display
  const flowStateLabels: Record<string, { label: string; color: string }> = {
    idle: { label: '空闲', color: 'var(--fc-text-tertiary)' },
    warming_up: { label: '热身中', color: 'var(--fc-brand-accent)' },
    in_flow: { label: '心流中', color: 'var(--fc-brand-primary)' },
    distracted: { label: '被打断', color: 'var(--fc-danger)' },
    recovering: { label: '恢复中', color: 'var(--fc-brand-secondary)' },
  };
  const flowDisplay = flowStateLabels[flowInfo.state] || flowStateLabels.idle;

  return (
    <div className="focus-panel animate-fade-in">
      {/* Header */}
      <div className="page-header">
        <h1 className="page-title">当下</h1>
        <p className="page-subtitle">
          {/* P2-FOCUS-08 fix: 显式补 break case 文案；
              P2-FOCUS-09 fix: 当 distractionCount > 0 时附带提醒。 */}
          {(session.status === 'active' ? '专注守护中' :
            session.status === 'paused' ? '已暂停' :
            session.status === 'break' ? '休息中，喘口气' :
            '准备好开始下一段专注了吗？')}
          {session.distractionCount > 0 && (
            <span style={{ marginLeft: 8, color: 'var(--fc-warning)' }}>
              · 今天被打断 {session.distractionCount} 次
            </span>
          )}
        </p>
      </div>

      {/* Main Focus Ring */}
      <div className={`focus-ring-container ${focusRingClass}`} style={{ display: 'flex', justifyContent: 'center', marginBottom: 'var(--fc-space-6)' }}>
        <div className="focus-ring" style={{ width: 240, height: 240 }}>
          <svg width="240" height="240" viewBox="0 0 240 240">
            <circle className="focus-ring-track" cx="120" cy="120" r={ringRadius} />
            <circle
              ref={ringRef}
              className="focus-ring-progress"
              cx="120" cy="120" r={ringRadius}
              strokeDasharray={ringCircumference}
              strokeDashoffset={ringOffset}
            />
          </svg>
          <div className="focus-ring-content">
            {session.status === 'active' || session.status === 'paused' ? (
              <>
                <span className="focus-ring-time">{formatTime(session.remainingSeconds)}</span>
                <span className="focus-ring-label">
                  {session.status === 'paused' ? '已暂停' : '剩余时间'}
                </span>
                {session.goal && (
                  <span
                    style={{
                      fontSize: 'var(--fc-text-xs)',
                      color: 'var(--fc-text-tertiary)',
                      marginTop: 4,
                      maxWidth: 200,
                      textAlign: 'center',
                      // P1-FOCUS-05 fix: 允许 2 行展示，避免 14 字以上即省略号丢信息。
                      display: '-webkit-box',
                      WebkitBoxOrient: 'vertical' as const,
                      WebkitLineClamp: 2,
                      overflow: 'hidden',
                      lineHeight: 1.3,
                    }}
                  >
                    {session.goal}
                  </span>
                )}
              </>
            ) : (
              <>
                <div className="cat-character cat-breathe" style={{ fontSize: 48 }}>
                  {flowInfo.state === 'in_flow' ? '😸' : flowInfo.state === 'distracted' ? '🙀' : '😺'}
                </div>
                <span className="focus-ring-label" style={{ color: flowDisplay.color }}>
                  {flowDisplay.label}
                  {flowInfo.state === 'in_flow' && flowInfo.durationMinutes > 0 && ` ${flowInfo.durationMinutes}m`}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Session Controls */}
      {session.status === 'active' || session.status === 'paused' ? (
        <div style={{ display: 'flex', justifyContent: 'center', gap: 'var(--fc-space-4)', marginBottom: 'var(--fc-space-10)' }}>
          {session.status === 'active' ? (
            <button className="btn btn-secondary btn-lg" onClick={pauseSession}>暂停</button>
          ) : (
            <button className="btn btn-primary btn-lg" onClick={resumeSession}>继续</button>
          )}
          <button className="btn btn-ghost btn-lg" onClick={endSession}>结束</button>
        </div>
      ) : (
        <div className="animate-slide-up" style={{ animationDelay: '100ms' }}>
          {/* Goal input */}
          {showGoalInput && (
            <div style={{ marginBottom: 'var(--fc-space-4)', maxWidth: 360, margin: '0 auto var(--fc-space-4) auto' }}>
              <input
                className="input"
                placeholder="这段时间要做什么？（可选）"
                value={goalInput}
                onChange={e => setGoalInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setShowGoalInput(false); }}
                autoFocus
              />
            </div>
          )}

          {/* Preset buttons + 设定目标（同一行 + flex-wrap 兜底窄屏；按钮单行横向）
              P1-FOCUS-02: 三个 preset 改为 row 单行（icon · label · minutes），
              「+ 设定目标」并入同一容器作为 ghost 第 4 项，消除独占一行尴尬。
              P2-FOCUS-07: label 自带分钟数（短冲刺 25min），第三段独立 minutes 数字仅当 label 不含数字时展示。 */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              gap: 'var(--fc-space-3)',
              flexWrap: 'wrap',
              marginBottom: 'var(--fc-space-4)',
            }}
          >
            {PRESETS.map(preset => (
              <button
                key={preset.minutes}
                className="quick-action-btn quick-action-btn-row"
                onClick={() => startSession(preset.minutes)}
                style={{ flex: '0 1 auto', minWidth: 140 }}
              >
                <span className="quick-action-icon">{preset.icon}</span>
                <span>{preset.label} · {preset.minutes}min</span>
              </button>
            ))}
            {!showGoalInput && (
              <button
                className="quick-action-btn quick-action-btn-row quick-action-btn-ghost"
                onClick={() => setShowGoalInput(true)}
                style={{ flex: '0 1 auto', minWidth: 120 }}
              >
                <span className="quick-action-icon">＋</span>
                <span>设定目标</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Flow Description
          P1-FOCUS-06 fix: 把心流描述放到 stats-row 之前作为 alert 卡片，
          提供明确的归属感而不是漂浮在最底部。 */}
      {flowInfo.state === 'in_flow' && flowInfo.description && (
        <div className="flow-alert-card" role="status">
          <span className="flow-alert-icon" aria-hidden>🎯</span>
          <span className="flow-alert-text">{flowInfo.description}</span>
        </div>
      )}

      {/* Today's Stats */}
      <div className="divider" />
      <div className="stats-row stagger" style={{ justifyContent: 'center' }}>
        <div className="stat-item animate-fade-in">
          <span className="stat-value stat-value-glow">{formatMinutes(stats.totalMinutes)}</span>
          <span className="stat-label">今日专注</span>
        </div>
        <div className="stat-item animate-fade-in">
          <span className="stat-value">{stats.totalSessions}</span>
          <span className="stat-label">完成次数</span>
        </div>
        <div className="stat-item animate-fade-in">
          <span className="stat-value">{formatMinutes(stats.longestSessionMinutes)}</span>
          <span className="stat-label">最长一次</span>
        </div>
        <div className="stat-item animate-fade-in">
          <span className="stat-value">{session.distractionCount}</span>
          <span className="stat-label">被打断</span>
        </div>
      </div>
    </div>
  );
}
