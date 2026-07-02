import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FridayMonitorSnapshot, FridaySkillItem, FridaySnapshotNotifyItem, FridaySnapshotErrorItem } from '../../shared/types';

/**
 * FridayMonitorPage — friday 后台面板
 *
 * 六大维度卡片：Health / Skill / Notify / Memory / Perf / Error
 * 数据来源：主进程 IPC `friday-monitor:snapshot`（backing `getFridayMonitorSnapshot()`）。
 *
 * 刷新策略：
 *  - 加载时立即拉一次
 *  - 每 30s setInterval 自动刷新
 *  - "立即刷新"按钮手动触发
 *  - 面板隐藏时（document.hidden）不额外触发
 */
export function FridayMonitorPage() {
  const [snapshot, setSnapshot] = useState<FridayMonitorSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => { return () => { mountedRef.current = false; }; }, []);

  const refresh = useCallback(async () => {
    const api = window.focusCatApi;
    if (!api?.getFridayMonitorSnapshot) {
      setErr('IPC 未就绪：请重启 focus-cat 使新增 handler 生效');
      setLoading(false);
      return;
    }
    if (!mountedRef.current) return;
    setRefreshing(true);
    setErr(null);
    try {
      const s = await api.getFridayMonitorSnapshot();
      if (!mountedRef.current) return;
      setSnapshot(s);
    } catch (e) {
      if (!mountedRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refresh();
    }, 30_000);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <div>
      <h1 className="page-title">Friday 后台面板</h1>
      <p className="page-subtitle">
        六大维度只读观测 · 每 30 秒自动刷新
        {snapshot && (
          <span style={{ marginLeft: 12, opacity: 0.6 }}>
            数据时间：{formatDateTime(snapshot.generatedAt)}
          </span>
        )}
      </p>

      <div style={{ display: 'flex', gap: 8, margin: '12px 0 20px' }}>
        <button
          className="btn btn-small btn-secondary"
          onClick={refresh}
          disabled={refreshing}
        >
          {refreshing ? '刷新中…' : '立即刷新'}
        </button>
      </div>

      {err && (
        <p className="setting-message" style={{ color: 'var(--fc-danger, #f44336)' }}>
          加载失败：{err}
        </p>
      )}

      {loading && !snapshot && <p className="notif-empty">加载中…</p>}

      {snapshot && (
        <div className="friday-monitor-grid">
          <HealthCard snap={snapshot} />
          <SkillCard snap={snapshot} />
          <NotifyCard snap={snapshot} />
          <MemoryCard snap={snapshot} />
          <PerfCard snap={snapshot} />
          <ErrorCard snap={snapshot} />
        </div>
      )}
    </div>
  );
}

// ===== 单张卡片：Health =====
function HealthCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const h = snap.health;
  const alive = h.pid != null && h.portListening;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Health · 存活性</span>
        <StatusDot ok={alive} label={alive ? 'RUNNING' : 'DOWN'} />
      </div>
      <div className="friday-kv">
        <KV k="PID" v={h.pid != null ? String(h.pid) : '—'} />
        <KV k=":8090 端口" v={h.portListening ? 'LISTEN' : '—'} />
        <KV k="启动时长" v={h.uptimeText || '—'} />
        <KV k="最近日志" v={h.lastLogAgoSec != null ? `${h.lastLogAgoSec}s 前` : '—'} />
      </div>
      {h.error && <div className="friday-err">{h.error}</div>}
    </div>
  );
}

