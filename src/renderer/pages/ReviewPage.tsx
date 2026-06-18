import React, { useState } from 'react';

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

export function ReviewPage() {
  const [activeTab, setActiveTab] = useState<ReviewTab>('overview');

  return (
    <div>
      <h1 className="page-title">工作回顾</h1>
      <p className="page-subtitle">看看今天做了什么，找到可以改进的地方</p>

      <div className="review-tabs">
        {TABS.map(tab => (
          <button
            key={tab.id}
            className={`review-tab ${activeTab === tab.id ? 'review-tab-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="review-content">
        {activeTab === 'overview' && <TodayPage />}
        {activeTab === 'timeline' && <TimelinePage />}
        {activeTab === 'heatmap' && <HeatmapPage />}
        {activeTab === 'agent-tasks' && <AgentTaskPage />}
      </div>
    </div>
  );
}
