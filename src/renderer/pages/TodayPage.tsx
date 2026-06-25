import React, { useState, useEffect, useCallback } from 'react';
import { DailyReport, DimensionScore, PeriodPreAnalysis } from '../../shared/types';

function todayDateStr(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = (now.getMonth() + 1).toString().padStart(2, '0');
  const day = now.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function TodayPage() {
  const [stats, setStats] = useState({ eventCount: 0, insightCount: 0, focusMinutes: 0, topActivity: null as string | null });
  const [report, setReport] = useState<DailyReport | null>(null);
  const [heatmapData, setHeatmapData] = useState<Array<{ date: string; hour: number; count: number }>>([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  // P1 修复：loadData/handleGenerate 之前只有 try/finally 无 catch，错误被静默吞掉。
  const [error, setError] = useState<string | null>(null);
  const [genMessage, setGenMessage] = useState('');
  const [selectedDate, setSelectedDate] = useState<string>(todayDateStr());

  const loadData = useCallback(async () => {
    try {
      setError(null);
      // P1 修复：日期范围在每次调用时重新计算（非闭包捕获），跨过午夜后轮询自然查"今天"而非"昨天"。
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
    } catch (e) {
      console.error('[TodayPage] loadData failed:', e);
      setError('数据加载失败，请稍后重试');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { loadData(); const t = setInterval(loadData, 30000); return () => clearInterval(t); }, [loadData]);

  const handleGenerate = async () => {
    setGenerating(true);
    setGenMessage('');
    try {
      const dateParam = selectedDate !== todayDateStr() ? selectedDate : undefined;
      await window.focusCatApi.generateReportNow(dateParam);
      const rpts = await window.focusCatApi.getRecentReports(1);
      if (rpts.length > 0) setReport(rpts[0]);
      setGenMessage('日报已生成 ✅');
    } catch (e) {
      console.error('[TodayPage] generateReport failed:', e);
      setGenMessage('日报生成失败，请重试');
    } finally { setGenerating(false); }
  };

  if (loading) return <div className="loading-state">加载中...</div>;

  return (
    <div>
      <h1 className="page-title">今日概览</h1>
      {error && (
        <div className="empty-state" style={{ padding: 12 }}>
          <p style={{ color: 'var(--fc-danger, #f44336)' }}>{error}</p>
          <button className="btn-small" onClick={() => loadData()}>重试</button>
        </div>
      )}
      <div className="today-hero">
        <div className="today-hero-emoji">🐱</div>
        <div>
          <div className="today-hero-title">你专注工作，日报自动生成</div>
          <div className="today-hero-desc">基于屏幕快照和活动记录，AI 帮你整理今天的工作内容。所有数据仅存本地。</div>
        </div>
      </div>

      <div className="today-overview">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3>工作概览</h3>
          {/* REV-TODAY-01 fix: date input 与 btn-small 风格统一（用 .date-input class，padding/边框一致）。 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--fc-space-2)' }}>
            <input
              type="date"
              className="date-input"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
            />
            <button className="btn-small" onClick={handleGenerate} disabled={generating}>
              {/* REV-TODAY-02 fix: 加 spinner，让长耗时（5-30s）的生成有清晰进度反馈。 */}
              {generating ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className="spinner" style={{ width: 12, height: 12, borderWidth: 2 }} />
                  生成中...
                </span>
              ) : '生成日报'}
            </button>
          </div>
          {genMessage && <p className="setting-message" style={{ marginTop: 8 }}>{genMessage}</p>}
        </div>
        <p className="today-overview-text">{report ? report.narrative : '数据收集中，稍后自动生成工作概览'}</p>
        {/* REV-TODAY-04 fix: stats-row marginTop 从 16 → 24，与上方 narrative 留呼吸感。 */}
        <div className="stats-row" style={{ marginTop: 24 }}>
          <div className="stat-item"><div className="stat-value">{stats.insightCount}</div><div className="stat-label">记录条数</div></div>
          <div className="stat-item"><div className="stat-value">{formatHours(stats.focusMinutes)}</div><div className="stat-label">专注时长</div></div>
          <div className="stat-item"><div className="stat-value">{activityLabel(stats.topActivity)}</div><div className="stat-label">主要工作</div></div>
        </div>
      </div>

      {report && <ReportDetail report={report} />}

      <MiniHeatmap data={heatmapData} />
    </div>
  );
}

function ReportDetail({ report }: { report: DailyReport }) {
  const hasTimeline = report.workTimeline && report.workTimeline.length > 0;
  const hasDiagnosis = report.diagnosis && report.diagnosis.length > 0;
  const hasSuggestions = report.structuredSuggestions && report.structuredSuggestions.length > 0;
  const hasDimensions = !!report.dimensionScores;
  const hasPeriods = report.periodAnalyses && report.periodAnalyses.length > 0;

  if (!hasTimeline && !hasDiagnosis && !hasSuggestions && !hasDimensions && !hasPeriods) return null;

  const categoryColors: Record<string, string> = {
    deep_work: '#4caf50', communication: '#ff9800', browsing: '#2196f3', break: '#9e9e9e', other: '#607d8b',
  };
  const categoryLabels: Record<string, string> = {
    deep_work: '深度工作', communication: '沟通', browsing: '浏览', break: '休息', other: '其他',
  };

  return (
    <>
      {hasDimensions && <DimensionScoresBlock scores={report.dimensionScores!} />}

      {hasTimeline && (
        <div className="report-section">
          <h3 className="section-title">工作流水线</h3>
          <div className="report-timeline">
            {report.workTimeline!.map((item, i) => (
              <div className="report-timeline-item" key={i}>
                <div className="report-tl-time">{item.timeRange}</div>
                <div className="report-tl-dot" style={{ backgroundColor: categoryColors[item.category] || '#607d8b' }} />
                <div className="report-tl-content">
                  <div className="report-tl-activity">{item.activity}</div>
                  <span className="report-tl-tag" style={{ color: categoryColors[item.category] || '#607d8b' }}>
                    {categoryLabels[item.category] || item.category}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasDiagnosis && (
        <div className="report-section">
          <h3 className="section-title">问题诊断</h3>
          <div className="report-diagnosis-list">
            {report.diagnosis!.map((item, i) => (
              <div className="report-diagnosis-card" key={i}>
                <div className="diagnosis-problem">⚠️ {item.problem}</div>
                <div className="diagnosis-evidence">{item.evidence}</div>
                <div className="diagnosis-impact">💥 {item.impact}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasSuggestions && (
        <div className="report-section">
          <h3 className="section-title">明日提效建议</h3>
          <div className="report-suggestions-list">
            {report.structuredSuggestions!.map((item, i) => (
              <div className="report-suggestion-card" key={i}>
                <div className="suggestion-action">✅ {item.action}</div>
                <div className="suggestion-reason">{item.reason}</div>
                <div className="suggestion-effect">📈 预期效果：{item.expectedEffect}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasPeriods && <PeriodAnalysesBlock periods={report.periodAnalyses!} />}
    </>
  );
}

const DIMENSION_LABELS: Record<string, string> = {
  deepProductivity: 'D1 深度产出',
  attentionHealth: 'D2 注意力健康',
  aiCollabEfficiency: 'D3 AI 协作效能',
  workPace: 'D4 工作节奏',
  communicationQuality: 'D5 沟通协作',
};

function scoreClass(score: number): string {
  if (score >= 7) return 'dimension-score-good';
  if (score >= 5) return 'dimension-score-mid';
  return 'dimension-score-bad';
}

function trendClass(trend: '↑' | '↓' | '→'): string {
  if (trend === '↑') return 'dimension-trend-up';
  if (trend === '↓') return 'dimension-trend-down';
  return 'dimension-trend-flat';
}

function DimensionScoresBlock({ scores }: { scores: NonNullable<DailyReport['dimensionScores']> }) {
  const entries: Array<[string, DimensionScore]> = [
    ['deepProductivity', scores.deepProductivity],
    ['attentionHealth', scores.attentionHealth],
    ['aiCollabEfficiency', scores.aiCollabEfficiency],
    ['workPace', scores.workPace],
    ['communicationQuality', scores.communicationQuality],
  ];

  return (
    <div className="report-section">
      <h3 className="section-title">5 维度评分</h3>
      <div className="dimension-grid">
        {entries.map(([key, dim]) => (
          <div className="dimension-card" key={key}>
            <div className="dimension-name">{DIMENSION_LABELS[key] || key}</div>
            <div className="dimension-score-row">
              <span className={`dimension-score ${scoreClass(dim.score)}`}>{dim.score}</span>
              <span className={`dimension-trend ${trendClass(dim.trend)}`}>{dim.trend}</span>
            </div>
            <div className="dimension-detail">{dim.detail}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function PeriodAnalysesBlock({ periods }: { periods: PeriodPreAnalysis[] }) {
  return (
    <div className="report-section">
      <h3 className="section-title">分时段预分析</h3>
      <div className="period-grid">
        {periods.map((p, i) => (
          <div className="period-card" key={i}>
            <div className="period-label">{p.periodLabel}</div>
            <div className="period-summary">{p.periodSummary}</div>
            <div className="period-meta">
              <span className={`tag period-quality-${p.flowQuality}`}>心流 {flowQualityLabel(p.flowQuality)}</span>
              <span className="tag">产出 {p.productivityScore}/10</span>
              {p.projectFocus && <span className="tag">{p.projectFocus}</span>}
            </div>
            {p.interruptionDetail.length > 0 && (
              /* REV-TODAY-06 fix: 之前复用 .dimension-detail（语义错配），改成专属 class。 */
              <div className="period-interruption-detail">打断 {p.interruptionDetail.length} 次</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function flowQualityLabel(q: 'high' | 'medium' | 'low'): string {
  return q === 'high' ? '高' : q === 'medium' ? '中' : '低';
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
        {/* REV-TODAY-07 fix: 与 HeatmapPage 完全重复 → 这里降级为单行迷你版 sparkline 风格（保留分级色块，只展示昨日/今日/前日 3 天）。
            实现上仍复用 .heatmap-row 但加 .heatmap-row-mini 让单元格更小、字体更轻。 */}
        <h3>时段记录</h3>
        <div className="heatmap-legend">
          <span>少</span>
          {[0,1,2,3,4,5,6,7].map(l => <span key={l} className={`heatmap-legend-block heat-${l}`} />)}
          <span>多</span>
          <span className="heatmap-legend-ticks" aria-hidden="true">0 · 5 · 12 · 25+</span>
        </div>
      </div>
      {dates.map(date => {
        const hours = dateMap.get(date)!;
        const totalCount = Object.values(hours).reduce((s, c) => s + c, 0);
        return (
          <div className="heatmap-row heatmap-row-mini" key={date}>
            <div className="heatmap-label">
              <strong>{humanDate(date)}</strong>
              <span className="heatmap-label-sub">{totalCount}条记录</span>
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
  const m: Record<string, string> = { coding: '开发', ai_collab: 'AI 协作', browsing: '浏览', chatting: '沟通', designing: '设计', reading_docs: '阅读', debugging: '调试', meeting: '会议', idle: '空闲', entertainment: '娱乐', unknown: '--' };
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
  if (c === 0) return 'heat-0'; if (c <= 2) return 'heat-1'; if (c <= 5) return 'heat-2';
  if (c <= 8) return 'heat-3'; if (c <= 12) return 'heat-4'; if (c <= 18) return 'heat-5';
  if (c <= 25) return 'heat-6'; return 'heat-7';
}
