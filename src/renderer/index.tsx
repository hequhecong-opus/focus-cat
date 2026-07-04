import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

// 主题：跟随系统深色/亮色
function applyTheme(isDark: boolean) {
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
}

// 主题初始化 + 监听。放进 useEffect 以便在 dev 热重载时正确清理 listener，
// 避免 onThemeChange 重复挂载累积。
function ThemeBootstrap() {
  useEffect(() => {
    window.agentDispatcherApi.getTheme().then(applyTheme).catch((e) => {
      console.warn('[theme] getTheme failed:', e);
    });
    const off = window.agentDispatcherApi.onThemeChange((isDark: boolean) => applyTheme(isDark));
    return () => { off(); };
  }, []);
  return null;
}

const container = document.getElementById('root');
if (container) {
  const root = createRoot(container);
  root.render(
    <>
      <ThemeBootstrap />
      <App />
    </>
  );
}
