import { app, BrowserWindow, Tray, Menu, nativeImage, screen, globalShortcut, ipcMain, nativeTheme, dialog } from 'electron';
import path from 'path';
import fs from 'fs';
import { Collector } from './collector';
import { ReportScheduler } from './report-scheduler';
import { FridayBridge } from './friday-bridge';
import { createFridayNotifyServer } from './friday-notify-server';
import { registerIpcHandlers, stopFocusSession } from './ipc-handlers';
import { getApiKey } from './ai-service';
import { getDatabase, closeDatabase, insertFridayNotification, listFridayNotifications, getUnreadNotificationCount, markNotificationsRead, clearNotifications, NotificationRecord } from './database';
import type { NotifyRequestContext, NotifyHandleResult } from './friday-notify-server';
import { CatAlert, FlowState } from '../shared/types';
import { PetLevel, PetSpec, getPetSpec, isValidPetLevel, DEFAULT_PET_LEVEL } from '../shared/pet-spec';
import { getSpiritPetSpec } from '../shared/spirit-pet-spec';
import { classifyCatAlert, NotificationCategory } from '../shared/notification-spec';
import { loadSpiritPetScripts, loadGLTFLoaderBundle, loadSpiritModelData, buildSpiritPetInlineJS, getSpiritPetDuration } from './spirit-pet-system';
import { loadThemePreference, saveThemePreference, isValidPreference } from './theme-store';
import type { ThemePreference } from '../shared/types';
import { listTodayAgentTasks } from './agent-task-index';

// 忽略 stdout/stderr 管道断开错误（Swift Helper 退出时触发）
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return;
  console.error('[stream] stdout error:', err);
});
process.stderr.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') return;
  console.error('[stream] stderr error:', err);
});

let tray: Tray | null = null;
let mainWindow: BrowserWindow | null = null;
let notchWindow: BrowserWindow | null = null;
let notchExpandTimer: ReturnType<typeof setTimeout> | null = null;
let notchAlertQueue: CatAlert[] = [];
let agentTasksRefreshTimer: ReturnType<typeof setInterval> | null = null;
let collector: Collector | null = null;
let reportScheduler: ReportScheduler | null = null;
let currentPage: string = 'dashboard';
let fridayNotifyServer: ReturnType<typeof createFridayNotifyServer> | null = null;
let isQuitting = false;
let setPetLevelRecreateTimer: ReturnType<typeof setTimeout> | null = null;

// ============================================================
// 灵宠等级（Pet Level）—— 1=仓鼠 / 2=猫(默认) / 3=狮子 / 4=飞龙
// 持久化到 userData/pet-level.json，跨 app 重启保持
// ============================================================
let currentPetLevel: PetLevel = DEFAULT_PET_LEVEL;

function getPetLevelFile(): string {
  return path.join(app.getPath('userData'), 'pet-level.json');
}

function loadPetLevel(): PetLevel {
  try {
    const raw = fs.readFileSync(getPetLevelFile(), 'utf-8');
    const parsed = JSON.parse(raw);
    if (isValidPetLevel(parsed.level)) return parsed.level as PetLevel;
  } catch {
    /* 首次运行/文件不存在/解析失败，回落默认 */
  }
  return DEFAULT_PET_LEVEL;
}

