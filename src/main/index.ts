import { app, BrowserWindow, Tray, Menu, nativeImage, Notification, screen } from 'electron';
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

  // 启动日报调度
  reportScheduler.start((date) => {
    showNotification('日报已更新 📊', `${date} 的工作日报已更新喵~`);
  });

  // 检查是否需要引导设置
  const apiKey = await getApiKey();
  if (!apiKey) {
    createMainWindow('setup');
  }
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
  if (!Notification.isSupported()) return;

  const notification = new Notification({
    title: `专注喵 ${alert.emoji}`,
    body: alert.message,
    silent: alert.level <= 2,
    timeoutType: alert.level <= 2 ? 'default' : 'never',
  });

  notification.show();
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

app.on('window-all-closed', () => {
  // MenuBar 应用不在所有窗口关闭时退出
});

app.on('before-quit', () => {
  collector?.stop();
  reportScheduler?.stop();
  closeDatabase();
});
