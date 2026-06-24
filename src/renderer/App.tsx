import React, { useState, useEffect } from 'react';
import { FocusPanelPage } from './pages/FocusPanelPage';
import { ReviewPage } from './pages/ReviewPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import './styles/global.css';

type Page = 'setup' | 'focus' | 'review' | 'settings';
type ReviewTabHint = 'overview' | 'timeline' | 'heatmap' | 'agent-tasks' | undefined;

// G-02 fix: 侧边栏图标统一为 emoji 系（之前 ◉ ◫ ⚙ 字符 + 🐱 emoji 三种系统并存），
// 选 emoji 是因为 brand 已经是 🐱，主区跟随保持视觉风格一致。
const MAIN_NAV: Array<{ id: Page; icon: string; label: string }> = [
  { id: 'focus', icon: '🎯', label: '当下' },
  { id: 'review', icon: '📊', label: '回顾' },
];

const BOTTOM_NAV: Array<{ id: Page; icon: string; label: string }> = [
  { id: 'settings', icon: '⚙️', label: '设置' },
];

export function App() {
  const [currentPage, setCurrentPage] = useState<Page>('focus');
  // G-04 fix: 从 deep-link / tray menu 传入的 review 子 tab，由 App 状态保留并下传给 ReviewPage。
  const [reviewTabHint, setReviewTabHint] = useState<ReviewTabHint>(undefined);

  useEffect(() => {
    window.focusCatApi.onNavigate((page) => {
      // Map legacy page names to new structure
      // G-04 fix: agent-tasks deep-link 现在跳到 review 并提示其默认 tab。
      const pageMap: Record<string, Page> = {
        'dashboard': 'focus',
        'focus': 'focus',
        'day-planning': 'focus',
        'review': 'review',
        'agent-tasks': 'review',
        'settings': 'settings',
        'setup': 'setup',
      };
      const target = pageMap[page] || 'focus';
      setCurrentPage(target);
      if (page === 'agent-tasks') {
        setReviewTabHint('agent-tasks');
      } else if (page === 'review') {
        setReviewTabHint('overview');
      }
    });
  }, []);

  if (currentPage === 'setup') {
    return (
      <div className="setup-container">
        <SetupPage onComplete={() => setCurrentPage('focus')} />
      </div>
    );
  }

  return (
    <div className="app-layout">
      <aside className="sidebar">
        <div className="sidebar-top-drag" />
        <div className="sidebar-brand">
          <span className="brand-emoji">🐱</span>
          <span className="brand-name">专注喵</span>
        </div>
        <nav className="sidebar-nav">
          {MAIN_NAV.map(item => (
            <button
              key={item.id}
              className={`nav-item ${currentPage === item.id ? 'nav-item-active' : ''}`}
              onClick={() => setCurrentPage(item.id)}
            >
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {BOTTOM_NAV.map(item => (
            <button
              key={item.id}
              className={`nav-item ${currentPage === item.id ? 'nav-item-active' : ''}`}
              onClick={() => setCurrentPage(item.id)}
            >
              <span className="nav-icon">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
            </button>
          ))}
        </div>
      </aside>
      <main className="main-content">
        <div className="main-top-drag" />
        {currentPage === 'focus' && <FocusPanelPage />}
        {currentPage === 'review' && <ReviewPage initialTab={reviewTabHint} />}
        {currentPage === 'settings' && <SettingsPage onBack={() => setCurrentPage('focus')} />}
      </main>
    </div>
  );
}
