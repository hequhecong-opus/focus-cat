import React, { useState, useEffect } from 'react';
import { TodayPage } from './pages/TodayPage';
import { TimelinePage } from './pages/TimelinePage';
import { HeatmapPage } from './pages/HeatmapPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import './styles/global.css';

type Page = 'setup' | 'today' | 'timeline' | 'heatmap' | 'settings';

const NAV_ITEMS: Array<{ id: Page; icon: string; label: string }> = [
  { id: 'today', icon: '📋', label: '今日工作' },
  { id: 'timeline', icon: '🕐', label: '工作时间线' },
  { id: 'heatmap', icon: '🔥', label: '时段热力图' },
  { id: 'settings', icon: '⚙️', label: '设置' },
];

export function App() {
  const [currentPage, setCurrentPage] = useState<Page>('today');

  useEffect(() => {
    window.focusCatApi.onNavigate((page) => {
      setCurrentPage(page as Page);
    });
  }, []);

  if (currentPage === 'setup') {
    return (
      <div className="app-container">
        <SetupPage onComplete={() => setCurrentPage('today')} />
      </div>
    );
  }

  return (
    <div className="app-layout">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-emoji">🐱</span>
          <span className="brand-name">专注喵</span>
        </div>
        <nav className="sidebar-nav">
          {NAV_ITEMS.map(item => (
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
      </aside>
      <main className="main-content">
        {currentPage === 'today' && <TodayPage />}
        {currentPage === 'timeline' && <TimelinePage />}
        {currentPage === 'heatmap' && <HeatmapPage />}
        {currentPage === 'settings' && <SettingsPage onBack={() => setCurrentPage('today')} />}
      </main>
    </div>
  );
}