function savePetLevel(level: PetLevel): void {
  try {
    fs.writeFileSync(
      getPetLevelFile(),
      JSON.stringify({ level, savedAt: Date.now() }, null, 2),
      'utf-8'
    );
  } catch (err) {
    console.error('[PetLevel] save failed:', err);
  }
}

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

  // 在创建任何 BrowserWindow 之前，先把持久化的主题偏好应用到 nativeTheme，
  // 这样 createMainWindow 里的 backgroundColor / nativeTheme.shouldUseDarkColors 就是终态，
  // 避免"先亮后暗"的首屏闪烁。
  const savedThemePref = loadThemePreference();
  applyThemePreferenceToNativeTheme(savedThemePref);
  console.log(`[Theme] loaded preference: ${savedThemePref} → nativeTheme.themeSource=${nativeTheme.themeSource}, isDark=${nativeTheme.shouldUseDarkColors}`);

  // 读取持久化的灵宠等级（首次启动 = DEFAULT_PET_LEVEL = 2 cat 向后兼容）
  currentPetLevel = loadPetLevel();
  console.log(`[PetLevel] loaded: Lv${currentPetLevel} (${getPetSpec(currentPetLevel).displayName})`);

  // 初始化 FridayBridge
  const fridayServerUrl = 'http://localhost:8090';
  const fridayEnabled = process.env.FRIDAY_BRIDGE_ENABLED !== 'false';

  let fridayBridge: FridayBridge | undefined;
  if (fridayEnabled) {
    fridayBridge = new FridayBridge({
      serverUrl: fridayServerUrl,
      enabled: fridayEnabled,
    });
    console.log('[FridayBridge] Initialized');
  } else {
    console.log('[FridayBridge] Disabled');
  }

  // 初始化采集器
  collector = new Collector(fridayBridge);
  reportScheduler = new ReportScheduler();

  // 注册 IPC
  registerIpcHandlers(collector, reportScheduler);

  // Debug IPC：在设置页可一键触发灵动岛桌面灵宠通知（仅 dev 包注册，避免生产可触发）
  if (!app.isPackaged) {
    ipcMain.handle('debug:trigger-notch-alert', (_e, payload?: { level?: number; emoji?: string; message?: string }) => {
      const presets: Record<number, { emoji: string; message: string }> = {
        1: { emoji: '📊', message: '日报已生成，点击托盘查看' },
        2: { emoji: '🐱', message: '你已经连续工作 45 分钟了喵~ 站起来活动一下吧！' },
        3: { emoji: '🙀', message: '专注度急剧下降！要不要去倒杯水休息一下？' },
        4: { emoji: '😾', message: '已连续疲劳工作 2 小时！必须休息了喵！' },
      };
      const level = (payload?.level ?? 2) as 1 | 2 | 3 | 4;
      const preset = presets[level] || presets[2];
      expandNotchWithAlert({
        level,
        emoji: payload?.emoji || preset.emoji,
        message: payload?.message || preset.message,
        timestamp: Date.now(),
      });
      return { ok: true };
    });

    ipcMain.handle('debug:trigger-notch-burst', () => {
      expandNotchWithAlert({ level: 1, emoji: '📊', message: '第 1 条：日报已生成', timestamp: Date.now() });
      expandNotchWithAlert({ level: 2, emoji: '🐱', message: '第 2 条：休息一下吧', timestamp: Date.now() });
      expandNotchWithAlert({ level: 3, emoji: '🙀', message: '第 3 条：专注度下降', timestamp: Date.now() });
      return { ok: true, queued: 3 };
    });

    // Debug IPC：一键触发灵宠变身（测试用）
    ipcMain.handle('debug:trigger-spirit-pet', () => {
      triggerSpiritPet({ level: 3, emoji: '🐱', message: '灵宠变身测试', timestamp: Date.now() });
      return { ok: true, level: currentPetLevel };
    });
  }

  // ========== 灵宠等级 IPC ==========
  ipcMain.handle('pet:get-level', () => {
    return { level: currentPetLevel, spec: getPetSpec(currentPetLevel) };
  });

  ipcMain.handle('pet:set-level', (_e, payload?: { level?: number }) => {
    const newLevel = payload?.level;
    if (!isValidPetLevel(newLevel)) {
      return { ok: false, error: 'invalid level: ' + String(newLevel) };
    }
    setPetLevel(newLevel);
    return { ok: true, level: newLevel };
  });

  ipcMain.handle('pet:list-all', () => {
    // 列出所有 4 档（用于 SettingsPage 渲染选择 UI）
    return [1, 2, 3, 4].map(lv => {
      const s = getPetSpec(lv as PetLevel);
      return {
        level: s.level,
        name: s.name,
        displayName: s.displayName,
        emoji: s.emoji,
        smashType: s.signature.smashType,
        totalMs: s.timeline.crouch + s.timeline.fall + s.timeline.smash + s.timeline.shatter + s.timeline.bubble + s.timeline.return,
      };
    });
  });

  // ========== 灵宠变身 IPC ==========
  ipcMain.handle('pet:trigger-spirit', () => {
    triggerSpiritPet({ level: 3, emoji: '🐱', message: '灵宠召唤', timestamp: Date.now() });
    return { ok: true, level: currentPetLevel, spiritName: getSpiritPetSpec(currentPetLevel).spiritName };
  });

  // ========== Friday 通知历史 / 未读 IPC ==========
  ipcMain.handle('notifications:list', (_e, opts?: { limit?: number; offset?: number; onlyUnread?: boolean }) => {
    return listFridayNotifications(opts ?? {});
  });
  ipcMain.handle('notifications:unread-count', () => {
    return getUnreadNotificationCount();
  });
  ipcMain.handle('notifications:mark-read', (_e, payload?: { id?: number; all?: boolean }) => {
    const updated = markNotificationsRead(payload ?? {});
    if (updated > 0) notifyRendererUnreadUpdated();
    return { updated };
  });
  ipcMain.handle('notifications:clear', (_e, payload?: { onlyRead?: boolean }) => {
    const deleted = clearNotifications(payload ?? {});
    notifyRendererUnreadUpdated();
    return { deleted };
  });

  // 创建系统托盘
  createTray();

  // 启动采集
  await collector.start();

  // 创建 notch 常驻窗口（灵动岛猫咪）
  createNotchWindow();

  // Friday 反向通知通道：让星期五能调用专注喵灵动岛/灵宠通知（localhost 无鉴权）
  fridayNotifyServer = createFridayNotifyServer({
    port: parseInt(process.env.FRIDAY_CAT_NOTIFY_PORT || '8091', 10),
    onNotify: handleFridayNotification,
    onError: (err) => console.error('[FridayNotifyServer] listen/runtime error:', err.message),
    // Friday 主动补屏 gate（v2）：granted 后用此 screenshotService 立即截屏 + VLM
    screenshotService: collector!.getScreenshotService(),
    // Gate 2 人工审批：modal 对话框，强制 default-deny（defaultId/cancelId=1=拒绝）
    // 20s 超时由 friday-notify-server 的 Promise.race 兜底为 timeout（→ 408）
    requestApproval: async (reason: string, hint?: string) => {
      const result = await dialog.showMessageBox({
        type: 'question',
        title: 'Friday 申请截屏',
        message: reason,
        detail: hint || 'friday 希望立即截屏以补充上下文（你随时可以拒绝）',
        buttons: ['允许', '拒绝'],
        defaultId: 1,
        cancelId: 1,
      });
      return result.response === 0 ? 'granted' : 'denied';
    },
  });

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

  // 全局快捷键已暂时禁用（与系统/其他应用快捷键冲突）
  // globalShortcut.register('CommandOrControl+Shift+F', () => {
  //   if (notchWindow && !notchWindow.isDestroyed()) {
  //     notchWindow.webContents.executeJavaScript(`
  //       (function() {
  //         const island = document.getElementById('island');
  //         if (island && island.dataset.state === 'panel') {
  //           collapse();
  //         } else {
  //           showPanel();
  //         }
  //       })()
  //     `).catch(() => {});
  //   }
  // });

  // ========== 灵宠等级切换全局快捷键 ==========
  // ⌘+⇧+1/2/3/4 = 切到对应等级；⌘+⇧+P = 用当前等级触发一次预览动画
  ([1, 2, 3, 4] as PetLevel[]).forEach((lv) => {
    const accel = `CommandOrControl+Shift+${lv}`;
    const ok = globalShortcut.register(accel, () => {
      console.log(`[GlobalShortcut] ${accel} → setPetLevel(${lv})`);
      setPetLevel(lv);
      // 切换后等 250ms 让 notchWindow 重建好，再触发一条预览
      setTimeout(() => {
        const spec = getPetSpec(lv);
        expandNotchWithAlert({
          level: 2,
          emoji: spec.emoji,
          message: `已切到 ${spec.displayName}（Lv${lv}）— 预览暴力动画`,
          timestamp: Date.now(),
        });
      }, 350);
    });
    if (!ok) {
      console.warn(`[GlobalShortcut] register failed: ${accel}（可能与其他 app 冲突，可在设置面板中切换）`);
    }
  });

  const okPreview = globalShortcut.register('CommandOrControl+Shift+P', () => {
    const spec = getPetSpec(currentPetLevel);
    expandNotchWithAlert({
      level: 2,
      emoji: spec.emoji,
      message: '',
      timestamp: Date.now(),
    });
  });
  if (!okPreview) {
    console.warn('[GlobalShortcut] CmdOrCtrl+Shift+P preview register failed');
  }

  // ===== 主题跟随系统：监听 nativeTheme 变化 =====
  setupThemeFollowing();
}).catch((err) => {
  // whenReady 链路任一 await 抛错（collector.start/getApiKey 等）→ 记录并退出，避免 unhandled rejection 崩进程
  console.error('[App] whenReady failed:', err);
  app.quit();
});

// ============================================
// 主题跟随系统外观
// ============================================

/**
 * 将三档偏好映射到 Electron 的 nativeTheme.themeSource。
 * - 'auto'  → 'system'（让 Electron 跟随系统外观，命中 nativeTheme.updated）
 * - 'light' → 'light'
 * - 'dark'  → 'dark'
 *
 * 设置后 nativeTheme.shouldUseDarkColors 立刻刷新，且会触发 'updated' 事件，
 * setupThemeFollowing 注册的 listener 将自动广播给所有窗口，渲染端零改动。
 */
function applyThemePreferenceToNativeTheme(pref: ThemePreference): void {
  if (pref === 'auto') {
    nativeTheme.themeSource = 'system';
  } else if (pref === 'light' || pref === 'dark') {
    nativeTheme.themeSource = pref;
  } else {
    // 防御：非法值回落 system
    nativeTheme.themeSource = 'system';
  }
}

function setupThemeFollowing(): void {
  // 广播主题到所有窗口
  function broadcastTheme(): void {
    const isDark = nativeTheme.shouldUseDarkColors;

    // 通知主窗口（通过 IPC channel）
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('theme:changed', isDark);
      // 同步更新 mainWindow 背景色防闪烁
      mainWindow.setBackgroundColor(isDark ? '#0D0D0F' : '#FFFFFF');
    }

    // 通知 notch 窗口（通过 executeJavaScript）
    if (notchWindow && !notchWindow.isDestroyed()) {
      notchWindow.webContents.executeJavaScript(
        `window.setTheme && window.setTheme(${isDark})`
      ).catch(() => {});
    }
  }

  // 初次应用
  broadcastTheme();

  // 监听系统外观变化
  nativeTheme.on('updated', () => {
    broadcastTheme();
  });

  // IPC: renderer 查询当前主题
  ipcMain.handle('theme:get', () => {
    return nativeTheme.shouldUseDarkColors;
  });

  // ===== 三档主题偏好 IPC（'light' | 'dark' | 'auto'）=====
  // 读：返回当前持久化偏好（注意：与 theme:get 不同，后者返回 isDark 布尔）
  ipcMain.handle('theme:getPreference', () => {
    return loadThemePreference();
  });

  // 写：持久化新偏好 + 应用到 nativeTheme.themeSource
  // 应用后 Electron 触发 nativeTheme.on('updated') → broadcastTheme 推 isDark 到 renderer，
  // 无需主进程主动 broadcast 一遍（避免双推）。
  ipcMain.handle('theme:setPreference', (_e, payload?: { preference?: unknown }) => {
    const pref = payload?.preference;
    if (!isValidPreference(pref)) {
      return { ok: false, error: 'invalid preference: ' + String(pref) };
    }
    saveThemePreference(pref);
    applyThemePreferenceToNativeTheme(pref);
    // 立刻广播一次，避免：当切换前后 isDark 布尔未变（例如 auto→light，但系统本来就是亮色），
    // nativeTheme 不发 'updated' 事件，导致 UI 看上去无反应。
    // 但其实 themeSource 已切换 ⇒ data-theme 不需要变，整套链路本就一致。
    // 这里仍主动 send 一次让 renderer 端拿到最新 isDark，触发任何依赖该值的副作用（如 backgroundColor）。
    const isDark = nativeTheme.shouldUseDarkColors;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('theme:changed', isDark);
      mainWindow.setBackgroundColor(isDark ? '#0D0D0F' : '#FFFFFF');
    }
    if (notchWindow && !notchWindow.isDestroyed()) {
      notchWindow.webContents.executeJavaScript(
        `window.setTheme && window.setTheme(${isDark})`
      ).catch(() => {});
    }
    return { ok: true, preference: pref, isDark };
  });
}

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
        // 只触发 app.quit，所有资源清理统一在 before-quit 做，避免双清 race
        // （collector.stop 若异步被 sync 丢弃，先 closeDatabase 会丢待写入事件）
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
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0D0D0F' : '#FFFFFF',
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
    // 初始化主题
    mainWindow?.webContents.send('theme:changed', nativeTheme.shouldUseDarkColors);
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

