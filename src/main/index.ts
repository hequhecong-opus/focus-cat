import { app, BrowserWindow, Tray, Menu, nativeImage, Notification, screen, globalShortcut } from 'electron';
import path from 'path';
import { Collector } from './collector';
import { ReportScheduler } from './report-scheduler';
import { FridayBridge } from './friday-bridge';
import { registerIpcHandlers } from './ipc-handlers';
import { getApiKey } from './ai-service';
import { getDatabase, closeDatabase } from './database';
import { CatAlert, FlowState } from '../shared/types';

// 忽略 stdout/stderr 管道断开错误（Swift Helper 退出时触发）
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return;
  throw err;
});
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return;
  throw err;
});

let tray: Tray | null = null;
let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let notchWindow: BrowserWindow | null = null;
let notchExpandTimer: ReturnType<typeof setTimeout> | null = null;
let collector: Collector | null = null;
let reportScheduler: ReportScheduler | null = null;
let currentPage: string = 'dashboard';

// 猫咪状态图标（用 emoji 文字替代图片资源）
const CAT_ICONS: Record<FlowState, string> = {
  idle: '😺',
  warming_up: '😼',
  in_flow: '😸',
  distracted: '🙀',
  recovering: '😿',
};

app.whenReady().then(async () => {
  // 初始化数据库
  getDatabase();

  // 初始化 FridayBridge
  const fridayPassword = process.env.FRIDAY_SERVER_PASSWORD || '';
  const fridayServerUrl = 'http://localhost:8090';
  const fridayEnabled = process.env.FRIDAY_BRIDGE_ENABLED !== 'false';

  let fridayBridge: FridayBridge | undefined;
  if (fridayEnabled && fridayPassword) {
    fridayBridge = new FridayBridge({
      serverUrl: fridayServerUrl,
      password: fridayPassword,
      enabled: fridayEnabled,
    });
    console.log('[FridayBridge] Initialized');
  } else {
    console.log('[FridayBridge] Disabled or no password configured');
  }

  // 初始化采集器
  collector = new Collector(fridayBridge);
  reportScheduler = new ReportScheduler();

  // 注册 IPC
  registerIpcHandlers(collector, reportScheduler);

  // 创建系统托盘
  createTray();

  // 启动采集
  await collector.start();

  // 创建 notch 常驻窗口（灵动岛猫咪）
  createNotchWindow();

  // 设置猫咪提示处理
  collector.setAlertHandler((alert) => {
    showCatNotification(alert);
    updateTrayIcon(collector!.getFlowMachine().getState());
  });

  // 监听心流状态变化更新图标
  collector.getFlowMachine().on('stateChange', (change: { currentState: FlowState }) => {
    updateTrayIcon(change.currentState);
  });

  // 注入 AgentTask 监控器到日报调度器
  reportScheduler.setTaskMonitor(collector.getTaskMonitor());

  // 注入 ReportScheduler 到 Collector（转发 idle 信号）
  collector.setReportScheduler(reportScheduler);

  // 启动日报调度
  reportScheduler.start((date) => {
    showNotification('日报已更新 📊', `${date} 的工作日报已更新喵~`);
  });

  // 检查是否需要引导设置
  const apiKey = await getApiKey();
  if (!apiKey) {
    createMainWindow('setup');
  }

  // 注册全局快捷键 ⌘+Shift+F: 唤起/隐藏 Notch 快捷面板
  globalShortcut.register('CommandOrControl+Shift+F', () => {
    if (notchWindow && !notchWindow.isDestroyed()) {
      notchWindow.webContents.executeJavaScript(`
        (function() {
          const island = document.getElementById('island');
          if (island && island.dataset.state === 'panel') {
            collapse();
          } else {
            showPanel();
          }
        })()
      `).catch(() => {});
    }
  });
});

