import React, { useState, useEffect } from 'react';
import { FocusPanelPage } from './pages/FocusPanelPage';
import { ReviewPage } from './pages/ReviewPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';
import './styles/global.css';

type Page = 'setup' | 'focus' | 'review' | 'settings';

const MAIN_NAV: Array<{ id: Page; icon: string; label: string }> = [
  { id: 'focus', icon: '◉', label: '当下' },
  { id: 'review', icon: '◫', label: '回顾' },
];

const BOTTOM_NAV: Array<{ id: Page; icon: string; label: string }> = [
  { id: 'settings', icon: '⚙', label: '设置' },
];

export function App() {
  const [currentPage, setCurrentPage] = useState<Page>('focus');

  useEffect(() => {
    window.focusCatApi.onNavigate((page) => {
      // Map legacy page names to new structure
      const pageMap: Record<string, Page> = {
        'dashboard': 'focus',
        'focus': 'focus',
        'day-planning': 'focus',
        'review': 'review',
        'agent-tasks': 'focus',
        'settings': 'settings',
        'setup': 'setup',
      };
      setCurrentPage(pageMap[page] || 'focus');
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
        {currentPage === 'review' && <ReviewPage />}
        {currentPage === 'settings' && <SettingsPage onBack={() => setCurrentPage('focus')} />}
      </main>
    </div>
  );
}
