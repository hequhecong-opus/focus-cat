import React, { useState, useEffect, useRef } from 'react';

type ReviewTab = 'overview' | 'timeline' | 'heatmap' | 'agent-tasks';

const TABS: Array<{ id: ReviewTab; label: string }> = [
  { id: 'overview', label: '今日概览' },
  { id: 'timeline', label: '时间线' },
  { id: 'heatmap', label: '热力图' },
  { id: 'agent-tasks', label: 'Agent 任务' },
];

// 延迟导入避免循环依赖
import { TodayPage } from './TodayPage';
import { TimelinePage } from './TimelinePage';
import { HeatmapPage } from './HeatmapPage';
import { AgentTaskPage } from './AgentTaskPage';

interface ReviewPageProps {
  initialTab?: ReviewTab;
}

const STORAGE_KEY = 'focuscat:review:lastTab';

export function ReviewPage({ initialTab }: ReviewPageProps = {}) {
  // REV-TAB-02 fix: 持久化 tab 状态（sessionStorage），且优先响应外部 deep-link hint。
  const [activeTab, setActiveTab] = useState<ReviewTab>(() => {
    if (initialTab) return initialTab;
    try {
      const cached = sessionStorage.getItem(STORAGE_KEY) as ReviewTab | null;
      if (cached && TABS.some(t => t.id === cached)) return cached;
    } catch { /* ignore */ }
    return 'overview';
  });

  // 外部传入 initialTab 改变时同步切换（如从 tray menu 重新打开）
  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  // 持久化
  useEffect(() => {
    try { sessionStorage.setItem(STORAGE_KEY, activeTab); } catch { /* ignore */ }
  }, [activeTab]);

  // REV-TAB-01 fix: 给 tablist 加键盘左右箭头切换
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const idx = TABS.findIndex(t => t.id === activeTab);
    if (idx < 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = (idx + 1) % TABS.length;
      setActiveTab(TABS[next].id);
      tabRefs.current[next]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prev = (idx - 1 + TABS.length) % TABS.length;
      setActiveTab(TABS[prev].id);
      tabRefs.current[prev]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveTab(TABS[0].id);
      tabRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveTab(TABS[TABS.length - 1].id);
      tabRefs.current[TABS.length - 1]?.focus();
    }
  };

  return (
    <div>
      <h1 className="page-title">工作回顾</h1>
      <p className="page-subtitle">看看今天做了什么，找到可以改进的地方</p>

      <div className="review-tabs" role="tablist" aria-label="回顾分类">
        {TABS.map((tab, i) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={el => { tabRefs.current[i] = el; }}
              role="tab"
              id={`review-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`review-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className={`review-tab ${selected ? 'review-tab-active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={onKeyDown}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div
        className="review-content"
        role="tabpanel"
        id={`review-panel-${activeTab}`}
        aria-labelledby={`review-tab-${activeTab}`}
      >
        {activeTab === 'overview' && <TodayPage />}
        {activeTab === 'timeline' && <TimelinePage />}
        {activeTab === 'heatmap' && <HeatmapPage />}
        {activeTab === 'agent-tasks' && <AgentTaskPage />}
      </div>
    </div>
  );
}