function createTray(): void {
  // 使用 16x16 的空白图作为基础，通过 title 显示 emoji
  const iconPath = path.join(__dirname, '..', '..', 'resources', 'icons', 'tray-icon.png');
  let trayIcon: Electron.NativeImage;

  try {
    trayIcon = nativeImage.createFromPath(iconPath);
    if (trayIcon.isEmpty()) {
      trayIcon = createDefaultTrayIcon();
    }
  } catch {
    trayIcon = createDefaultTrayIcon();
  }

  tray = new Tray(trayIcon.resize({ width: 18, height: 18 }));
  tray.setTitle(' 😺');
  tray.setToolTip('专注喵 - 你的效率陪伴猫');

  updateTrayMenu();

  tray.on('click', () => {
    if (mainWindow && mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      createMainWindow('dashboard');
    }
  });
}

function createDefaultTrayIcon(): Electron.NativeImage {
  // 创建一个 18x18 的空白 tray icon
  return nativeImage.createFromBuffer(
    Buffer.alloc(18 * 18 * 4, 0),
    { width: 18, height: 18 }
  );
}

function updateTrayIcon(state: FlowState): void {
  if (!tray) return;
  tray.setTitle(` ${CAT_ICONS[state]}`);

  const stateLabels: Record<FlowState, string> = {
    idle: '空闲中',
    warming_up: '正在热身...',
    in_flow: '心流中 🎯',
    distracted: '被打断了',
    recovering: '恢复中...',
  };
  tray.setToolTip(`专注喵 - ${stateLabels[state]}`);
  updateTrayMenu();
}

function updateTrayMenu(): void {
  if (!tray || !collector) return;

  const flowState = collector.getFlowMachine().getState();
  const stateLabels: Record<FlowState, string> = {
    idle: '😺 空闲中',
    warming_up: '😼 正在热身',
    in_flow: '😸 心流中',
    distracted: '🙀 被打断了',
    recovering: '😿 恢复中',
  };

  const contextMenu = Menu.buildFromTemplate([
    { label: `状态：${stateLabels[flowState]}`, enabled: false },
    { type: 'separator' },
    {
      label: '📊 查看日报',
      click: () => createMainWindow('dashboard'),
    },
    {
      label: '⚙️ 设置',
      click: () => createMainWindow('settings'),
    },
    {
      label: '📝 立即生成日报',
      click: async () => {
        if (reportScheduler) {
          await reportScheduler.generateTodayReport();
          showNotification('日报生成完成', '点击查看今日工作日报喵~');
        }
      },
    },
    { type: 'separator' },
    {
      label: '🔇 让猫咪安静',
      type: 'checkbox',
      checked: false,
      click: (menuItem) => {
        collector?.getAdvisor().setEnabled(!menuItem.checked);
      },
    },
    { type: 'separator' },
    {
      label: '退出专注喵',
      click: () => {
        collector?.stop();
        reportScheduler?.stop();
        closeDatabase();
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
}

function createMainWindow(page: string): void {
  currentPage = page;

  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('navigate', page);
    return;
  }

  const { width: screenWidth, height: screenHeight } = screen.getPrimaryDisplay().workAreaSize;
  const windowWidth = 1200;
  const windowHeight = 800;

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: Math.round((screenWidth - windowWidth) / 2),
    y: Math.round((screenHeight - windowHeight) / 2),
    frame: true,
    titleBarStyle: 'hiddenInset',
    resizable: true,
    minWidth: 900,
    minHeight: 600,
    skipTaskbar: false,
    alwaysOnTop: false,
    transparent: false,
    backgroundColor: '#ffffff',
    title: '专注喵',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'renderer', 'index.html'));
  }

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.send('navigate', page);
  });

  mainWindow.on('blur', () => {
    // setup 页面不在失焦时隐藏，避免引导流程被打断
    if (currentPage === 'setup') return;
    if (mainWindow && !mainWindow.webContents.isDevToolsOpened()) {
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function showCatNotification(alert: CatAlert): void {
  // Level 2+ 且 overlay 模式开启时，使用 notch 灵动岛扩展（优先）或透明悬浮窗（fallback）
  if (alert.level >= 2 && collector?.getOverlayNotificationEnabled()) {
    // 优先使用 notch 灵动岛
    if (notchWindow && !notchWindow.isDestroyed()) {
      expandNotchWithAlert(alert);
      return;
    }
    // fallback: 旧版 overlay
    showOverlayNotification(alert);
    return;
  }

  // Level 1 或 overlay 关闭时，使用系统通知
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title: `专注喵 ${alert.emoji}`,
    body: alert.message,
    silent: alert.level <= 2,
    timeoutType: alert.level <= 2 ? 'default' : 'never',
  });
  notification.show();
}

/** 沉浸式猫咪 Overlay：透明 BrowserWindow 悬浮动画 */
function showOverlayNotification(alert: CatAlert): void {
  // 如果已有 overlay 在显示，先销毁
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
    overlayWindow = null;
  }

  const display = screen.getPrimaryDisplay();
  const { width: screenWidth } = display.workAreaSize;
  const overlayWidth = 380;
  const overlayHeight = 120;

  overlayWindow = new BrowserWindow({
    width: overlayWidth,
    height: overlayHeight,
    x: screenWidth - overlayWidth - 20,
    y: 60,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 点击穿透（macOS）
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });

  const htmlContent = buildOverlayHtml(alert);
  overlayWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`);

  // 5 秒后自动关闭
  setTimeout(() => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.destroy();
      overlayWindow = null;
    }
  }, 5000);
}

/** 构建 Overlay HTML 内容（内联 CSS 动画） */
function buildOverlayHtml(alert: CatAlert): string {
  const levelColors: Record<number, string> = {
    1: 'rgba(76, 175, 80, 0.9)',
    2: 'rgba(255, 152, 0, 0.9)',
    3: 'rgba(244, 67, 54, 0.9)',
    4: 'rgba(156, 39, 176, 0.9)',
  };
  const bgColor = levelColors[alert.level] || levelColors[2];

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  .overlay-card {
    position: absolute; top: 10px; right: 10px;
    width: 360px; padding: 16px 20px;
    background: ${bgColor}; border-radius: 16px;
    color: white; display: flex; align-items: center; gap: 12px;
    animation: slideIn 0.4s ease-out, fadeOut 0.8s ease-in 4s forwards;
    backdrop-filter: blur(10px);
    box-shadow: 0 4px 20px rgba(0,0,0,0.15);
  }
  .cat-emoji { font-size: 36px; flex-shrink: 0; animation: bounce 0.6s ease-in-out 0.4s; }
  .message { font-size: 14px; line-height: 1.4; font-weight: 500; }
  @keyframes slideIn { from { transform: translateX(100%); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
  @keyframes fadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes bounce { 0%,100% { transform: scale(1); } 50% { transform: scale(1.2); } }
</style>
</head>
<body>
  <div class="overlay-card">
    <span class="cat-emoji">${alert.emoji}</span>
    <span class="message">${alert.message}</span>
  </div>
</body>
</html>`;
}

