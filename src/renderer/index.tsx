import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

// 主题：跟随系统深色/亮色
function applyTheme(isDark: boolean) {
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
}

// 初始化主题
(window as any).focusCatApi?.getTheme?.().then((isDark: boolean) => {
  applyTheme(isDark);
});

// 监听主题变化
(window as any).focusCatApi?.onThemeChange?.((isDark: boolean) => {
  applyTheme(isDark);
});

const container = document.getElementById('root');
if (container) {
  const root = createRoot(container);
  root.render(<App />);
}
