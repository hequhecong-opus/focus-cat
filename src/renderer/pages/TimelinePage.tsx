import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { TimelineDistribution, DistributionItem } from '../../shared/types';

type TimeFilter = '30min' | '1hour' | '2hour' | 'today';
type ViewMode = 'distribution' | 'timeline';
type Category = 'activity' | 'project' | 'workmode';

interface TimelineEntry {
  timestamp: number;
  primaryActivity: string;
  activityDetail: string;
  contentCategory: string;
}

export function TimelinePage() {
  const [view, setView] = useState<ViewMode>('distribution');
  const [filter, setFilter] = useState<TimeFilter>('today');
  const [startDate, setStartDate] = useState(() => fmtDate(new Date()));
  const [endDate, setEndDate] = useState(() => fmtDate(new Date()));

  const getTimeRange = useCallback((): [number, number] => {
    const now = Date.now();
    if (filter === '30min') return [now - 30 * 60000, now];
    if (filter === '1hour') return [now - 60 * 60000, now];
    if (filter === '2hour') return [now - 120 * 60000, now];
    return [new Date(startDate + 'T00:00:00').getTime(), new Date(endDate + 'T23:59:59.999').getTime()];
  }, [filter, startDate, endDate]);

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

      <div className="timeline-filters">
        {(['30min', '1hour', '2hour', 'today'] as TimeFilter[]).map(f => (
          <button key={f} className={`filter-btn ${filter === f ? 'filter-btn-active' : ''}`} onClick={() => setFilter(f)}>
            {({ '30min': '近30分', '1hour': '近1小时', '2hour': '近2小时', today: '今天' })[f]}
          </button>
        ))}
      </div>

      <div className="review-tabs at-view-tabs" style={{ marginBottom: 20 }}>
        <button className={`review-tab ${view === 'distribution' ? 'review-tab-active' : ''}`} onClick={() => setView('distribution')}>
          📊 分布看板
        </button>
        <button className={`review-tab ${view === 'timeline' ? 'review-tab-active' : ''}`} onClick={() => setView('timeline')}>
          🕒 时间线列表
        </button>
      </div>

      {view === 'distribution'
        ? <DistributionBoard getTimeRange={getTimeRange} />
        : <TimelineListView getTimeRange={getTimeRange} />}
    </div>
  );
}

// ===== 分布看板 =====

const CATEGORY_OPTIONS: Array<{ id: Category; label: string }> = [
  { id: 'activity', label: '活动类型' },
  { id: 'project', label: '项目' },
  { id: 'workmode', label: '工作模式' },
];

function DistributionBoard({ getTimeRange }: { getTimeRange: () => [number, number] }) {
  const [category, setCategory] = useState<Category>('activity');
  const [dist, setDist] = useState<TimelineDistribution | null>(null);
  const [stats, setStats] = useState<{ eventCount: number; insightCount: number; firstEventTs: number | null; lastEventTs: number | null; focusMinutes: number; topActivity: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, e] = getTimeRange();
      // P1 修复：日期被清空时 new Date('T00:00:00').getTime() 为 NaN，会传给 IPC，这里兜底。
      if (Number.isNaN(s) || Number.isNaN(e)) {
        setError('日期无效，请重新选择日期范围');
        return;
      }
      const [d, st] = await Promise.all([
        window.focusCatApi.getTimelineDistribution(s, e),
        window.focusCatApi.getTodayStats(s, e),
      ]);
      setDist(d);
      setStats(st);
    } catch (err) {
      // 显式捕获 IPC/查询错误，避免被下面的空态伪装成"无数据"
      console.error('[DistributionBoard] load failed:', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally { setLoading(false); }
  }, [getTimeRange]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <div className="loading-state">加载中...</div>;
  if (error) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">⚠️</div>
        <p>分布数据加载失败</p>
        <p className="empty-hint">{error}</p>
        <button className="filter-btn" onClick={load}>重试</button>
      </div>
    );
  }
  // P1 修复：dist 子字段做可选链，防止后端返回结构漂移时整页崩溃。
  if (!dist || (dist.totals?.insightCount ?? 0) === 0) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">📭</div>
        <p>这段时间还没有记录</p>
        <p className="empty-hint">开始工作后会自动记录</p>
      </div>
    );
  }

  const items = category === 'activity' ? dist.activityDistribution
    : category === 'project' ? dist.projectDistribution
    : dist.workModeDistribution;

  const multiDay = (dist.dailyHistogram?.length ?? 0) > 1;

  return (
    <div>
      {stats && (
        <div className="stats-row">
          <div className="stat-item"><div className="stat-value">{dist.totals?.insightCount ?? 0}</div><div className="stat-label">记录条数</div></div>
          <div className="stat-item"><div className="stat-value">{fmtHours(dist.totals?.minutes ?? 0)}</div><div className="stat-label">专注时长</div></div>
          <div className="stat-item"><div className="stat-value">{fmtRange(stats.firstEventTs, stats.lastEventTs)}</div><div className="stat-label">活跃时段</div></div>
        </div>
      )}

      <div className="timeline-filters">
        {CATEGORY_OPTIONS.map(o => (
          <button key={o.id} className={`filter-btn ${category === o.id ? 'filter-btn-active' : ''}`} onClick={() => setCategory(o.id)}>
            {o.label}
          </button>
        ))}
      </div>

      <div className="at-section">
        <h3 className="section-title">{catLabel(category)}分布</h3>
        <DistributionBars items={items ?? []} totalMinutes={dist.totals?.minutes ?? 0} palette={catPalette(category)} />
      </div>

      <div className="at-section">
        <h3 className="section-title">小时分布</h3>
        <HourlyHistogram data={dist.hourlyHistogram ?? []} />
      </div>

      {multiDay && (
        <div className="at-section">
          <h3 className="section-title">每日分布</h3>
          <DailyHistogram data={dist.dailyHistogram ?? []} />
        </div>
      )}
    </div>
  );
}