// ============================================
// Notch 灵动岛常驻窗口
// ============================================

/** 获取 notch 区域尺寸（逻辑像素） */
function getNotchDimensions(): { x: number; y: number; width: number; height: number; hasNotch: boolean } {
  const display = screen.getPrimaryDisplay();
  const { width: fullWidth } = display.size;

  // workArea.y = 菜单栏高度（不含 Dock），即 notch 区域高度
  const menuBarHeight = display.workArea.y;

  // 判断是否有 notch：
  // - notch Mac 菜单栏高度在各种缩放下约 24-38pt
  // - 非 notch Mac 通常为 22-25pt（但某些缩放下也可能接近 24）
  // - 最可靠方式：M1/M2 Pro 以上内建显示器 + 菜单栏高度 > 0 即视为有 notch
  const hasNotch = menuBarHeight >= 24;

  // notch 宽度：窗口取最大展开宽度（20%），内部 CSS 控制 idle/expanded 切换
  const notchWidth = hasNotch ? Math.round(fullWidth * 0.20) : 200;
  // notch 高度 = 菜单栏高度（notch 和菜单栏等高）
  const notchHeight = hasNotch ? menuBarHeight : 32;

  // 居中
  const x = Math.round((fullWidth - notchWidth) / 2);

  return { x, y: 0, width: notchWidth, height: notchHeight, hasNotch };
}

