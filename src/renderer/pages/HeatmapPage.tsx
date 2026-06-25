import React, { useState, useEffect, useCallback, useRef } from 'react';

interface HeatmapCell { date: string; hour: number; count: number; }

export function HeatmapPage() {
  const [startDate, setStartDate] = useState(() => { const d = new Date(); d.setDate(d.getDate() - 6); return fmtDate(d); });
  const [endDate, setEndDate] = useState(() => fmtDate(new Date()));
  const [heatmapData, setHeatmapData] = useState<HeatmapCell[]>([]);
  const [totalStats, setTotalStats] = useState({ eventCount: 0, focusMinutes: 0, activeDays: 0, dailyAvg: 0 });
  const [loading, setLoading] = useState(true);
  // P1 修复：之前只有 try/finally 没 catch，错误被吞；加 error 状态供 UI 反馈。
  const [error, setError] = useState<string | null>(null);
  // P1 修复：快速改日期时多次 in-flight 请求会竞态，旧结果覆盖新结果。
  // 用版本号只接受最新一次请求的结果。
  const loadVersionRef = useRef(0);

  const loadData = useCallback(async () => {
    const version = ++loadVersionRef.current;
    setLoading(true);
    setError(null);
    try {
      const startTs = new Date(startDate + 'T00:00:00').getTime();
      const endTs = new Date(endDate + 'T23:59:59.999').getTime();
      // P1 修复：日期清空/非法 → NaN ts 传给 IPC，这里兜底。
      if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
        setError('日期无效，请重新选择日期范围');
        return;
      }
      const [data, stats] = await Promise.all([
        window.focusCatApi.getHeatmapData(startTs, endTs),
        window.focusCatApi.getTodayStats(startTs, endTs),
      ]);
      // 只接受最新一次的结果，避免快速改日期时旧请求覆盖新请求。
      if (version !== loadVersionRef.current) return;
      setHeatmapData(data);
      const uniqueDates = new Set(data.map(d => d.date));
      const activeDays = uniqueDates.size;
      setTotalStats({
        eventCount: stats.insightCount,
        focusMinutes: stats.focusMinutes,
        activeDays,
        dailyAvg: activeDays > 0 ? Math.round(stats.insightCount / activeDays) : 0,
      });
    } catch (e) {
      if (version !== loadVersionRef.current) return;
      console.error('[HeatmapPage] loadData failed:', e);
      setError('热力图数据加载失败，请重试');
    } finally {
      if (version === loadVersionRef.current) setLoading(false);
    }
  }, [startDate, endDate]);

  useEffect(() => { loadData(); }, [loadData]);

  const dateGroups = groupByDate(heatmapData, startDate, endDate);

  return (
    <div>
      <h1 className="page-title">时段热力图</h1>
      <p className="page-subtitle">你的时间流向，决定了你的成长方向 🐾</p>

      <div className="date-range-row">
        <input type="date" className="date-input" value={startDate} onChange={e => setStartDate(e.target.value)} />
        <span className="date-separator">至</span>
        <input type="date" className="date-input" value={endDate} onChange={e => setEndDate(e.target.value)} />
      </div>

      <div className="stats-row">
        <div className="stat-item"><div className="stat-value">{totalStats.eventCount}</div><div className="stat-label">记录条数</div></div>
        <div className="stat-item"><div className="stat-value">{fmtHours(totalStats.focusMinutes)}</div><div className="stat-label">专注时长</div></div>
        <div className="stat-item"><div className="stat-value">{totalStats.activeDays}</div><div className="stat-label">活跃天数</div></div>
        <div className="stat-item"><div className="stat-value">{totalStats.dailyAvg}</div><div className="stat-label">日均记录</div></div>
      </div>

      {error ? (
        <div className="empty-state">
          <div className="empty-emoji">⚠️</div>
          <p>热力图加载失败</p>
          <p className="empty-hint">{error}</p>
          <button className="filter-btn" onClick={loadData}>重试</button>
        </div>
      ) : loading ? <div className="loading-state">加载中...</div> : (
        <div className="heatmap-container">
          <div className="heatmap-header">
            <h3>时段记录</h3>
            {/* REV-HEAT-02 fix: legend 加上刻度文字 0/5/12/25+，方便用户估算。 */}
            <div className="heatmap-legend">
              <span>少</span>
              {[0,1,2,3,4,5,6,7].map(l => <span key={l} className={`heatmap-legend-block heat-${l}`} />)}
              <span>多</span>
              <span className="heatmap-legend-ticks" aria-hidden="true">0 · 5 · 12 · 25+</span>
            </div>
          </div>

          {dateGroups.map(group => (
            <div className="heatmap-row" key={group.date}>
              <div className="heatmap-label">
                <strong>{humanDate(group.date)}</strong>
                <span className="heatmap-label-sub">{group.totalCount}条记录</span>
              </div>
              <div className="heatmap-cells">
                {Array.from({ length: 24 }, (_, h) => {
                  const count = group.hours[h] || 0;
                  return (
                    <div key={h} className={`heatmap-cell ${getHeatLevel(count)}`}
                      title={`${group.date} ${h}:00 - ${count}条`}
                      data-count={count > 0 ? '' : undefined}>
                      {count > 0 ? count : ''}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="heatmap-time-axis">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="heatmap-time-label">{h % 3 === 0 ? `${h}:00` : ''}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function fmtHours(m: number): string { return `${(m / 60).toFixed(1)}h`; }

function getHeatLevel(c: number): string {
  if (c === 0) return 'heat-0'; if (c <= 2) return 'heat-1'; if (c <= 5) return 'heat-2';
  if (c <= 8) return 'heat-3'; if (c <= 12) return 'heat-4'; if (c <= 18) return 'heat-5';
  if (c <= 25) return 'heat-6'; return 'heat-7';
}

function humanDate(ds: string): string {
  const today = new Date(); today.setHours(0,0,0,0);
  const t = new Date(ds + 'T00:00:00');
  const diff = Math.round((today.getTime() - t.getTime()) / 86400000);
  if (diff === 0) return '今天'; if (diff === 1) return '昨天';
  const d = t.getDate().toString().padStart(2, '0');
  const m = (t.getMonth() + 1).toString().padStart(2, '0');
  return `${m}-${d}`;
}

interface DateGroup { date: string; hours: Record<number, number>; totalCount: number; }

function groupByDate(data: HeatmapCell[], startDate: string, endDate: string): DateGroup[] {
  const dateMap = new Map<string, Record<number, number>>();
  for (const item of data) {
    if (!dateMap.has(item.date)) dateMap.set(item.date, {});
    dateMap.get(item.date)![item.hour] = item.count;
  }
  const groups: DateGroup[] = [];
  const cursor = new Date(startDate + 'T00:00:00');
  const end = new Date(endDate + 'T00:00:00');
  while (cursor <= end) {
    const ds = fmtDate(cursor);
    const hours = dateMap.get(ds) || {};
    groups.push({ date: ds, hours, totalCount: Object.values(hours).reduce((s, c) => s + c, 0) });
    cursor.setDate(cursor.getDate() + 1);
  }
  return groups;
}
