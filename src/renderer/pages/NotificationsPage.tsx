import React, { useState, useEffect, useCallback, useRef } from 'react';
import { NotificationRecord } from '../../shared/types';

/**
 * 通知历史页（Friday 灵动岛通知持久化）
 * - 列表（最新在上）：emoji + level 色条 + title/body + 相对时间
 * - 未读角标 + 全部已读 + 清空
 * - 点击卡片标记已读
 * 设计见 artifacts/design.md §6
 */
export function NotificationsPage() {
  const [items, setItems] = useState<NotificationRecord[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  // P1 修复：用户反馈（操作失败提示）+ mounted 守卫。
  const [notice, setNotice] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    return () => { mountedRef.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    const api = window.agentDispatcherApi;
    if (!api?.listNotifications) return;
    try {
      const [list, count] = await Promise.all([
        api.listNotifications({ limit: 200, onlyUnread: filter === 'unread' }),
        api.getUnreadNotificationCount ? api.getUnreadNotificationCount() : Promise.resolve(0),
      ]);
      if (!mountedRef.current) return;
      setItems(list);
      setUnread(count);
    } catch (e) {
      console.warn('[NotificationsPage] refresh failed:', e);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    setLoading(true);
    refresh();
  }, [refresh]);

  // 监听主进程未读刷新推送（新通知到达立即刷新）
  useEffect(() => {
    const off = window.agentDispatcherApi?.onUnreadUpdated?.((_count: number) => {
      refresh();
    });
    return () => { off?.(); };
  }, [refresh]);

  const handleMarkRead = async (id: number) => {
    try {
      await window.agentDispatcherApi?.markNotificationRead?.(id);
      refresh();
    } catch (e) {
      console.warn('[NotificationsPage] markRead failed:', e);
      setNotice('标记已读失败');
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await window.agentDispatcherApi?.markAllNotificationsRead?.();
      refresh();
    } catch (e) {
      console.warn('[NotificationsPage] markAllRead failed:', e);
      setNotice('全部已读失败');
    }
  };

  const handleClear = async () => {
    if (!confirm('清空所有通知历史？此操作不可撤销。')) return;
    try {
      await window.agentDispatcherApi?.clearNotifications?.(false);
      refresh();
    } catch (e) {
      console.warn('[NotificationsPage] clear failed:', e);
      setNotice('清空失败');
    }
  };

  return (
    <div>
      <h1 className="page-title">通知中心</h1>
      <p className="page-subtitle">
        friday 推送的历史通知{unread > 0 ? ` · ${unread} 条未读` : ''}
      </p>

      {notice && (
        <p className="setting-message" style={{ color: 'var(--fc-danger, #f44336)' }}>{notice}</p>
      )}

      <div className="notif-toolbar">
        <div className="notif-tabs">
          <button
            className={`review-tab ${filter === 'all' ? 'review-tab-active' : ''}`}
            onClick={() => setFilter('all')}
          >
            全部
          </button>
          <button
            className={`review-tab ${filter === 'unread' ? 'review-tab-active' : ''}`}
            onClick={() => setFilter('unread')}
          >
            未读{unread > 0 ? ` (${unread > 99 ? '99+' : unread})` : ''}
          </button>
        </div>
        <div className="notif-actions">
          <button
            className="btn btn-small btn-secondary"
            onClick={handleMarkAllRead}
            disabled={unread === 0}
          >
            全部已读
          </button>
          <button
            className="btn btn-small btn-danger"
            onClick={handleClear}
            disabled={items.length === 0}
          >
            清空
          </button>
        </div>
      </div>

      <div className="notif-list">
        {loading && <p className="notif-empty">加载中…</p>}
        {!loading && items.length === 0 && (
          <p className="notif-empty">
            {filter === 'unread' ? '没有未读通知喵~' : '还没有通知喵~'}
          </p>
        )}
        {!loading && items.map(n => (
          <NotificationCard key={n.id} record={n} onMarkRead={handleMarkRead} />
        ))}
      </div>
    </div>
  );
}

function NotificationCard({
  record,
  onMarkRead,
}: {
  record: NotificationRecord;
  onMarkRead: (id: number) => void;
}) {
  const isUnread = record.read_at === null;
  return (
    <div
      className={`notif-card notif-level-${record.level} ${isUnread ? 'notif-unread' : ''}`}
      onClick={() => (isUnread ? onMarkRead(record.id) : undefined)}
      role="button"
      tabIndex={isUnread ? 0 : -1}
    >
      <div className="notif-card-bar" />
      <div className="notif-card-body">
        <div className="notif-card-head">
          {record.source === 'friday' ? null : <span className="notif-emoji">{record.emoji}</span>}
          <span className="notif-title">
            {record.title || record.body.slice(0, 30)}
          </span>
          {isUnread && <span className="notif-unread-dot" aria-label="未读" />}
        </div>
        <div className="notif-text">
          {record.title ? record.body : record.body}
        </div>
        <div className="notif-meta">
          <span className="notif-time">{relativeTime(record.received_at)}</span>
          <span className="notif-channel">
            {record.channel === 'spirit' ? '灵宠' : '灵动岛'} · Lv{record.level}
          </span>
          {record.display_count > 1 && (
            <span className="notif-display-count">显示 {record.display_count} 次</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** 相对时间："刚刚" / "3 分钟前" / "2 小时前" / "MM-DD" */
function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day} 天前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}
