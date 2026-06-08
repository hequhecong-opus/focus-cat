import React, { useState, useEffect } from 'react';
import { SetupPage } from './pages/SetupPage';
import { DashboardPage } from './pages/DashboardPage';
import { SettingsPage } from './pages/SettingsPage';
import './styles/global.css';

type Page = 'setup' | 'dashboard' | 'settings';

export function App() {
  const [currentPage, setCurrentPage] = useState<Page>('dashboard');

  useEffect(() => {
    window.focusCatApi.onNavigate((page) => {
      setCurrentPage(page as Page);
    });
  }, []);

  const renderPage = () => {
    switch (currentPage) {
      case 'setup':
        return <SetupPage onComplete={() => setCurrentPage('dashboard')} />;
      case 'settings':
        return <SettingsPage onBack={() => setCurrentPage('dashboard')} />;
      case 'dashboard':
      default:
        return <DashboardPage onSettings={() => setCurrentPage('settings')} />;
    }
  };

  return (
    <div className="app-container">
      {renderPage()}
    </div>
  );
}