// ============================================
// Friday 通知：持久化 + 实时显示（叠加非替换）
// 设计见 artifacts/design.md §4
// ============================================

/**
 * 处理 friday 下发的通知：先落库（SQLite），再走原实时显示流。
 * 顺序：持久化在前（同步快、WAL），显示在后（异步动画）。
 * - insert 失败（如库损坏）catch 吞错，继续显示——持久化失败不降级实时显示。
 * - 落库返回 { id, stored } 透传给 server 写入响应体（friday 可判重）。
 */
function handleFridayNotification(
  alert: CatAlert,
  ctx: NotifyRequestContext,
): NotifyHandleResult {
  // 退出期间不再触库/显示，避免 closeDatabase 后被通知重开 DB
  if (isQuitting) return {};
  let result: NotifyHandleResult = {};
  try {
    result = insertFridayNotification(alert, {
      source: 'friday',
      ext_id: ctx.ext_id ?? null,
      title: ctx.title ?? null,
      ttl_ms: ctx.ttl_ms ?? null,
    });
    if (result.stored) {
      // 仅真正新增时推未读角标刷新（去重命中不重复推）
      notifyRendererUnreadUpdated();
    }
  } catch (e) {
    console.warn('[FridayNotify] persist failed (display continues):', e instanceof Error ? e.message : String(e));
  }

  // 实时显示流零改动（灵动岛下拉 / 灵宠飞入）
  showCatNotification(alert);
  return result;
}

/** 向主窗口渲染进程推送未读角标刷新（无需轮询） */
function notifyRendererUnreadUpdated(): void {
  try {
    const count = getUnreadNotificationCount();
    mainWindow?.webContents?.send('notifications:unread-updated', count);
  } catch {
    // mainWindow 未就绪 / 已销毁时静默忽略
  }
}