// ===== 单张卡片：Skill =====
function SkillCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const s = snap.skill;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Skill · 能力载荷</span>
        <StatusDot ok={s.ok} label={`${s.count} 个`} />
      </div>
      <div className="friday-skill-list">
        {s.items.length === 0 && <div className="friday-empty">无 skill</div>}
        {s.items.map((it: FridaySkillItem) => (
          <div key={it.name} className="friday-skill-row">
            <span className="friday-skill-name">{it.name}</span>
            <span className="friday-skill-meta">
              {it.priority != null ? `p${it.priority}` : ''}
              {it.cooldownSec != null ? ` · ${it.cooldownSec}s cd` : ''}
              {it.todayTriggerCount > 0 ? ` · 今 ×${it.todayTriggerCount}` : ''}
            </span>
            {it.triggerEvents.length > 0 && (
              <div className="friday-skill-triggers">
                {it.triggerEvents.slice(0, 3).map((t) => (
                  <span key={t} className="friday-tag">{t}</span>
                ))}
                {it.triggerEvents.length > 3 && (
                  <span className="friday-tag friday-tag-more">+{it.triggerEvents.length - 3}</span>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {s.error && <div className="friday-err">{s.error}</div>}
    </div>
  );
}

// ===== 单张卡片：Notification =====
function NotifyCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const n = snap.notify;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Notification · 对外产出</span>
        <StatusDot ok={n.ok} label={`今 ${n.todayTotal}`} />
      </div>
      <div className="friday-kv">
        <KV k="今日总数" v={String(n.todayTotal)} />
        <KV
          k="按 level"
          v={
            ['1', '2', '3', '4']
              .map((lv) => `L${lv}:${n.byLevel[lv] || 0}`)
              .join(' · ')
          }
        />
        <KV
          k="按 channel"
          v={
            Object.keys(n.byChannel).length
              ? Object.entries(n.byChannel).map(([k, v]) => `${k}:${v}`).join(' · ')
              : '—'
          }
        />
      </div>
      <div className="friday-subhead">最近 20 条</div>
      <div className="friday-notif-list">
        {n.recent.length === 0 && <div className="friday-empty">暂无通知</div>}
        {n.recent.map((r: FridaySnapshotNotifyItem) => (
          <div key={r.id} className="friday-notif-row">
            <span className={`friday-lv friday-lv-${r.level}`}>L{r.level}</span>
            <span className="friday-notif-time">{formatTime(r.received_at)}</span>
            <span className="friday-notif-body">
              {r.title ? <b>{r.title}：</b> : null}{r.bodyPreview}
            </span>
          </div>
        ))}
      </div>
      {n.error && <div className="friday-err">{n.error}</div>}
    </div>
  );
}

// ===== 单张卡片：Memory =====
function MemoryCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const m = snap.memory;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Memory · 记忆增长</span>
        <StatusDot ok={m.ok} label={`${m.totalMB} MB`} />
      </div>
      <div className="friday-kv">
        <KV k="目录总大小" v={`${m.totalMB} MB`} />
        <KV k="activity-log 今日" v={`${m.activityLogTodayLines} 行`} />
        <KV k="历史 notes" v={`${m.historicalNotesCount} 份`} />
        <KV k="context-store" v={`${m.contextStoreItems} 项`} />
      </div>
      {m.activityLogTodayFile && (
        <div className="friday-hint" title={m.activityLogTodayFile}>
          {m.activityLogTodayFile.replace(/^.*\/([^/]+)$/, '$1')}
        </div>
      )}
      {m.error && <div className="friday-err">{m.error}</div>}
    </div>
  );
}

// ===== 单张卡片：Performance =====
function PerfCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const p = snap.perf;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Performance · VLM 端点</span>
        <StatusDot ok={p.ok && p.samples > 0} label={`n=${p.samples}`} />
      </div>
      <div className="friday-kv">
        <KV k="来源" v={p.source} />
        <KV k="样本数" v={String(p.samples)} />
        <KV k="p50" v={p.p50Ms != null ? `${p.p50Ms} ms` : '—'} />
        <KV k="p90" v={p.p90Ms != null ? `${p.p90Ms} ms` : '—'} />
        <KV k="成功率" v={p.successRate != null ? `${Math.round(p.successRate * 100)}%` : '—'} />
      </div>
      {p.note && <div className="friday-hint">{p.note}</div>}
      {p.error && <div className="friday-err">{p.error}</div>}
    </div>
  );
}

// ===== 单张卡片：Error =====
function ErrorCard({ snap }: { snap: FridayMonitorSnapshot }) {
  const e = snap.errors;
  const bad = e.recentErrorCount > 0;
  return (
    <div className="card friday-card">
      <div className="friday-card-head">
        <span className="friday-card-title">Error · 异常观测</span>
        <StatusDot ok={!bad} label={`${e.recentErrorCount} 条`} />
      </div>
      <div className="friday-kv">
        <KV k="窗口日志行" v={String(e.windowLines)} />
        <KV k="命中 error" v={String(e.recentErrorCount)} />
      </div>
      <div className="friday-subhead">最近 2 条</div>
      <div className="friday-err-list">
        {e.recent.length === 0 && <div className="friday-empty">近期无 error</div>}
        {e.recent.map((it: FridaySnapshotErrorItem, i: number) => (
          <div key={i} className="friday-err-row">
            {it.timestamp && <span className="friday-err-ts">[{it.timestamp}]</span>}
            <span className="friday-err-line">{it.line}</span>
          </div>
        ))}
      </div>
      {e.error && <div className="friday-err">{e.error}</div>}
    </div>
  );
}

// ===== 通用小组件 =====
function KV({ k, v }: { k: string; v: string }) {
  return (
    <div className="friday-kv-row">
      <span className="friday-kv-k">{k}</span>
      <span className="friday-kv-v">{v}</span>
    </div>
  );
}

function StatusDot({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`friday-dot ${ok ? 'friday-dot-ok' : 'friday-dot-bad'}`}>
      <span className="friday-dot-glyph" />
      {label}
    </span>
  );
}

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