function DistributionBars({ items, totalMinutes, palette }: { items: DistributionItem[]; totalMinutes: number; palette: string[] }) {
  const top = items.slice(0, 12);
  const maxMin = Math.max(1, ...top.map(i => i.minutes));
  return (
    <div className="at-project-list">
      {top.map((it, idx) => {
        const pct = totalMinutes > 0 ? Math.round((it.minutes / totalMinutes) * 100) : 0;
        const barWidth = (it.minutes / maxMin) * 100;
        const color = palette[idx % palette.length];
        return (
          <div key={it.key} className="at-project-row">
            <div className="at-project-label">
              <span className="at-project-emoji" style={{ fontSize: 12 }}>●</span>
              <span className="at-project-name" style={{ color }}>{it.label}</span>
            </div>
            <div className="at-project-bar-container">
              <div className="at-project-bar" style={{ width: `${barWidth}%`, background: color }} />
            </div>
            <div className="at-project-meta">
              <span className="at-project-count">{fmtHours(it.minutes)}</span>
              <span className="at-project-avg">{pct}%</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function HourlyHistogram({ data }: { data: number[] }) {
  const max = Math.max(1, ...data);
  const peakHour = data.indexOf(Math.max(...data));
  return (
    <div>
      <div className="tl-histogram">
        {data.map((cnt, h) => {
          const hgt = max > 0 ? (cnt / max) * 100 : 0;
          const isPeak = h === peakHour && cnt > 0;
          return (
            <div key={h} className="tl-hist-col" title={`${h}时 · ${cnt} 条`}>
              <div className="tl-hist-bar-wrap">
                <div
                  className={`tl-hist-bar ${isPeak ? 'tl-hist-bar-peak' : ''} ${cnt === 0 ? 'tl-hist-bar-empty' : ''}`}
                  style={{ height: `${hgt}%`, minWidth: hgt > 0 ? 4 : 0 }}
                />
              </div>
              {h % 3 === 0 && <div className="tl-hist-label">{h}</div>}
            </div>
          );
        })}
      </div>
      {peakHour >= 0 && data[peakHour] > 0 && (
        <div className="tl-hist-note">峰值时段：{peakHour}时 ({fmtHours(data[peakHour])})</div>
      )}
    </div>
  );
}

function DailyHistogram({ data }: { data: Array<{ date: string; minutes: number }> }) {
  const max = Math.max(1, ...data.map(d => d.minutes));
  return (
    <div className="tl-histogram">
      {data.map(d => {
        const hgt = (d.minutes / max) * 100;
        return (
          <div key={d.date} className="tl-hist-col" title={`${d.date} · ${fmtHours(d.minutes)}`}>
            <div className="tl-hist-bar-wrap">
              <div className="tl-hist-bar" style={{ height: `${hgt}%`, minWidth: hgt > 0 ? 4 : 0 }} />
            </div>
            <div className="tl-hist-count">{d.minutes}</div>
            <div className="tl-hist-label">{d.date.slice(5)}</div>
          </div>
        );
      })}
    </div>
  );
}

// ===== 时间线列表视图（含日期聚类） =====

function TimelineListView({ getTimeRange }: { getTimeRange: () => [number, number] }) {
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [loading, setLoading] = useState(true);
  // P1 修复：之前只有 try/finally 没 catch，IPC 抛错会被吞且页面显示"无记录"误导用户。
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, e] = getTimeRange();
      // P1 修复：日期清空 → NaN ts 传给 IPC，这里兜底。
      if (Number.isNaN(s) || Number.isNaN(e)) {
        setError('日期无效，请重新选择日期范围');
        return;
      }
      setEntries(await window.focusCatApi.getTimelineEntries(s, e));
    } catch (err) {
      console.error('[TimelineListView] load failed:', err);
      setError(err instanceof Error ? err.message : String(err));
    } finally { setLoading(false); }
  }, [getTimeRange]);

  useEffect(() => { load(); }, [load]);

  // 按日期聚类：跨天时按天分组
  const dayGroups = useMemo(() => {
    const groups = new Map<string, TimelineEntry[]>();
    for (const entry of entries) {
      const d = new Date(entry.timestamp);
      const dateKey = fmtDate(d);
      const arr = groups.get(dateKey);
      if (arr) arr.push(entry); else groups.set(dateKey, [entry]);
    }
    return Array.from(groups.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [entries]);

  const isMultiDay = dayGroups.length > 1;

  if (loading) return <div className="loading-state">加载中...</div>;
  if (error) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">⚠️</div>
        <p>时间线加载失败</p>
        <p className="empty-hint">{error}</p>
        <button className="filter-btn" onClick={load}>重试</button>
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-emoji">📭</div>
        <p>这段时间还没有记录</p>
        <p className="empty-hint">开始工作后会自动记录</p>
      </div>
    );
  }

  if (!isMultiDay) {
    // 单天：扁平列表（保持原视觉）
    return (
      <div className="timeline-list">
        {entries.map((entry, i) => <TimelineCard key={i} entry={entry} />)}
      </div>
    );
  }

  // 多天：按日期聚类
  return (
    <div>
      {dayGroups.map(([date, dayEntries]) => (
        <div key={date} className="tl-day-group">
          <div className="tl-day-header">{formatDayHeader(date)} · {dayEntries.length} 条</div>
          <div className="timeline-list">
            {dayEntries.map((entry, i) => <TimelineCard key={i} entry={entry} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

function TimelineCard({ entry }: { entry: TimelineEntry }) {
  return (
    <div className="timeline-entry">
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
  );
}

// ===== 工具函数 =====

function catLabel(c: Category): string {
  return c === 'activity' ? '活动类型' : c === 'project' ? '项目' : '工作模式';
}
function catPalette(c: Category): string[] {
  if (c === 'activity') return ['#4caf50', '#8bc34a', '#ff9800', '#ffc107', '#e91e63', '#9c27b0', '#2196f3', '#673ab7', '#ff5722', '#00bcd4', '#9e9e9e', '#795548'];
  if (c === 'project') return ['#5c6bc0', '#26a69a', '#ec407a', '#ffa726', '#66bb6a', '#42a5f5', '#ab47bc', '#ffca28', '#26c6da', '#ef5350', '#8d6e63', '#78909c'];
  return ['#2e7d32', '#43a047', '#8d6e63', '#fb8c00', '#e53935', '#6d4c41', '#bdbdbd'];
}

function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
}
function fmtHours(m: number): string {
  if (m < 60) return `${Math.round(m)}m`;
  return `${(m / 60).toFixed(1)}h`;
}
function fmtRange(a: number | null, b: number | null): string {
  if (!a || !b) return '--';
  const fa = new Date(a), fb = new Date(b);
  return `${fa.getHours().toString().padStart(2, '0')}:${fa.getMinutes().toString().padStart(2, '0')} — ${fb.getHours().toString().padStart(2, '0')}:${fb.getMinutes().toString().padStart(2, '0')}`;
}
function formatDayHeader(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d.getTime())) return dateStr;
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return `${month}月${day}日 ${weekday}`;
}
function actLabel(a: string): string {
  const m: Record<string, string> = { coding: '开发', browsing: '浏览', chatting: '沟通', designing: '设计', reading_docs: '阅读', debugging: '调试', meeting: '会议', idle: '空闲', entertainment: '娱乐', unknown: '其他' };
  return m[a] || a;
}
function tagColor(a: string): string {
  const m: Record<string, string> = { coding: '#4caf50', browsing: '#ff9800', chatting: '#e91e63', designing: '#9c27b0', reading_docs: '#2196f3', debugging: '#ffc107', meeting: '#673ab7', entertainment: '#ff5722', idle: '#9e9e9e', unknown: '#9e9e9e' };
  return m[a] || '#9e9e9e';
}