function showCatNotification(alert: CatAlert): void {
  // 通知双模式路由：按分类决定走灵动岛下拉（normal）还是灵宠飞入（spirit）
  const category: NotificationCategory = classifyCatAlert(alert);
  if (category === 'spirit') {
    // 灵宠通知：3D 猫从屏幕底部飞入中央 + 口吐气泡显示通知内容
    triggerSpiritPet(alert).catch((err) => console.error('[showCatNotification] triggerSpiritPet failed:', err));
  } else {
    // 普通通知：灵动岛下拉放大模式（此路径完全不受灵宠影响）
    expandNotchWithAlert(alert);
  }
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

/** 推送今日 agentTask 列表到 notch 抽屉（main → notch via executeJavaScript）。
 *  NotchWindow 无 preload，复用既有"主进程注入 JS"模式（与 setTheme/showAlert 一致）。
 *  INDEX.md 缺失/解析失败时 listTodayAgentTasks 已兜底返回 []，UI 走空态。 */
function pushAgentTasksToNotch(): void {
  if (!notchWindow || notchWindow.isDestroyed()) return;
  try {
    const rows = listTodayAgentTasks();
    notchWindow.webContents.executeJavaScript(
      `window.setAgentTaskList && window.setAgentTaskList(${JSON.stringify(rows)})`
    ).catch(() => {});
  } catch (err) {
    console.warn('[NotchWindow] pushAgentTasksToNotch failed:', err);
  }
}

/** 启动 agentTask 抽屉数据刷新定时器（60s 一次）— 单例，重复调用不会重叠。 */
function startAgentTasksRefreshTimer(): void {
  if (agentTasksRefreshTimer) return;
  agentTasksRefreshTimer = setInterval(() => {
    if (isQuitting) return;
    pushAgentTasksToNotch();
  }, 60 * 1000);
}

/** 创建 notch 常驻窗口（app 启动时调用，singleton）— 全屏覆盖以承载桌面灵宠 */
function createNotchWindow(): void {
  if (notchWindow && !notchWindow.isDestroyed()) {
    return; // singleton
  }

  const display = screen.getPrimaryDisplay();
  const { width: screenW, height: screenH } = display.size;
  const { x: notchX, width: notchW, height: notchH, hasNotch } = getNotchDimensions();

  console.log(`[NotchWindow] Creating fullscreen: ${screenW}x${screenH}, notch=${notchW}x${notchH}@${notchX}, hasNotch=${hasNotch}`);

  notchWindow = new BrowserWindow({
    x: 0,
    y: 0,
    width: screenW,
    height: screenH,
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

  // 全屏覆盖（含 notch 区域 y=0）
  notchWindow.setBounds({ x: 0, y: 0, width: screenW, height: screenH });

  // 所有工作区可见
  notchWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

  // 点击穿透：全屏窗口必须严格透传，否则会吃掉所有桌面点击
  notchWindow.setIgnoreMouseEvents(true, { forward: true });

  // 加载静默态 HTML（纯灵动岛：黑框 + 通知文字，无物理引擎）
  // Three.js + GSAP 在 did-finish-load 后延迟注入（灵宠变身路径需要）
  const idleHtml = buildNotchIdleHtml(notchW, notchH, screenW, screenH, notchX);
  notchWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(idleHtml)}`);

  // 捕获 notchWindow 渲染进程的 console 输出（调试用）
  notchWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const prefix = level === 2 ? '[NotchConsole:ERROR]' : level === 1 ? '[NotchConsole:WARN]' : '[NotchConsole]';
    console.log(`${prefix} ${message} (line ${line}, ${sourceId})`);

    // [IslandState] 反向通道：前端 setIslandState 推送状态变更，主进程切换 ignoreMouseEvents
    // —— 任务态 (tasks) 时让 pager 按钮可点；其他态恢复全屏透传防止吃掉桌面点击。
    // 触发路径覆盖：idle→tasks (false) / tasks→idle (true+forward) /
    //               tasks→alert (true+forward, alert 不需要点击) / alert→tasks (false, tasksHover 时回流)
    if (typeof message === 'string' && message.startsWith('[IslandState] ')) {
      const state = message.slice('[IslandState] '.length).trim();
      if (notchWindow && !notchWindow.isDestroyed()) {
        if (state === 'tasks') {
          notchWindow.setIgnoreMouseEvents(false);
        } else {
          notchWindow.setIgnoreMouseEvents(true, { forward: true });
        }
      }
    }
  });

  // 页面加载完成后：应用主题 + 注入 Three.js/GSAP（灵宠变身需要，不含 pet3D 渲染器）
  notchWindow.webContents.on('did-finish-load', () => {
    const isDark = nativeTheme.shouldUseDarkColors;
    notchWindow?.webContents.executeJavaScript(
      `window.setTheme && window.setTheme(${isDark})`
    ).catch(() => {});

    // 推送今日 agentTask 列表到 notch 抽屉（首次注入 + 启动定时刷新）
    pushAgentTasksToNotch();
    startAgentTasksRefreshTimer();

    // 延迟注入 Three.js + GSAP + GLTFLoader（不阻塞首屏渲染，灵宠变身触发前完成即可）
    const { threeScript, gsapScript } = loadSpiritPetScripts();
    const gltfBundle = loadGLTFLoaderBundle();
    if (threeScript && gsapScript) {
      notchWindow?.webContents.executeJavaScript(threeScript).then(() => {
        if (gltfBundle) {
          notchWindow?.webContents.executeJavaScript(gltfBundle).then(() => {
            return notchWindow?.webContents.executeJavaScript(
              `JSON.stringify({ hasGLTF: !!window.THREE.GLTFLoader, hasMeshopt: !!window.THREE.MeshoptDecoder })`
            );
          }).then((result) => {
            console.log('[NotchWindow] GLTFLoader status:', result);
          }).catch((err) => {
            console.error('[NotchWindow] GLTFLoader injection failed:', err);
          });
        }
      }).catch((err) => {
        console.error('[NotchWindow] Three.js injection failed:', err);
      });
      notchWindow?.webContents.executeJavaScript(gsapScript + '\nvoid 0;').catch((err) => {
        console.error('[NotchWindow] GSAP injection failed:', err);
      });
      console.log('[NotchWindow] Three.js + GSAP + GLTFLoader injected via executeJavaScript');
    }
  });

  notchWindow.on('closed', () => {
    notchWindow = null;
  });
}

/** 全屏覆盖 HTML：notch 内灵动岛（idle / focus / alert 三态） — 纯黑框通知，无物理引擎 */
function buildNotchIdleHtml(
  notchWidth: number,
  notchHeight: number,
  screenW: number,
  screenH: number,
  notchX: number,
): string {
  const idleWidth = Math.round(notchWidth * 0.48);
  const idleRadius = Math.round(notchHeight * 0.44);
  const catSize = Math.min(Math.round(notchHeight * 0.58), 20);
  const ringSize = Math.round(notchHeight * 0.72);
  const notchCenterX = notchX + notchWidth / 2;
  // alert 展开尺寸 — notch 以下至少 36px 可视区
  const alertWidth = Math.min(Math.round(screenW * 0.28), 380);
  const alertHeight = Math.round(notchHeight * 2.8);
  // 任务态 morph 目标尺寸：宽度比 alert 多 ~60px（容纳 P-N + summary + dot 横向布局），
  // 高度由 JS renderTasksPage() 按当前页实际条目数动态计算并注入 island.style --tasks-h。
  const tasksWidth = Math.min(Math.round(screenW * 0.32), 440);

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
  --idle-w: ${idleWidth}px;
  --idle-h: 20px;
  --idle-r: ${idleRadius}px;
  --notch-cx: ${notchCenterX}px;
  --notch-h: ${notchHeight}px;
  --notch-w: ${notchWidth}px;
  --alert-w: ${alertWidth}px;
  --alert-h: ${alertHeight}px;
  --tasks-w: ${tasksWidth}px;
  --tasks-h: 120px;
  /* 任务态空态尺寸：rows.length===0 时的提示胶囊（黑框 morph 到此） */
  --tasks-empty-w: 280px;
  --tasks-empty-h: 120px;
  /* iOS Dynamic Island spring 调性（capsule morph 专用） */
  --ease-island: cubic-bezier(0.32, 0.72, 0, 1);
  /* iOS dark system colors（去霓虹） */
  --ios-label: #F5F5F7;
  --ios-label-2: rgba(235,235,245,0.6);
  --ios-label-3: rgba(235,235,245,0.35);
  --ios-fill-quaternary: rgba(235,235,245,0.12);
  /* Dynamic Island 任务态 dot 系统色（dark mode） */
  --dot-success: rgba(245,245,247,0.92);     /* 暖白 */
  --dot-running: #34C759;                     /* iOS systemGreen（dark）*/
  --dot-failed:  #FF453A;                     /* iOS systemRed   （dark）*/
  --dot-default: rgba(235,235,245,0.3);       /* 中性灰           */
}
html.theme-light {
  --brand-dim: rgba(52, 211, 153, 0.5);
  --brand-glow: rgba(52, 211, 153, 0.7);
  --text-dim: rgba(255, 255, 255, 0.6);
  /* 亮色模式 drawer 系统色（去霓虹） */
  --ios-label: rgba(0,0,0,0.86);
  --ios-label-2: rgba(0,0,0,0.55);
  --ios-label-3: rgba(0,0,0,0.35);
  --ios-fill-quaternary: rgba(0,0,0,0.08);
  --dot-success: rgba(0,0,0,0.72);
  --dot-running: #28A745;     /* 亮底降饱和绿 */
  --dot-failed:  #D93B30;     /* 亮底降饱和红 */
  --dot-default: rgba(0,0,0,0.28);
}
/* light 主题下灵动岛永远黑底 (.island background: #000000)。
   通过 CSS var 作用域提升把 .island 内部 token 锁回暗主题浅色版，
   避免 html.theme-light 全局把这些 token 改成黑系后造成黑底黑字。
   --dot-running / --dot-failed 保留 light 分支的降饱和值（亮度仍够，黑底上可读）。
   --ios-fill-quaternary 控制 .tasks-count 徽章底色，黑底上须改回浅色 fill。*/
html.theme-light .island {
  --ios-label: #F5F5F7;
  --ios-label-2: rgba(235,235,245,0.6);
  --ios-label-3: rgba(235,235,245,0.35);
  --ios-fill-quaternary: rgba(235,235,245,0.12);
  --dot-success: rgba(245,245,247,0.92);
  --dot-default: rgba(235,235,245,0.3);
}
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body {
  width: ${screenW}px;
  height: ${screenH}px;
  background: transparent !important;
  overflow: hidden;
  -webkit-app-region: no-drag;
  font-family: var(--font-system);
  pointer-events: none;
}

/* ===== ISLAND CONTAINER ===== */
.island {
  position: absolute;
  top: 0;
  left: var(--notch-cx);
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
    border-radius 0.5s var(--ease-spring),
    opacity 0.3s ease-out;
  will-change: width, height, opacity;
}
.island.state-focus {
  width: calc(var(--idle-w) + 28px);
}
.island.state-alert {
  width: var(--alert-w);
  height: var(--alert-h);
  border-radius: 0 0 22px 22px;
}
.island.state-tasks {
  border-radius: 0 0 22px 22px;
}
.island.state-tasks.has-tasks {
  width: var(--tasks-w);
  height: var(--tasks-h);
}
.island.state-tasks:not(.has-tasks) {
  width: var(--tasks-empty-w);
  height: var(--tasks-empty-h);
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

/* ===== ALERT LAYER ===== */
.layer-alert {
  display: flex;
  align-items: center;
  gap: 10px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.25s ease-out;
  position: absolute;
  inset: 0;
  padding: var(--notch-h) 18px 6px;
}
.layer-alert.visible {
  opacity: 1;
}
.alert-emoji {
  font-size: 20px;
  flex-shrink: 0;
}
.alert-message {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.alert-level {
  position: absolute;
  bottom: 0;
  left: 18px;
  right: 18px;
  height: 2px;
  border-radius: 1px;
  opacity: 0.7;
}
.alert-level.level-1 { background: var(--brand); }
.alert-level.level-2 { background: #FBBF24; }
.alert-level.level-3 { background: #F87171; }
.alert-level.level-4 { background: #C084FC; }

/* ===== TASKS LAYER (hover-on-notch agentTask listing) =====
   形态：与 idle / focus / alert 同源 morph —— .island 黑框自身从 idle 尺寸膨胀到
   var(--tasks-w) × var(--tasks-h)，底圆角 22px，与 .state-alert 同一弹簧曲线。
   layer-tasks 仅承载内部 list/header 布局，不参与外框 morph。 */
.layer-tasks {
  display: flex;
  flex-direction: column;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.25s ease-out 0.05s;
  position: absolute;
  inset: 0;
  padding: calc(var(--notch-h) + 4px) 10px 10px;
  font-family: var(--font-system);
}
.tasks-header {
  padding: 0 6px 8px;
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.06em;
  color: var(--ios-label-3);
  text-transform: uppercase;
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-shrink: 0;
}
/* island 内部 token 已通过 html.theme-light .island 作用域锁回暗主题浅色版，
   原 html.theme-light .tasks-header 主题分支已无必要（默认 var(--ios-label-3) 即浅色），删除。*/
.tasks-count {
  font-family: var(--text-mono);
  font-size: 10px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 10px;
  background: var(--ios-fill-quaternary);
  color: var(--ios-label-2);
  letter-spacing: 0.04em;
  /* 内容由 "13" 扩展到 "13 项 · 8h32m"，给宽度留余地但仍受 .tasks-header 右边界约束 */
  white-space: nowrap;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tasks-list {
  list-style: none;
  margin: 0;
  padding: 2px 4px 6px;
  /* 分页改造：不再纵向滚动，改为 8 条/页 + pager 翻页；彻底隐藏滚动条 */
  overflow: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  flex: 1 1 auto;
  min-height: 0;
}
.tasks-list::-webkit-scrollbar { display: none; }
/* ===== TASKS PAGER (底部翻页 footer，rows.length<=8 时整行隐藏) ===== */
.tasks-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  height: 36px;
  padding: 0 12px;
  flex-shrink: 0;
}
.tasks-pager-btn {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: transparent;
  border: 0;
  color: var(--ios-label-2);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  font-family: var(--font-system);
  transition: background-color 0.15s ease, color 0.15s ease;
}
.tasks-pager-btn:hover {
  background: rgba(255,255,255,0.08);
  color: var(--ios-label);
}
html.theme-light .tasks-pager-btn:hover {
  background: rgba(255,255,255,0.12);
}
.tasks-pager-info {
  font-size: 11px;
  color: var(--ios-label-3);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  user-select: none;
  min-width: 32px;
  text-align: center;
  font-family: var(--text-mono);
}
/* 任务行：dot + 优先级 mono 文字 + 概要堆叠 + 尾部状态 dot 极简排版 */
.task-row {
  display: grid;
  grid-template-columns: 6px auto 1fr 6px;
  column-gap: 8px;
  align-items: center;
  padding: 9px 10px;
  min-height: 48px;
  box-sizing: border-box;
  border-radius: 10px;
  transition: background 0.18s ease;
}
.task-row + .task-row { margin-top: 1px; }
.task-row:hover { background: rgba(255, 255, 255, 0.05); }
/* .island 永远黑底，light 主题下 hover 高亮改用浅色（白系）才可见 */
html.theme-light .task-row:hover { background: rgba(255,255,255,0.06); }
/* 5×5 状态 dot —— 替代原 .task-status pill */
.task-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--dot-default);
  align-self: center;
  flex-shrink: 0;
}
.task-dot.s-success { background: var(--dot-success); }
.task-dot.s-running {
  background: var(--dot-running);
  box-shadow: 0 0 4px rgba(52,199,89,0.45);
  animation: taskDotPulse 1.6s ease-in-out infinite;
}
.task-dot.s-failed { background: var(--dot-failed); }
@keyframes taskDotPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}
/* 优先级：纤细 monospace 文字，无彩底，仅靠透明度阶梯区分等级 */
.task-prio {
  font-family: var(--text-mono);
  font-size: 10.5px;
  font-weight: 500;
  color: var(--ios-label-2);
  letter-spacing: 0.04em;
  min-width: 22px;
  text-align: left;
  text-transform: uppercase;
}
.task-prio.p-p0 { color: var(--ios-label); font-weight: 600; }
.task-prio.p-p1 { color: var(--ios-label); }
.task-prio.p-p2 { color: var(--ios-label-2); }
.task-prio.p-p3 { color: var(--ios-label-3); }
.task-body { min-width: 0; }
.task-summary {
  font-size: 12px;
  font-weight: 500;
  color: var(--ios-label);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.task-id {
  font-family: var(--text-mono);
  font-size: 9.5px;
  color: var(--ios-label-3);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* ===== T14 灵动岛任务状态高亮 =====
   - .task-summary-row：summary 与运行中 chip 同一行（chip 仅运行中渲染）
   - .task-id-row：taskId 与已完成时长同一行（duration 仅已完成渲染）
   - .task-running-chip：绿色 pulse chip，标识"运行中"+ 实时时长
   - .task-duration：mono label-2 数字，与 taskId 同行右对齐显示总时长 */
.task-summary-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.task-summary-row .task-summary {
  flex: 1 1 auto;
  min-width: 0;
}
.task-id-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  margin-top: 2px;
}
.task-id-row .task-id {
  flex: 1 1 auto;
  min-width: 0;
  margin-top: 0;
}
.task-running-chip {
  flex: 0 0 auto;
  font-family: var(--text-mono);
  font-size: 9.5px;
  font-weight: 500;
  letter-spacing: 0.03em;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(52, 199, 89, 0.18);
  color: var(--dot-running, #34C759);
  border: 1px solid rgba(52, 199, 89, 0.35);
  white-space: nowrap;
  animation: runningChipPulse 1.6s ease-in-out infinite;
}
/* light 主题下 .island 仍为黑底，复用同色即可；这里保留作用域 hook，必要时调饱和度 */
html.theme-light .task-running-chip {
  background: rgba(52, 199, 89, 0.22);
  color: #4ade80;
  border-color: rgba(74, 222, 128, 0.45);
}
.task-duration {
  flex: 0 0 auto;
  font-family: var(--text-mono);
  font-size: 9.5px;
  color: var(--ios-label-2);
  letter-spacing: 0.03em;
  white-space: nowrap;
}
@keyframes runningChipPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.62; }
}
/* 空态：rows.length===0 时显示在 layer-tasks 内（替代 tasksListBody），居中双行 */
.tasks-empty {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 8px 12px 12px;
  text-align: center;
  letter-spacing: 0.02em;
}
.tasks-empty-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--ios-label);
}
.tasks-empty-hint {
  font-size: 11px;
  margin-top: 4px;
  color: var(--ios-label-3);
}

/* ===== STATE VISIBILITY SWITCHING ===== */
.island[data-state="idle"] .layer-idle { opacity: 1; pointer-events: auto; }
.island[data-state="idle"] .layer-focus { opacity: 0; pointer-events: none; }
.island[data-state="idle"] .layer-alert { opacity: 0; pointer-events: none; }
.island[data-state="idle"] .layer-tasks { opacity: 0; pointer-events: none; }

.island[data-state="focus"] .layer-focus { opacity: 1; pointer-events: auto; }
.island[data-state="focus"] .layer-idle { opacity: 0; pointer-events: none; }
.island[data-state="focus"] .layer-alert { opacity: 0; pointer-events: none; }
.island[data-state="focus"] .layer-tasks { opacity: 0; pointer-events: none; }

.island[data-state="alert"] .layer-alert { opacity: 1; pointer-events: auto; }
.island[data-state="alert"] .layer-idle { opacity: 0; pointer-events: none; }
.island[data-state="alert"] .layer-focus { opacity: 0; pointer-events: none; }
.island[data-state="alert"] .layer-tasks { opacity: 0; pointer-events: none; }

.island[data-state="tasks"] .layer-tasks { opacity: 1; pointer-events: auto; }
.island[data-state="tasks"] .layer-idle { opacity: 0; pointer-events: none; }
.island[data-state="tasks"] .layer-focus { opacity: 0; pointer-events: none; }
.island[data-state="tasks"] .layer-alert { opacity: 0; pointer-events: none; }

/* ===== ANIMATIONS ===== */
@keyframes catBreathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.03); }
}
@keyframes catBlink {
  0%, 90%, 100% { transform: scaleY(1); }
  95% { transform: scaleY(0.1); }
}
</style>
</head>
<body>

<!-- Notch 灵动岛（idle / focus / alert 三态） -->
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

  <!-- ALERT LAYER (通知内容展示) -->
  <div class="layer-alert" id="alertLayer">
    <span class="alert-emoji" id="alertEmoji">🐱</span>
    <span class="alert-message" id="alertMessage"></span>
    <div class="alert-level" id="alertLevel"></div>
  </div>

  <!-- TASKS LAYER (hover notch 时由 island 本体 morph 展开，承载今日 agentTask 行) -->
  <div class="layer-tasks" id="tasksLayer">
    <div class="tasks-header">
      <span>Today's agent tasks</span>
      <span class="tasks-count" id="tasksCount">0</span>
    </div>
    <ul class="tasks-list" id="tasksListBody"></ul>
    <div class="tasks-empty" id="tasksEmpty">
      <div class="tasks-empty-title">今日暂无 agent 任务</div>
      <div class="tasks-empty-hint">agentTask 完成后会出现在这里</div>
    </div>
    <div class="tasks-pager" id="tasksPager" style="display:none;">
      <button class="tasks-pager-btn" id="tasksPagerPrev" type="button" aria-label="上一页">‹</button>
      <span class="tasks-pager-info" id="tasksPagerInfo">1 / 1</span>
      <button class="tasks-pager-btn" id="tasksPagerNext" type="button" aria-label="下一页">›</button>
    </div>
  </div>

</div>

<script>
(function() {
  'use strict';

  var island = document.getElementById('island');
  var alertEmoji = document.getElementById('alertEmoji');
  var alertMessage = document.getElementById('alertMessage');
  var alertLevel = document.getElementById('alertLevel');

  var CIRCUMFERENCE = 2 * Math.PI * 15.5;

  var currentState = 'idle';
  var alertTimer = null;
  // 鼠标是否仍悬停在 notch / 任务态 island 区域内（用于 alert 收回后决定回 idle 还是 tasks）
  var tasksHover = false;

  function setIslandState(state) {
    island.classList.remove('state-focus', 'state-alert', 'state-tasks');
    if (state === 'focus') island.classList.add('state-focus');
    if (state === 'alert') island.classList.add('state-alert');
    if (state === 'tasks') island.classList.add('state-tasks');
    island.setAttribute('data-state', state);
    currentState = state;
    // 主进程通过 webContents.on('console-message') 拦截 [IslandState] 前缀，
    // 在 tasks 态切回 setIgnoreMouseEvents(false) 让 pager 按钮可点；其他态恢复 true+forward。
    console.log('[IslandState] ' + state);
  }

  // ===== Public API =====
  window.setCatState = function(catState) {
    var cats = document.querySelectorAll('.cat');
    cats.forEach(function(cat) {
      cat.classList.remove('alert', 'happy', 'sleepy');
      if (catState === 'focus' || catState === 'alert') cat.classList.add('alert');
      else if (catState === 'happy') cat.classList.add('happy');
      else if (catState === 'sleepy') cat.classList.add('sleepy');
    });
  };

  window.updateFocusTimer = function(remaining, total, elapsedToday) {
    if (currentState !== 'focus' && currentState !== 'alert') {
      setIslandState('focus');
    }
    var mins = Math.floor(remaining / 60);
    var secs = remaining % 60;
    document.getElementById('focusTimer').textContent =
      String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
    var progress = total > 0 ? (total - remaining) / total : 0;
    var offset = CIRCUMFERENCE * (1 - progress);
    document.getElementById('focusRing').style.strokeDashoffset = offset.toFixed(2);
    if (elapsedToday) {
      document.getElementById('idleStats').textContent = elapsedToday;
    }
    window.setCatState('focus');
  };

  // 通知展示：展开黑框显示通知内容，定时收回
  window.showAlert = function(emoji, message, level) {
    level = level || 2;
    if (alertTimer) { clearTimeout(alertTimer); alertTimer = null; }

    if (emoji) { alertEmoji.textContent = emoji; alertEmoji.style.display = ''; } else { alertEmoji.style.display = 'none'; }
    alertMessage.textContent = message || '';
    alertLevel.className = 'alert-level level-' + level;

    setIslandState('alert');

    alertTimer = setTimeout(function() {
      alertTimer = null;
      // alert 收回时：若鼠标仍悬停在 notch 物理区域则回到 tasks 态，否则回 idle
      setIslandState(tasksHover ? 'tasks' : 'idle');
    }, 4500);
  };

  window.expand = function(emoji, message) {
    window.showAlert(emoji, message, 2);
  };
  window.showPanel = function() { /* deprecated */ };
  window.collapse = function() {
    if (alertTimer) { clearTimeout(alertTimer); alertTimer = null; }
    setIslandState(tasksHover ? 'tasks' : 'idle');
  };

  window.updateStats = function(focusTime) {
    document.getElementById('idleStats').textContent = focusTime;
  };

  // Initialize
  document.getElementById('focusRing').style.strokeDasharray = CIRCUMFERENCE.toFixed(2);
  document.getElementById('focusRing').style.strokeDashoffset = '0';

  // Theme API
  window.setTheme = function(isDark) {
    if (isDark) {
      document.documentElement.classList.remove('theme-light');
    } else {
      document.documentElement.classList.add('theme-light');
    }
  };

  // ============================================================
  // AgentTask 任务态：hover notch 物理区域 → island 本体 morph 展开为
  // var(--tasks-w)×var(--tasks-h) 的黑框，承载今日 agentTask 列表。
  // 鼠标离开 300ms 后回 idle；alert 触发时 alert 抢占；alert 收回若仍 hover 回 tasks。
  // ============================================================
  // 注：NotchWindow 全屏透明 + setIgnoreMouseEvents(true,{forward:true})，
  //     mousemove 事件 forward 到 renderer，但点击会穿透到桌面 — 所以任务态只看不动手
  var NOTCH_X = ${notchX};
  var NOTCH_W = ${notchWidth};
  var NOTCH_H = ${notchHeight};

  var tasksListBody = document.getElementById('tasksListBody');
  var tasksEmpty = document.getElementById('tasksEmpty');
  var tasksCount = document.getElementById('tasksCount');
  var tasksPager = document.getElementById('tasksPager');
  var tasksPagerPrev = document.getElementById('tasksPagerPrev');
  var tasksPagerNext = document.getElementById('tasksPagerNext');
  var tasksPagerInfo = document.getElementById('tasksPagerInfo');
  var tasksCloseTimer = null;
  var TASKS_CLOSE_DELAY = 300;

  // ===== 分页状态（rows 已倒序） =====
  // 8 条/页，超出走 pager 翻页；rows.length<=8 时整 footer 隐藏。
  var allTaskRows = [];
  var currentTasksPage = 0;
  var PAGE_SIZE = 8;

  function statusClass(status) {
    if (!status) return '';
    if (status.indexOf('运作中') >= 0 || status.indexOf('运行中') >= 0) return 's-running';
    if (status.indexOf('成功') >= 0) return 's-success';
    if (status.indexOf('失败') >= 0 || status.indexOf('FAIL') >= 0) return 's-failed';
    return '';
  }
  function prioClass(p) {
    if (!p) return '';
    var u = p.toUpperCase();
    if (u.indexOf('P0') >= 0) return 'p-p0';
    if (u.indexOf('P1') >= 0) return 'p-p1';
    if (u.indexOf('P2') >= 0) return 'p-p2';
    if (u.indexOf('P3') >= 0) return 'p-p3';
    return '';
  }
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"]/g, function(c) {
      return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;';
    });
  }
  // T14 紧凑时长格式（与 AgentTaskPage.formatDuration 风格对齐，但更短，省"分钟/小时"汉字）：
  //  - <1min  → "0m"
  //  - <60min → "Nm"（如 "45m"）
  //  - >=60min → "HhMm" 或 "Hh"（整点时省 Mm，如 "1h" / "1h23m" / "8h32m"）
  function formatDurShort(min) {
    var m = Math.floor(Number(min) || 0);
    if (m <= 0) return '0m';
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60);
    var rem = m - h * 60;
    return rem > 0 ? (h + 'h' + rem + 'm') : (h + 'h');
  }

  // 渲染任务列表（由主进程通过 executeJavaScript 调 setAgentTaskList(rows) 推送）
  // 目标容器：layer-tasks 内部 #tasksListBody（替代旧 #taskDrawerList）
  //
  // T14 灵动岛任务状态高亮：
  //  - 运行中行：summary 行右侧加绿色 pulse chip「● 运行中 1h23m」
  //  - 已完成行：taskId 行右侧加 mono 时长「1h23m」
  //  - header tasksCount：从「13」改为「13 项 · 8h32m」一次性展示数量 + 累计时长
  //
  // 分页改造（T_pager_8）：保存 rows 全集到 allTaskRows，currentTasksPage 自动 clamp，
  // 调 renderTasksPage() 渲染当前页 8 条；rows.length<=8 时整 footer 隐藏，无翻页交互。
  window.setAgentTaskList = function(rows) {
    rows = Array.isArray(rows) ? rows : [];
    allTaskRows = rows;

    // clamp currentTasksPage 到合法范围（rows 缩短时自动回退）
    var totalPagesNow = Math.max(1, Math.ceil(allTaskRows.length / PAGE_SIZE));
    if (currentTasksPage > totalPagesNow - 1) currentTasksPage = totalPagesNow - 1;
    if (currentTasksPage < 0) currentTasksPage = 0;

    // 累计今日总时长（运行中 + 已完成都计入），格式化与 setAgentTaskList 共享 formatDurShort
    var totalMin = 0;
    for (var k = 0; k < rows.length; k++) {
      var dm = rows[k] && rows[k].durationMinutes;
      if (typeof dm === 'number' && dm > 0) totalMin += dm;
    }
    if (rows.length === 0) {
      tasksCount.textContent = '0';
    } else if (totalMin > 0) {
      tasksCount.textContent = rows.length + ' 项 · ' + formatDurShort(totalMin);
    } else {
      tasksCount.textContent = rows.length + ' 项';
    }

    // 驱动 .island.state-tasks 的 has-tasks 类：满态走 --tasks-w/h，空态走 --tasks-empty-w/h
    island.classList.toggle('has-tasks', rows.length > 0);
    renderTasksPage();
  };

  // renderTasksPage：基于 allTaskRows + currentTasksPage 切片渲染当前页，
  // 同步更新 pager 显隐和 info 文字。
  function renderTasksPage() {
    var rows = allTaskRows;
    var totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));

    // 空态：与原 setAgentTaskList 行为一致 —— 隐藏 list/pager，显示 empty 提示
    if (rows.length === 0) {
      tasksListBody.innerHTML = '';
      tasksListBody.style.display = 'none';
      tasksEmpty.style.display = 'flex';
      tasksPager.style.display = 'none';
      return;
    }

    tasksEmpty.style.display = 'none';
    tasksListBody.style.display = '';

    // 单页（≤8 条）：整 pager footer 隐藏；多页：flex 显示 + 更新 info
    if (rows.length <= PAGE_SIZE) {
      tasksPager.style.display = 'none';
    } else {
      tasksPager.style.display = 'flex';
      tasksPagerInfo.textContent = (currentTasksPage + 1) + ' / ' + totalPages;
    }

    var start = currentTasksPage * PAGE_SIZE;
    var end = Math.min(start + PAGE_SIZE, rows.length);

    // 动态计算满态高度：按当前页实际条目数自适应，不满 8 条时缩短
    var pageItems = end - start;
    var HEADER_H = 22, LIST_PAD = 8, ROW_H = 66, ROW_GAP = 1, PAGER_H = 36;
    var dynamicH = HEADER_H + LIST_PAD + pageItems * ROW_H + Math.max(0, pageItems - 1) * ROW_GAP + (totalPages > 1 ? PAGER_H : 0);
    island.style.setProperty('--tasks-h', dynamicH + 'px');

    var html = '';
    for (var i = start; i < end; i++) {
      var r = rows[i] || {};
      var prio = r.priority || '';
      var stat = r.status || '';
      var sc = statusClass(stat);
      var running = !!r.isRunning;
      var durMin = (typeof r.durationMinutes === 'number' && r.durationMinutes > 0) ? r.durationMinutes : 0;
      var durStr = durMin > 0 ? formatDurShort(durMin) : '';
      var runningChip = running
        ? '<span class="task-running-chip">\u25CF \u8FD0\u884C\u4E2D' + (durStr ? ' ' + escapeHtml(durStr) : '') + '</span>'
        : '';
      var doneDuration = (!running && durStr)
        ? '<span class="task-duration">' + escapeHtml(durStr) + '</span>'
        : '';
      html += '<li class="task-row" data-status="' + (running ? 'running' : 'done') + '">'
            +   '<span class="task-dot ' + sc + '" aria-hidden="true"></span>'
            +   '<span class="task-prio ' + prioClass(prio) + '">' + escapeHtml(prio || '\u2014') + '</span>'
            +   '<div class="task-body">'
            +     '<div class="task-summary-row">'
            +       '<span class="task-summary">' + escapeHtml(r.summary || r.taskId || '') + '</span>'
            +       runningChip
            +     '</div>'
            +     '<div class="task-id-row">'
            +       '<span class="task-id">' + escapeHtml(r.taskId || '') + '</span>'
            +       doneDuration
            +     '</div>'
            +   '</div>'
            +   '<span class="task-dot ' + sc + '" aria-hidden="true"></span>'
            + '</li>';
    }
    tasksListBody.innerHTML = html;
  }

  // 翻页 handler：next / prev / info(等价 next) — 轮换语义
  // totalPages 在 handler 内基于 allTaskRows 实时计算（避免闭包陈旧值）
  tasksPagerNext.addEventListener('click', function() {
    var totalPages = Math.max(1, Math.ceil(allTaskRows.length / PAGE_SIZE));
    if (totalPages <= 1) return;
    currentTasksPage = (currentTasksPage + 1) % totalPages;
    renderTasksPage();
  });
  tasksPagerPrev.addEventListener('click', function() {
    var totalPages = Math.max(1, Math.ceil(allTaskRows.length / PAGE_SIZE));
    if (totalPages <= 1) return;
    currentTasksPage = (currentTasksPage - 1 + totalPages) % totalPages;
    renderTasksPage();
  });
  tasksPagerInfo.addEventListener('click', function() {
    var totalPages = Math.max(1, Math.ceil(allTaskRows.length / PAGE_SIZE));
    if (totalPages <= 1) return;
    currentTasksPage = (currentTasksPage + 1) % totalPages;
    renderTasksPage();
  });

  // ===== Hit-test 状态机：tasksHover 标志 + 进入/退出 =====
  function enterTasks() {
    // 任何取消中的"退出 tasks"调度都要清掉
    if (tasksCloseTimer) { clearTimeout(tasksCloseTimer); tasksCloseTimer = null; }
    tasksHover = true;
    // 仅在 idle 时主动切到 tasks；focus / alert 进行中不抢占（alert 收回后会自检 tasksHover）
    if (currentState === 'idle') {
      setIslandState('tasks');
    }
  }
  function scheduleLeaveTasks() {
    if (tasksCloseTimer) return;
    tasksCloseTimer = setTimeout(function() {
      tasksCloseTimer = null;
      tasksHover = false;
      // 300ms 后若仍在 tasks 态则回 idle；若期间被 alert 抢占（currentState==='alert'），不动它
      if (currentState === 'tasks') {
        setIslandState('idle');
      }
    }, TASKS_CLOSE_DELAY);
  }

  function isInsideNotch(x, y) {
    // notch 物理区域：menubar 凹槽矩形
    return x >= NOTCH_X && x <= NOTCH_X + NOTCH_W && y >= 0 && y <= NOTCH_H;
  }
  function isInsideIslandWhenExpanded(x, y) {
    // 任务态展开时，整个 island 黑框外接矩形也算 hover 区，避免鼠标移入面板就收起
    if (currentState !== 'tasks') return false;
    var rect = island.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  document.addEventListener('mousemove', function(e) {
    var x = e.clientX, y = e.clientY;
    if (isInsideNotch(x, y) || isInsideIslandWhenExpanded(x, y)) {
      enterTasks();
    } else if (tasksHover) {
      scheduleLeaveTasks();
    }
  }, { passive: true });

  // 启动时空态占位（数据由主进程推送）
  window.setAgentTaskList([]);
})();
</script>
</body>
</html>`;
}

/** 灵动岛通知展开时长（alert 4.5s 展示 + 200ms 缓冲） */
const ALERT_DISPLAY_MS = 4700;

/** 灵动岛通知：展开黑框显示通知内容，定时收回 */
function expandNotchWithAlert(alert: CatAlert): void {
  if (isQuitting) return;
  if (!notchWindow || notchWindow.isDestroyed()) {
    createNotchWindow();
    setTimeout(() => expandNotchWithAlert(alert), 300);
    return;
  }

  // 当前周期未结束，新通知入队等待
  if (notchExpandTimer) {
    notchAlertQueue.push(alert);
    return;
  }

  // 注入 showAlert：HTML 内展开黑框 → 显示 emoji+文字 → 定时收回
  // 用 JSON.stringify 传参，避免手动转义遗漏导致的注入/语法错误
  notchWindow.webContents.executeJavaScript(
    `showAlert(${JSON.stringify(alert.emoji)}, ${JSON.stringify(alert.message)}, ${alert.level})`
  ).catch(() => {});

  // 4.7s 后处理队列中的下一条
  notchExpandTimer = setTimeout(() => {
    notchExpandTimer = null;
    if (notchAlertQueue.length > 0) {
      const next = notchAlertQueue.shift()!;
      expandNotchWithAlert(next);
    }
  }, ALERT_DISPLAY_MS);
}

/** 触发灵宠变身：cat.glb 从屏幕底部飞入中央 + 口吐气泡显示通知内容（Three.js + GSAP）*/
async function triggerSpiritPet(alert: CatAlert): Promise<void> {
  if (isQuitting) return;
  if (!notchWindow || notchWindow.isDestroyed()) {
    createNotchWindow();
    setTimeout(() => triggerSpiritPet(alert), 400);
    return;
  }

  const display = screen.getPrimaryDisplay();
  const { width: screenW, height: screenH } = display.size;
  const spiritSpec = getSpiritPetSpec(currentPetLevel);

  // 确保 Three.js + GSAP + GLTFLoader 已注入 notchWindow
  try {
    const libsReady = await notchWindow.webContents.executeJavaScript(
      `!!(window.THREE && window.gsap && window.THREE.GLTFLoader)`
    );
    if (!libsReady) {
      console.log('[SpiritPet] Three.js/GSAP/GLTFLoader not ready, injecting now...');
      const { threeScript, gsapScript } = loadSpiritPetScripts();
      const gltfBundle = loadGLTFLoaderBundle();
      if (!threeScript || !gsapScript) {
        console.error('[SpiritPet] Failed to load Three.js or GSAP scripts from disk');
        return;
      }
      await notchWindow.webContents.executeJavaScript(threeScript + '\nvoid 0;');
      await notchWindow.webContents.executeJavaScript(gsapScript + '\nvoid 0;');
      if (gltfBundle) {
        await notchWindow.webContents.executeJavaScript(gltfBundle + '\nvoid 0;');
        console.log('[SpiritPet] Three.js + GSAP + GLTFLoader injected successfully');
      } else {
        console.warn('[SpiritPet] GLTFLoader bundle not found, 3D models unavailable');
      }
    }
  } catch (err) {
    console.error('[SpiritPet] Script injection check failed:', err);
    return;
  }

  // 直接注入灵宠飞入动画（不再依赖 pet3D 蓄力，灵宠从底部直接飞入）
  try {
    const modelBase64 = loadSpiritModelData(currentPetLevel);
    const bubble = { emoji: alert.emoji, message: alert.message };
    const inlineJS = buildSpiritPetInlineJS(screenW, screenH, spiritSpec, modelBase64, bubble);
    notchWindow.webContents.executeJavaScript(inlineJS).catch((err) => {
      console.error('[SpiritPet] executeJavaScript failed:', err);
    });

    console.log(`[SpiritPet] triggered: Lv${currentPetLevel} ${spiritSpec.spiritName} (${getSpiritPetDuration(currentPetLevel)}ms)`);
  } catch (err) {
    console.error('[SpiritPet] build/inject failed:', err);
  }
}

/** 切换灵宠等级：销毁现有 notchWindow → 200ms 后用新 PetSpec 重建（避免 reload 白闪）*/
function setPetLevel(newLevel: PetLevel): void {
  if (!isValidPetLevel(newLevel)) {
    console.warn('[PetLevel] invalid level:', newLevel);
    return;
  }
  if (newLevel === currentPetLevel && notchWindow && !notchWindow.isDestroyed()) {
    return; // 等级未变更，不操作
  }
  currentPetLevel = newLevel;
  savePetLevel(newLevel);

  // 销毁现有 notchWindow（清空队列防新动画在销毁后跑空）
  notchAlertQueue.length = 0;
  if (notchExpandTimer) {
    clearTimeout(notchExpandTimer);
    notchExpandTimer = null;
  }
  if (notchWindow && !notchWindow.isDestroyed()) {
    notchWindow.destroy();
    notchWindow = null;
  }
  // 重建前停掉 agentTask 抽屉刷新（新 notchWindow did-finish-load 会重新 startAgentTasksRefreshTimer）
  if (agentTasksRefreshTimer) { clearInterval(agentTasksRefreshTimer); agentTasksRefreshTimer = null; }

  // 200ms 延迟后重建（让 OS 完成销毁，避免同帧 destroy+create 白闪）
  setPetLevelRecreateTimer = setTimeout(() => {
    setPetLevelRecreateTimer = null;
    if (isQuitting) return;
    createNotchWindow();
    console.log(`[PetLevel] switched to Lv${newLevel} (${getPetSpec(newLevel).name})`);
  }, 200);
}

/** 回缩到静默态（已由 startAlertSequence 内置完成，此函数保留为兼容空操作） */
function collapseNotchToIdle(): void {
  if (!notchWindow || notchWindow.isDestroyed()) return;
  notchWindow.webContents.executeJavaScript(`collapse()`).catch(() => {});
}

function showNotification(title: string, body: string): void {
  // 统一走灵动岛，不再使用系统通知
  const infoAlert: CatAlert = {
    level: 1,
    message: `${title} — ${body}`,
    emoji: '📊',
    timestamp: Date.now(),
  };
  expandNotchWithAlert(infoAlert);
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

// [DEBUG] SIGUSR2 触发 Overlay 测试（仅 dev 包注册，避免生产任意进程 kill -USR2 触发）
if (!app.isPackaged) {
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
}

app.on('window-all-closed', () => {
  // MenuBar 应用不在所有窗口关闭时退出
});

app.on('before-quit', () => {
  // 置退出标志：handleFridayNotification / 各 timer 回调见此直接 return，避免 quit 后触库/重建窗口
  isQuitting = true;
  globalShortcut.unregisterAll();
  // 清理所有未完成定时器
  if (notchExpandTimer) { clearTimeout(notchExpandTimer); notchExpandTimer = null; }
  if (setPetLevelRecreateTimer) { clearTimeout(setPetLevelRecreateTimer); setPetLevelRecreateTimer = null; }
  if (agentTasksRefreshTimer) { clearInterval(agentTasksRefreshTimer); agentTasksRefreshTimer = null; }
  notchAlertQueue.length = 0;
  // 关闭 Friday 反向通知 HTTP server，避免 quit 后通知回调重开 DB
  try { fridayNotifyServer?.close(); } catch (e) { console.error('[before-quit] fridayNotifyServer close failed:', e); }
  fridayNotifyServer = null;
  // 采集器/调度器/DB 清理（托盘退出只调 app.quit，统一在此做）
  collector?.stop();
  reportScheduler?.stop();
  stopFocusSession();
  closeDatabase();
  if (notchWindow && !notchWindow.isDestroyed()) {
    notchWindow.destroy();
    notchWindow = null;
  }
});
