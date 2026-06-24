import React, { useState, useEffect, useCallback } from 'react';

type TimeFilter = '30min' | '1hour' | '2hour' | 'today';
interface TimelineEntry { timestamp: number; primaryActivity: string; activityDetail: string; contentCategory: string; }

export function TimelinePage() {
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [stats, setStats] = useState<{ eventCount: number; insightCount: number; firstEventTs: number | null; lastEventTs: number | null; focusMinutes: number } | null>(null);
  const [filter, setFilter] = useState<TimeFilter>('today');
  const [startDate, setStartDate] = useState(() => fmtDate(new Date()));
  const [endDate, setEndDate] = useState(() => fmtDate(new Date()));
  const [loading, setLoading] = useState(true);

  const getTimeRange = useCallback((): [number, number] => {
    const now = Date.now();
    if (filter === '30min') return [now - 30 * 60000, now];
    if (filter === '1hour') return [now - 60 * 60000, now];
    if (filter === '2hour') return [now - 120 * 60000, now];
    return [new Date(startDate + 'T00:00:00').getTime(), new Date(endDate + 'T23:59:59.999').getTime()];
  }, [filter, startDate, endDate]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [s, e] = getTimeRange();
      const [entriesR, statsR] = await Promise.all([
        window.focusCatApi.getTimelineEntries(s, e),
        window.focusCatApi.getTodayStats(s, e),
      ]);
      setEntries(entriesR);
      setStats(statsR);
    } finally { setLoading(false); }
  }, [getTimeRange]);

  useEffect(() => { loadData(); }, [loadData]);

  return (
    <div>
      <h1 className="page-title">工作时间线</h1>
      <p className="page-subtitle">回顾每一段工作，看看时间花在了哪里</p>

      {/* REV-TL-01 fix: filter 切到非 today 时禁用 date-range，反之亦然，避免"改了没反应"。 */}
      <div className={`date-range-row ${filter !== 'today' ? 'date-range-row-disabled' : ''}`} aria-disabled={filter !== 'today'}>
        <input
          type="date"
          className="date-input"
          value={startDate}
          onChange={e => setStartDate(e.target.value)}
          disabled={filter !== 'today'}
          title={filter !== 'today' ? '切到「今天」 filter 才可改日期' : undefined}
        />
        <span className="date-separator">至</span>
        <input
          type="date"
          className="date-input"
          value={endDate}
          onChange={e => setEndDate(e.target.value)}
          disabled={filter !== 'today'}
          title={filter !== 'today' ? '切到「今天」 filter 才可改日期' : undefined}
        />
      </div>

      {stats && (
        <div className="stats-row">
          <div className="stat-item"><div className="stat-value">{stats.insightCount}</div><div className="stat-label">记录条数</div></div>
          <div className="stat-item"><div className="stat-value">{fmtHours(stats.focusMinutes)}</div><div className="stat-label">专注时长</div></div>
          <div className="stat-item"><div className="stat-value">{fmtRange(stats.firstEventTs, stats.lastEventTs)}</div><div className="stat-label">活跃时段</div></div>
        </div>
      )}

      <div className="timeline-filters">
        {(['30min', '1hour', '2hour', 'today'] as TimeFilter[]).map(f => (
          <button key={f} className={`filter-btn ${filter === f ? 'filter-btn-active' : ''}`} onClick={() => setFilter(f)}>
            {({ '30min': '近30分', '1hour': '近1小时', '2hour': '近2小时', today: '今天' })[f]}
          </button>
        ))}
      </div>

      {loading ? <div className="loading-state">加载中...</div> : entries.length === 0 ? (
        <div className="empty-state">
          <div className="empty-emoji">📭</div>
          {/* REV-TL-03 fix: 把当前 filter 范围带入空态文案，给用户具体的下一步建议。 */}
          <p>
            {filter === '30min' ? '最近 30 分钟没有记录'
              : filter === '1hour' ? '最近 1 小时没有记录'
              : filter === '2hour' ? '最近 2 小时没有记录'
              : '所选日期范围内没有记录'}
          </p>
          <p className="empty-hint">
            {filter !== 'today'
              ? '可以切换到「今天」查看更长范围'
              : '开始工作后会自动记录'}
          </p>
        </div>
      ) : (
        <div className="timeline-list">
          {entries.map((entry, i) => (
            <div className="timeline-entry" key={i}>
              <div className="timeline-time">{fmtTime(entry.timestamp)}</div>
              <div className="timeline-dot-line">
                <div className="timeline-dot" style={{ background: tagColor(entry.primaryActivity) }} />
              </div>
              <div className="timeline-card">
                <div className="timeline-card-text">{entry.activityDetail}</div>
                <div className="timeline-card-footer">
                  <span className={`timeline-tag tag-${entry.primaryActivity}`}>{actLabel(entry.primaryActivity)}</span>
                  <span className="timeline-tag-time">{fmtTime(entry.timestamp)}</span>
                </div>
              </div>
            </div>
          ))}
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
function fmtTime(ts: number): string { const d = new Date(ts); return `${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}:${d.getSeconds().toString().padStart(2,'0')}`; }
function fmtHours(m: number): string { return `${(m / 60).toFixed(1)}h`; }
function fmtRange(a: number | null, b: number | null): string {
  if (!a || !b) return '--';
  const fa = new Date(a), fb = new Date(b);
  return `${fa.getHours().toString().padStart(2,'0')}:${fa.getMinutes().toString().padStart(2,'0')} — ${fb.getHours().toString().padStart(2,'0')}:${fb.getMinutes().toString().padStart(2,'0')}`;
}
function actLabel(a: string): string {
  const m: Record<string, string> = { coding: '开发', browsing: '浏览', chatting: '沟通', designing: '设计', reading_docs: '阅读', debugging: '调试', meeting: '会议', idle: '空闲', entertainment: '娱乐', unknown: '其他' };
  return m[a] || a;
}
function tagColor(a: string): string {
  const m: Record<string, string> = { coding: '#4caf50', browsing: '#ff9800', chatting: '#e91e63', designing: '#9c27b0', reading_docs: '#2196f3', debugging: '#ffc107', meeting: '#673ab7', entertainment: '#ff5722', idle: '#9e9e9e', unknown: '#9e9e9e' };
  return m[a] || '#9e9e9e';
}
