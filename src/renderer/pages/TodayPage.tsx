import React, { useState, useEffect, useCallback } from 'react';
import { DailyReport } from '../../shared/types';

export function TodayPage() {
  const [stats, setStats] = useState({ eventCount: 0, focusMinutes: 0, topActivity: null as string | null });
  const [report, setReport] = useState<DailyReport | null>(null);
  const [heatmapData, setHeatmapData] = useState<Array<{ date: string; hour: number; count: number }>>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
      const todayEnd = new Date(); todayEnd.setHours(23, 59, 59, 999);
      const threeDaysAgo = new Date(todayStart); threeDaysAgo.setDate(threeDaysAgo.getDate() - 2);

      const [statsResult, reportsResult, heatResult] = await Promise.all([
        window.focusCatApi.getTodayStats(todayStart.getTime(), todayEnd.getTime()),
        window.focusCatApi.getRecentReports(1),
        window.focusCatApi.getHeatmapData(threeDaysAgo.getTime(), todayEnd.getTime()),
      ]);
      setStats(statsResult);
      setReport(reportsResult.length > 0 ? reportsResult[0] : null);
      setHeatmapData(heatResult);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadData(); const t = setInterval(loadData, 30000); return () => clearInterval(t); }, [loadData]);

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      await window.focusCatApi.generateReportNow();
      const rpts = await window.focusCatApi.getRecentReports(1);
      if (rpts.length > 0) setReport(rpts[0]);
    } finally { setGenerating(false); }
  };

  if (loading) return <div className="loading-state">😺 加载中...</div>;

  return (
    <div>
      <h1 className="page-title">今日工作</h1>
      <div className="today-hero">
        <div className="today-hero-emoji">🐱</div>
        <div>
          <div className="today-hero-title">你只管工作，日报交给我</div>
          <div className="today-hero-desc">静默记录工作轨迹，AI 帮你写好每一份日报。不再为写汇报发愁。</div>
          <div className="today-privacy-tags">
            <span className="today-privacy-tag">🔒 截图分析后即刻销毁</span>
            <span className="today-privacy-tag">• 数据仅存本地，不上传云端</span>
            <span className="today-privacy-tag">• 你的工作内容只属于你</span>
          </div>
        </div>
      </div>

      <div className="today-overview">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3>工作概览</h3>
          <button className="btn-small" onClick={handleGenerate} disabled={generating}>
            {generating ? '生成中...' : '生成日报'}
          </button>
        </div>
        <p className="today-overview-text">{report ? report.narrative : '还没有足够的数据生成概览，专注喵正在安静观察中...'}</p>
        <div className="stats-row" style={{ marginTop: 16 }}>
          <div className="stat-item"><div className="stat-value">{stats.eventCount}</div><div className="stat-label">记录条数</div></div>
          <div className="stat-item"><div className="stat-value">{formatHours(stats.focusMinutes)}</div><div className="stat-label">专注时长</div></div>
          <div className="stat-item"><div className="stat-value">{activityLabel(stats.topActivity)}</div><div className="stat-label">主要工作</div></div>
        </div>
      </div>

      <MiniHeatmap data={heatmapData} />
    </div>
  );
}

function MiniHeatmap({ data }: { data: Array<{ date: string; hour: number; count: number }> }) {
  const dateMap = new Map<string, Record<number, number>>();
  for (const item of data) {
    if (!dateMap.has(item.date)) dateMap.set(item.date, {});
    dateMap.get(item.date)![item.hour] = item.count;
  }
  const dates = Array.from(dateMap.keys()).sort();
  if (dates.length === 0) return null;

  return (
    <div className="heatmap-container">
      <div className="heatmap-header">
        <h3>时段记录</h3>
        <div className="heatmap-legend">
          <span>少</span>
          {[0,1,2,3,4,5,6,7].map(l => <span key={l} className={`heatmap-legend-block heat-${l}`} />)}
          <span>多</span>
        </div>
      </div>
      {dates.map(date => {
        const hours = dateMap.get(date)!;
        const totalCount = Object.values(hours).reduce((s, c) => s + c, 0);
        return (
          <div className="heatmap-row" key={date}>
            <div className="heatmap-label">
              <strong>{humanDate(date)}</strong>
              <span className="heatmap-label-sub">{totalCount}条·{formatHours(totalCount * 0.5)}</span>
            </div>
            <div className="heatmap-cells">
              {Array.from({ length: 24 }, (_, h) => {
                const count = hours[h] || 0;
                return <div key={h} className={`heatmap-cell ${getHeatLevel(count)}`} title={`${date} ${h}:00 - ${count}条`} data-count={count > 0 ? '' : undefined}>{count > 0 ? count : ''}</div>;
              })}
            </div>
          </div>
        );
      })}
      <div className="heatmap-time-axis">
        {Array.from({ length: 24 }, (_, h) => <span key={h} className="heatmap-time-label">{h % 3 === 0 ? `${h}:00` : ''}</span>)}
      </div>
    </div>
  );
}

function formatHours(m: number): string { return `${(m / 60).toFixed(1)}h`; }
function activityLabel(a: string | null): string {
  const m: Record<string, string> = { coding: '开发', browsing: '浏览', chatting: '沟通', designing: '设计', reading_docs: '阅读', debugging: '调试', meeting: '会议', idle: '空闲', entertainment: '娱乐', unknown: '--' };
  return a ? m[a] || a : '--';
}
function humanDate(ds: string): string {
  const today = new Date(); today.setHours(0,0,0,0);
  const t = new Date(ds + 'T00:00:00');
  const diff = Math.round((today.getTime() - t.getTime()) / 86400000);
  if (diff === 0) return '今天'; if (diff === 1) return '昨天';
  return ['周日','周一','周二','周三','周四','周五','周六'][t.getDay()];
}
function getHeatLevel(c: number): string {
  if (c === 0) return 'heat-0'; if (c <= 5) return 'heat-1'; if (c <= 15) return 'heat-2';
  if (c <= 30) return 'heat-3'; if (c <= 50) return 'heat-4'; if (c <= 70) return 'heat-5';
  if (c <= 90) return 'heat-6'; return 'heat-7';
}