/** 创建 notch 常驻窗口（app 启动时调用，singleton） */
function createNotchWindow(): void {
  if (notchWindow && !notchWindow.isDestroyed()) {
    return; // singleton
  }

  const { x, y, width, height, hasNotch } = getNotchDimensions();
  // 窗口常驻高度 = notch + 扩展区域（始终预留空间，扩展时用 CSS 动画填充）
  const windowHeight = height + 120;

  console.log(`[NotchWindow] Creating: x=${x}, y=${y}, w=${width}, h=${windowHeight}, hasNotch=${hasNotch}`);

  notchWindow = new BrowserWindow({
    x,
    y,
    width,
    height: windowHeight,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: false,
    hasShadow: false,
    roundedCorners: false,
    type: 'panel',
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // 最高窗口层级，覆盖菜单栏/notch 区域
  notchWindow.setAlwaysOnTop(true, 'screen-saver', 1);

  // 强制定位到屏幕绝对顶部
  notchWindow.setBounds({ x, y: 0, width, height: windowHeight });

  // 所有工作区可见
  notchWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

  // 点击穿透
  notchWindow.setIgnoreMouseEvents(true, { forward: true });

  // 加载静默态 HTML
  const idleHtml = buildNotchIdleHtml(width, height, windowHeight);
  notchWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(idleHtml)}`);

  notchWindow.on('closed', () => {
    notchWindow = null;
  });
}

/** 静默态 HTML：多状态灵动岛 — idle / focus / alert / panel，通过 JS API 切换 */
function buildNotchIdleHtml(width: number, notchHeight: number, windowHeight: number): string {
  const expandedHeight = windowHeight;
  const idleWidth = Math.round(width * 0.48);
  const expandedWidth = Math.round(width * 0.95);
  const idleRadius = Math.round(notchHeight * 0.44);
  const expandedRadius = Math.round(expandedHeight * 0.18);
  const catSize = Math.min(Math.round(notchHeight * 0.58), 20);
  const ringSize = Math.round(notchHeight * 0.72);

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8">
<style>
:root {
  --brand: #6EE7B7;
  --brand-dim: rgba(110,231,183,0.4);
  --brand-glow: rgba(110,231,183,0.6);
  --ring-green: #34D399;
  --ring-bg: rgba(255,255,255,0.08);
  --text-primary: rgba(255,255,255,0.92);
  --text-dim: rgba(255,255,255,0.45);
  --text-mono: 'SF Mono', 'Menlo', 'Monaco', monospace;
  --font-system: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', system-ui, sans-serif;
  --ease-spring: cubic-bezier(0.175, 0.885, 0.32, 1.275);
  --ease-spring-out: cubic-bezier(0.6, -0.15, 0.735, 0.045);
  --idle-w: ${idleWidth}px;
  --idle-h: ${notchHeight}px;
  --expanded-w: ${expandedWidth}px;
  --expanded-h: ${expandedHeight}px;
  --idle-r: ${idleRadius}px;
  --expanded-r: ${expandedRadius}px;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body {
  width: ${width}px;
  height: ${windowHeight}px;
  background: transparent !important;
  overflow: hidden;
  -webkit-app-region: no-drag;
  font-family: var(--font-system);
}

/* ===== ISLAND CONTAINER ===== */
.island {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: var(--idle-w);
  height: var(--idle-h);
  background: #000000;
  border-radius: 0 0 var(--idle-r) var(--idle-r);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  transition:
    width 0.5s var(--ease-spring),
    height 0.5s var(--ease-spring),
    border-radius 0.5s var(--ease-spring);
  will-change: width, height;
}
.island.state-expanded {
  width: var(--expanded-w);
  height: var(--expanded-h);
  border-radius: 0 0 var(--expanded-r) var(--expanded-r);
}
.island.state-focus {
  width: calc(var(--idle-w) + 28px);
}
.island.collapsing {
  transition:
    width 0.4s var(--ease-spring-out),
    height 0.4s var(--ease-spring-out),
    border-radius 0.4s var(--ease-spring-out);
}

/* ===== CSS CAT CHARACTER ===== */
.cat {
  position: relative;
  width: ${catSize}px;
  height: ${catSize}px;
  display: flex;
  align-items: center;
  justify-content: center;
  animation: catBreathe 3s ease-in-out infinite;
  transition: transform 0.4s var(--ease-spring), opacity 0.3s;
  flex-shrink: 0;
}
.cat-head {
  position: relative;
  width: ${Math.round(catSize * 0.7)}px;
  height: ${Math.round(catSize * 0.55)}px;
  background: var(--brand);
  border-radius: 50% 50% 45% 45%;
  box-shadow: 0 0 ${Math.round(catSize * 0.3)}px var(--brand-dim);
}
/* Ears */
.cat-ear {
  position: absolute;
  top: -${Math.round(catSize * 0.2)}px;
  width: 0; height: 0;
  border-left: ${Math.round(catSize * 0.12)}px solid transparent;
  border-right: ${Math.round(catSize * 0.12)}px solid transparent;
  border-bottom: ${Math.round(catSize * 0.22)}px solid var(--brand);
  transition: transform 0.35s var(--ease-spring);
}
.cat-ear.left { left: ${Math.round(catSize * 0.04)}px; transform: rotate(-8deg); }
.cat-ear.right { right: ${Math.round(catSize * 0.04)}px; transform: rotate(8deg); }
.cat.alert .cat-ear.left { transform: rotate(-18deg) translateY(-2px); }
.cat.alert .cat-ear.right { transform: rotate(18deg) translateY(-2px); }
/* Eyes */
.cat-eyes {
  position: absolute;
  top: 45%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  gap: ${Math.round(catSize * 0.14)}px;
}
.cat-eye {
  width: ${Math.max(Math.round(catSize * 0.1), 2)}px;
  height: ${Math.max(Math.round(catSize * 0.1), 2)}px;
  background: #000;
  border-radius: 50%;
  animation: catBlink 4s ease-in-out infinite;
}
.cat-eye:nth-child(2) { animation-delay: 0.1s; }
/* Nose */
.cat-nose {
  position: absolute;
  bottom: ${Math.round(catSize * 0.1)}px;
  left: 50%;
  transform: translateX(-50%);
  width: 0; height: 0;
  border-left: ${Math.max(Math.round(catSize * 0.04), 1)}px solid transparent;
  border-right: ${Math.max(Math.round(catSize * 0.04), 1)}px solid transparent;
  border-top: ${Math.max(Math.round(catSize * 0.05), 2)}px solid #065F46;
}
/* Cat states */
.cat.sleepy .cat-eye {
  height: ${Math.max(Math.round(catSize * 0.03), 1)}px;
  animation: none;
}
.cat.happy .cat-head {
  box-shadow: 0 0 ${Math.round(catSize * 0.5)}px var(--brand-glow);
}

/* ===== IDLE LAYER ===== */
.layer-idle {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  opacity: 1;
  transition: opacity 0.15s ease-out;
  position: absolute;
  inset: 0;
}
.idle-stats {
  font-family: var(--text-mono);
  font-size: 9px;
  color: var(--text-dim);
  letter-spacing: 0.3px;
  white-space: nowrap;
  text-shadow: 0 0 6px var(--brand-dim);
}

/* ===== FOCUS LAYER ===== */
.layer-focus {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.3s ease-out 0.15s;
  position: absolute;
  inset: 0;
  padding: 0 10px;
}
.focus-ring-wrap {
  position: relative;
  width: ${ringSize}px;
  height: ${ringSize}px;
  flex-shrink: 0;
}
.focus-ring-svg {
  width: 100%;
  height: 100%;
  transform: rotate(-90deg);
}
.focus-ring-bg {
  fill: none;
  stroke: var(--ring-bg);
  stroke-width: 2.5;
}
.focus-ring-progress {
  fill: none;
  stroke: var(--ring-green);
  stroke-width: 2.5;
  stroke-linecap: round;
  transition: stroke-dashoffset 1s linear;
  filter: drop-shadow(0 0 3px var(--brand-glow));
}
.focus-timer {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--text-mono);
  font-size: ${Math.max(Math.round(ringSize * 0.3), 8)}px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.5px;
}
.focus-cat-wrap {
  display: flex;
  align-items: center;
}

/* ===== EXPANDED ALERT LAYER ===== */
.layer-alert {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 20px;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-4px);
  transition: opacity 0.3s ease-out 0.2s, transform 0.3s ease-out 0.2s;
  position: absolute;
  inset: 0;
  justify-content: center;
}
.alert-emoji {
  font-size: 24px;
  flex-shrink: 0;
  animation: alertPop 0.4s var(--ease-spring) 0.3s both;
}
.alert-content {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.alert-message {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.alert-bar {
  width: 100%;
  height: 2px;
  background: var(--ring-bg);
  border-radius: 1px;
  margin-top: 4px;
  overflow: hidden;
}
.alert-bar-fill {
  height: 100%;
  border-radius: 1px;
  background: var(--brand);
  transition: width 8s linear;
  width: 100%;
}
/* Alert level color accents */
.island.level-1 .alert-emoji { filter: none; }
.island.level-2 .alert-bar-fill { background: #FBBF24; }
.island.level-3 .alert-bar-fill { background: #F87171; }
.island.level-4 .alert-bar-fill { background: #C084FC; }
.island.level-2 .alert-message { text-shadow: 0 0 8px rgba(251,191,36,0.2); }
.island.level-3 .alert-message { text-shadow: 0 0 8px rgba(248,113,113,0.2); }
.island.level-4 .alert-message { text-shadow: 0 0 8px rgba(192,132,252,0.3); }

/* ===== EXPANDED PANEL LAYER ===== */
.layer-panel {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 0 16px;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-4px);
  transition: opacity 0.3s ease-out 0.2s, transform 0.3s ease-out 0.2s;
  position: absolute;
  inset: 0;
}
.panel-btn {
  padding: 5px 12px;
  border-radius: 14px;
  border: 1px solid rgba(255,255,255,0.12);
  background: rgba(255,255,255,0.06);
  color: var(--text-primary);
  font-size: 11px;
  font-weight: 500;
  font-family: var(--font-system);
  cursor: pointer;
  transition: background 0.2s, border-color 0.2s, transform 0.15s;
  white-space: nowrap;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
.panel-btn:hover {
  background: rgba(255,255,255,0.12);
  border-color: rgba(255,255,255,0.2);
  transform: scale(1.04);
}
.panel-btn.primary {
  background: rgba(110,231,183,0.15);
  border-color: rgba(110,231,183,0.3);
  color: var(--brand);
}
.panel-btn.primary:hover {
  background: rgba(110,231,183,0.25);
}
.panel-info {
  font-family: var(--text-mono);
  font-size: 10px;
  color: var(--text-dim);
  padding: 5px 10px;
}

/* ===== STATE VISIBILITY SWITCHING ===== */
.island[data-state="idle"] .layer-idle { opacity: 1; pointer-events: auto; }
.island[data-state="idle"] .layer-focus,
.island[data-state="idle"] .layer-alert,
.island[data-state="idle"] .layer-panel { opacity: 0; pointer-events: none; }

.island[data-state="focus"] .layer-focus { opacity: 1; pointer-events: auto; }
.island[data-state="focus"] .layer-idle,
.island[data-state="focus"] .layer-alert,
.island[data-state="focus"] .layer-panel { opacity: 0; pointer-events: none; }

.island[data-state="alert"] .layer-alert { opacity: 1; pointer-events: auto; transform: translateY(0); }
.island[data-state="alert"] .layer-idle,
.island[data-state="alert"] .layer-focus,
.island[data-state="alert"] .layer-panel { opacity: 0; pointer-events: none; }

.island[data-state="panel"] .layer-panel { opacity: 1; pointer-events: auto; transform: translateY(0); }
.island[data-state="panel"] .layer-idle,
.island[data-state="panel"] .layer-focus,
.island[data-state="panel"] .layer-alert { opacity: 0; pointer-events: none; }

/* ===== ANIMATIONS ===== */
@keyframes catBreathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.03); }
}
@keyframes catBlink {
  0%, 90%, 100% { transform: scaleY(1); }
  95% { transform: scaleY(0.1); }
}
@keyframes alertPop {
  0% { transform: scale(0.5); opacity: 0; }
  100% { transform: scale(1); opacity: 1; }
}
</style>
</head>
<body>
<div class="island" id="island" data-state="idle">

  <!-- IDLE LAYER -->
  <div class="layer-idle">
    <div class="cat" id="catIdle">
      <div class="cat-head">
        <div class="cat-ear left"></div>
        <div class="cat-ear right"></div>
        <div class="cat-eyes">
          <div class="cat-eye"></div>
          <div class="cat-eye"></div>
        </div>
        <div class="cat-nose"></div>
      </div>
    </div>
    <span class="idle-stats" id="idleStats"></span>
  </div>

  <!-- FOCUS LAYER -->
  <div class="layer-focus">
    <div class="focus-cat-wrap">
      <div class="cat alert" id="catFocus">
        <div class="cat-head">
          <div class="cat-ear left"></div>
          <div class="cat-ear right"></div>
          <div class="cat-eyes">
            <div class="cat-eye"></div>
            <div class="cat-eye"></div>
          </div>
          <div class="cat-nose"></div>
        </div>
      </div>
    </div>
    <div class="focus-ring-wrap">
      <svg class="focus-ring-svg" viewBox="0 0 36 36">
        <circle class="focus-ring-bg" cx="18" cy="18" r="15.5"/>
        <circle class="focus-ring-progress" id="focusRing" cx="18" cy="18" r="15.5"
          stroke-dasharray="97.389" stroke-dashoffset="0"/>
      </svg>
      <div class="focus-timer" id="focusTimer">25:00</div>
    </div>
  </div>

  <!-- ALERT LAYER -->
  <div class="layer-alert">
    <span class="alert-emoji" id="alertEmoji"></span>
    <div class="alert-content">
      <span class="alert-message" id="alertMsg"></span>
      <div class="alert-bar"><div class="alert-bar-fill" id="alertBar"></div></div>
    </div>
  </div>

  <!-- PANEL LAYER -->
  <div class="layer-panel">
    <button class="panel-btn primary" id="btnFocus">开始专注</button>
    <button class="panel-btn" id="btnRest">休息</button>
    <span class="panel-info" id="panelStats">今日: 0h 0m</span>
  </div>

</div>
<script>
(function() {
  'use strict';

  const island = document.getElementById('island');
  const CIRCUMFERENCE = 2 * Math.PI * 15.5; // matches r=15.5
  let currentState = 'idle';
  let previousBaseState = 'idle'; // state to return to after alert/panel

  function setIslandState(state) {
    island.classList.remove('state-expanded', 'state-focus', 'collapsing');
    island.className = island.className.replace(/level-\\d/g, '').trim();

    if (state === 'alert' || state === 'panel') {
      island.classList.add('state-expanded');
    } else if (state === 'focus') {
      island.classList.add('state-focus');
    }
    island.setAttribute('data-state', state);
    currentState = state;
  }

  // ---- Public API ----

  window.setCatState = function(catState) {
    // catState: 'idle' | 'focus' | 'alert' | 'happy' | 'sleepy'
    const cats = document.querySelectorAll('.cat');
    cats.forEach(function(cat) {
      cat.classList.remove('alert', 'happy', 'sleepy');
      if (catState === 'focus' || catState === 'alert') cat.classList.add('alert');
      else if (catState === 'happy') cat.classList.add('happy');
      else if (catState === 'sleepy') cat.classList.add('sleepy');
    });
  };

  window.updateFocusTimer = function(remaining, total, elapsedToday) {
    if (currentState !== 'focus' && currentState !== 'alert' && currentState !== 'panel') {
      setIslandState('focus');
      previousBaseState = 'focus';
    } else if (currentState === 'focus') {
      // already in focus, just update
    }

    // Update timer display
    var mins = Math.floor(remaining / 60);
    var secs = remaining % 60;
    document.getElementById('focusTimer').textContent =
      String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');

    // Update ring progress
    var progress = total > 0 ? (total - remaining) / total : 0;
    var offset = CIRCUMFERENCE * (1 - progress);
    document.getElementById('focusRing').style.strokeDashoffset = offset.toFixed(2);

    // Update stats on idle layer too
    if (elapsedToday) {
      document.getElementById('idleStats').textContent = elapsedToday;
      document.getElementById('panelStats').textContent = '今日: ' + elapsedToday;
    }

    // Set cat to alert ears during focus
    window.setCatState('focus');
  };

  window.showAlert = function(emoji, message, level) {
    level = level || 2;
    // Store current base state to return to
    if (currentState === 'idle' || currentState === 'focus') {
      previousBaseState = currentState;
    }

    document.getElementById('alertEmoji').textContent = emoji;
    document.getElementById('alertMsg').textContent = message;

    // Reset and set alert bar animation
    var bar = document.getElementById('alertBar');
    bar.style.transition = 'none';
    bar.style.width = '100%';
    void bar.offsetWidth; // force reflow
    bar.style.transition = 'width 8s linear';

    // Set level class for color accent
    island.className = island.className.replace(/level-\\d/g, '').trim();
    island.classList.add('level-' + level);

    setIslandState('alert');

    // Start countdown bar
    requestAnimationFrame(function() {
      bar.style.width = '0%';
    });
  };

  // Backward-compatible: expand() maps to showAlert()
  window.expand = function(emoji, message) {
    window.showAlert(emoji, message, 2);
  };

  window.showPanel = function() {
    if (currentState === 'idle' || currentState === 'focus') {
      previousBaseState = currentState;
    }
    setIslandState('panel');
  };

  window.collapse = function() {
    // Animate collapse
    island.classList.add('collapsing');
    island.classList.remove('state-expanded');

    // Brief delay then restore base state
    setTimeout(function() {
      island.classList.remove('collapsing');
      setIslandState(previousBaseState);
    }, 450);
  };

  window.updateStats = function(focusTime) {
    document.getElementById('idleStats').textContent = focusTime;
    document.getElementById('panelStats').textContent = '今日: ' + focusTime;
  };

  // Initialize
  document.getElementById('focusRing').style.strokeDasharray = CIRCUMFERENCE.toFixed(2);
  document.getElementById('focusRing').style.strokeDashoffset = '0';
})();
</script>
</body>
</html>`;
}

/** 提醒态：通过 JS 注入切换 CSS class，实现 Dynamic Island 弹性膨胀 */
function expandNotchWithAlert(alert: CatAlert): void {
  if (!notchWindow || notchWindow.isDestroyed()) {
    createNotchWindow();
    setTimeout(() => expandNotchWithAlert(alert), 300);
    return;
  }

  // 清除之前的回缩定时器
  if (notchExpandTimer) {
    clearTimeout(notchExpandTimer);
    notchExpandTimer = null;
  }

  // 通过 executeJavaScript 切换到扩展态（无 loadURL，无白闪）
  const escapedMsg = alert.message.replace(/'/g, "\\'").replace(/\n/g, ' ');
  const escapedEmoji = alert.emoji.replace(/'/g, "\\'");
  notchWindow.webContents.executeJavaScript(
    `showAlert('${escapedEmoji}', '${escapedMsg}', ${alert.level})`
  ).catch(() => {});

  // 8 秒后回缩
  notchExpandTimer = setTimeout(() => {
    collapseNotchToIdle();
  }, 8000);
}

/** 回缩到静默态：通过 JS 注入切换 CSS class */
function collapseNotchToIdle(): void {
  if (!notchWindow || notchWindow.isDestroyed()) return;
  notchWindow.webContents.executeJavaScript(`collapse()`).catch(() => {});
}

function showNotification(title: string, body: string): void {
  if (!Notification.isSupported()) return;
  new Notification({ title, body, silent: true }).show();
}

// 防止多实例
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      mainWindow.show();
    }
  });
}

// macOS: 点击 Dock 图标时显示窗口
app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  } else if (app.isReady()) {
    createMainWindow('dashboard');
  }
});

// 显示 Dock 图标
app.dock?.show();

// [DEBUG] SIGUSR2 触发 Overlay 测试（现在测试 notch 灵动岛扩展）
process.on('SIGUSR2', () => {
  console.log('[DEBUG] SIGUSR2 received, triggering notch expand test');
  const testAlert: CatAlert = {
    level: 2,
    message: '你已经连续工作 45 分钟了喵~ 站起来活动一下吧！',
    emoji: '🐱',
    timestamp: Date.now(),
  };
  expandNotchWithAlert(testAlert);
});

app.on('window-all-closed', () => {
  // MenuBar 应用不在所有窗口关闭时退出
});

app.on('before-quit', () => {
  globalShortcut.unregisterAll();
  collector?.stop();
  reportScheduler?.stop();
  closeDatabase();
  if (notchWindow && !notchWindow.isDestroyed()) {
    notchWindow.destroy();
    notchWindow = null;
  }
});
