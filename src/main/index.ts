import { app, BrowserWindow, Tray, Menu, nativeImage, screen, globalShortcut, ipcMain, nativeTheme } from 'electron';
import path from 'path';
import fs from 'fs';
import { Collector } from './collector';
import { ReportScheduler } from './report-scheduler';
import { FridayBridge } from './friday-bridge';
import { registerIpcHandlers } from './ipc-handlers';
import { getApiKey } from './ai-service';
import { getDatabase, closeDatabase } from './database';
import { CatAlert, FlowState } from '../shared/types';
import { PetLevel, PetSpec, getPetSpec, isValidPetLevel, DEFAULT_PET_LEVEL } from '../shared/pet-spec';
import { getSpiritPetSpec } from '../shared/spirit-pet-spec';
import { classifyCatAlert, NotificationCategory } from '../shared/notification-spec';
import { loadSpiritPetScripts, loadGLTFLoaderBundle, loadSpiritModelData, buildSpiritPetInlineJS, getSpiritPetDuration } from './spirit-pet-system';
import { buildPet3DInlineJS } from './pet-3d-renderer';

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
let notchWindow: BrowserWindow | null = null;
let notchExpandTimer: ReturnType<typeof setTimeout> | null = null;
let notchAlertQueue: CatAlert[] = [];
let collector: Collector | null = null;
let reportScheduler: ReportScheduler | null = null;
let currentPage: string = 'dashboard';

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

  // 读取持久化的灵宠等级（首次启动 = DEFAULT_PET_LEVEL = 2 cat 向后兼容）
  currentPetLevel = loadPetLevel();
  console.log(`[PetLevel] loaded: Lv${currentPetLevel} (${getPetSpec(currentPetLevel).displayName})`);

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

  // Debug IPC：在设置页可一键触发灵动岛桌面灵宠通知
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
    triggerSpiritPet();
    return { ok: true, level: currentPetLevel };
  });

  // ========== 灵宠等级 IPC ==========
  ipcMain.handle('pet:get-level', () => {
    return { level: currentPetLevel, spec: getPetSpec(currentPetLevel) };
  });

  ipcMain.handle('pet:set-level', (_e, payload: { level: number }) => {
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
    triggerSpiritPet();
    return { ok: true, level: currentPetLevel, spiritName: getSpiritPetSpec(currentPetLevel).spiritName };
  });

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
});

// ============================================
// 主题跟随系统外观
// ============================================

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

function showCatNotification(alert: CatAlert): void {
  // 通知双模式路由：按分类决定走灵动岛下拉（normal）还是灵宠飞入（spirit）
  const category: NotificationCategory = classifyCatAlert(alert);
  if (category === 'spirit') {
    // 灵宠通知：3D 模型从屏幕底部飞入到屏幕中央（占屏 1/2）
    triggerSpiritPet();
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

  // 内联 matter.min.js（83KB，本地依赖，离线可用）
  const matterPath = path.join(
    __dirname, '..', '..', 'node_modules', 'matter-js', 'build', 'matter.min.js'
  );
  let matterScript = '';
  try {
    matterScript = fs.readFileSync(matterPath, 'utf-8');
  } catch (err) {
    console.error('[NotchWindow] Failed to load matter.js:', err);
  }

  // 加载静默态 HTML（全屏画布 + notch 区域猫咪 idle + 桌面物理空间 + 3D 宠物）
  // 注意：Three.js + GSAP 不再内联 HTML（它们合计 2MB+ 会导致 data URL 超过 Chromium 2MB 限制）
  // 改为 did-finish-load 后通过 executeJavaScript 注入
  const petSpec = getPetSpec(currentPetLevel);
  const idleHtml = buildNotchIdleHtml(notchW, notchH, screenW, screenH, notchX, matterScript, petSpec);
  notchWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(idleHtml)}`);

  // 捕获 notchWindow 渲染进程的 console 输出（调试用）
  notchWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const prefix = level === 2 ? '[NotchConsole:ERROR]' : level === 1 ? '[NotchConsole:WARN]' : '[NotchConsole]';
    console.log(`${prefix} ${message} (line ${line}, ${sourceId})`);
  });

  // 页面加载完成后：应用主题 + 注入 Three.js/GSAP（灵宠变身需要）+ 注入 3D 宠物渲染器
  notchWindow.webContents.on('did-finish-load', () => {
    const isDark = nativeTheme.shouldUseDarkColors;
    notchWindow?.webContents.executeJavaScript(
      `window.setTheme && window.setTheme(${isDark})`
    ).catch(() => {});

    // 延迟注入 Three.js + GSAP + GLTFLoader（不阻塞首屏渲染，灵宠变身触发前完成即可）
    const { threeScript, gsapScript } = loadSpiritPetScripts();
    const gltfBundle = loadGLTFLoaderBundle();
    if (threeScript && gsapScript) {
      notchWindow?.webContents.executeJavaScript(threeScript).then(() => {
        // Three.js 就绪后，注入 GLTFLoader bundle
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
        // 注入 3D 宠物渲染器
        const display = screen.getPrimaryDisplay();
        const { width: sw, height: sh } = display.size;
        const pet3DJS = buildPet3DInlineJS({
          screenW: sw,
          screenH: sh,
          petSize: petSpec.physics.petSize,
          pet3D: petSpec.pet3D,
        });
        notchWindow?.webContents.executeJavaScript(pet3DJS).then(() => {
          // 验证 pet3D 是否实际初始化
          return notchWindow?.webContents.executeJavaScript(
            `JSON.stringify({ active: !!window.__pet3DActive, hasSetPos: !!window.__pet3DSetPosition, hasCanvas: !!document.getElementById('pet3DCanvas'), threeVer: window.THREE ? window.THREE.REVISION : 'N/A' })`
          );
        }).then((result) => {
          console.log('[NotchWindow] Pet3D status:', result);
        }).catch((err) => {
          console.error('[NotchWindow] Pet3D injection failed:', err);
        });
        console.log('[NotchWindow] Pet3D renderer injected');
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

/** 全屏覆盖 HTML：notch 内 idle/focus 猫咪 + 桌面 3D 灵宠 + 气泡（matter.js 物理 + Three.js 渲染） */
function buildNotchIdleHtml(
  notchWidth: number,
  notchHeight: number,
  screenW: number,
  screenH: number,
  notchX: number,
  matterScript: string,
  petSpec: PetSpec
): string {
  const idleWidth = Math.round(notchWidth * 0.48);
  const idleRadius = Math.round(notchHeight * 0.44);
  const catSize = Math.min(Math.round(notchHeight * 0.58), 20);
  const ringSize = Math.round(notchHeight * 0.72);
  const petCatSize = petSpec.physics.petSize; // 来自 PetSpec（44/56/84/90）
  const petBodyRadius = petSpec.physics.bodyRadius;
  const notchCenterX = notchX + notchWidth / 2;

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
  --idle-r: ${idleRadius}px;
  --notch-x: ${notchX}px;
  --notch-cx: ${notchCenterX}px;
  --pet-size: ${petCatSize}px;
}
/* ===== LIGHT THEME OVERRIDES ===== */
html.theme-light {
  --brand-dim: rgba(52, 211, 153, 0.5);
  --brand-glow: rgba(52, 211, 153, 0.7);
  --text-dim: rgba(255, 255, 255, 0.6);
}
html.theme-light .pet-bubble {
  background: #FFFFFF;
  box-shadow: 0 8px 24px rgba(0,0,0,0.10), 0 2px 6px rgba(0,0,0,0.05);
}
html.theme-light .pet-bubble::after {
  border-top-color: #FFFFFF;
}
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body {
  width: ${screenW}px;
  height: ${screenH}px;
  background: transparent !important;
  overflow: hidden;
  -webkit-app-region: no-drag;
  font-family: var(--font-system);
  pointer-events: none; /* 全屏窗口必须 pointer-events:none，确保桌面点击穿透 */
}

/* ===== ISLAND CONTAINER (in notch) ===== */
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
.island.hidden {
  opacity: 0;
  pointer-events: none;
}
.island.crouch .cat {
  transform: scaleY(0.6) scaleX(1.15);
}
.island.launch .cat {
  transform: scaleY(1.2) scaleX(0.85) translateY(-2px);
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

/* ===== DESKTOP PET (matter.js controlled) — 容器样式（各档共享）===== */
.pet-cat {
  position: absolute;
  left: 0;
  top: 0;
  width: var(--pet-size);
  height: var(--pet-size);
  display: none;
  pointer-events: none;
  will-change: transform;
  transform: translate(-100px, -100px);
}
.pet-cat.visible { display: block; }

/* ===== 共享动画关键帧（各档复用）===== */
@keyframes petBlink {
  0%, 92%, 100% { transform: scaleY(1); }
  96% { transform: scaleY(0.1); }
}
@keyframes tailWag {
  0%, 100% { transform: rotate(-15deg); }
  50% { transform: rotate(15deg); }
}

/* ===== 砸屏震动（内容层 transform，不动 BrowserWindow.setBounds 防白闪）===== */
.smash-shake-x {
  animation: smashShakeX 80ms ease-in-out;
}
@keyframes smashShakeX {
  0%, 100% { transform: translate(0, 0); }
  25% { transform: translate(calc(var(--shake-px) * -1px), calc(var(--shake-px) * -0.5px)); }
  50% { transform: translate(calc(var(--shake-px) * 1px), calc(var(--shake-px) * 0.5px)); }
  75% { transform: translate(calc(var(--shake-px) * -0.6px), calc(var(--shake-px) * 0.3px)); }
}

/* ===== 屏幕碎裂叠加层（位于内容最底，z-index<其他）===== */
.crack-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.18s ease-out;
}
.crack-layer.visible { opacity: 1; }
.crack-layer .crack-line {
  position: absolute;
  background: rgba(255, 255, 255, 0.92);
  box-shadow: 0 0 6px rgba(255, 255, 255, 0.6), 0 0 18px rgba(180, 200, 255, 0.4);
  transform-origin: 0 50%;
  height: 2px;
}

/* ===== 砸屏冲击波环（狮子专属）===== */
.shockwave {
  position: absolute;
  border: 3px solid rgba(245, 158, 11, 0.85);
  border-radius: 50%;
  pointer-events: none;
  opacity: 0;
  transform: translate(-50%, -50%) scale(0.1);
  filter: drop-shadow(0 0 12px rgba(245, 158, 11, 0.7));
}
.shockwave.fire-shockwave {
  border-color: rgba(192, 132, 252, 0.85);
  filter: drop-shadow(0 0 12px rgba(192, 132, 252, 0.7));
}
.shockwave.active {
  animation: shockwaveExpand 0.7s ease-out forwards;
}
@keyframes shockwaveExpand {
  0% { opacity: 0.95; transform: translate(-50%, -50%) scale(0.1); border-width: 6px; }
  100% { opacity: 0; transform: translate(-50%, -50%) scale(8); border-width: 1px; }
}

/* ===== 火球（飞龙专属）===== */
.fireball {
  position: absolute;
  width: 56px; height: 56px;
  border-radius: 50%;
  background: radial-gradient(circle at 50% 40%, #FEF3C7 0%, #F97316 40%, #C2410C 70%, transparent 90%);
  box-shadow: 0 0 24px rgba(249, 115, 22, 0.85), 0 0 56px rgba(252, 211, 77, 0.6);
  pointer-events: none;
  transform: translate(-50%, -50%);
  filter: blur(0.5px);
  will-change: transform, opacity;
}
.fireball.exploded {
  animation: fireballExplode 0.45s ease-out forwards;
}
@keyframes fireballExplode {
  0% { transform: translate(-50%, -50%) scale(1); opacity: 1; }
  100% { transform: translate(-50%, -50%) scale(3.2); opacity: 0; }
}

/* ===== 屏幕碎片（matter.js 控制位置）===== */
.shard {
  position: absolute;
  left: 0; top: 0;
  pointer-events: none;
  background: linear-gradient(135deg, rgba(255,255,255,0.92) 0%, rgba(220,230,255,0.78) 60%, rgba(180,200,240,0.6) 100%);
  border: 1px solid rgba(255, 255, 255, 0.55);
  box-shadow: 0 2px 8px rgba(0,0,0,0.18), inset 0 0 6px rgba(255,255,255,0.35);
  will-change: transform, opacity;
  clip-path: polygon(20% 0%, 100% 30%, 80% 100%, 0% 70%);
}

/* ===== 飞龙吐字时的火焰光环（仅 Lv4）===== */
.pet-bubble.fire-aura {
  background: linear-gradient(135deg, #FFEDD5 0%, #FDBA74 100%);
  color: #7C2D12;
  border-left: 3px solid #EA580C !important;
  box-shadow: 0 8px 32px rgba(234, 88, 12, 0.45), 0 0 18px rgba(252, 211, 77, 0.55);
}
.pet-bubble.fire-aura::after {
  border-top-color: #FDBA74;
}
.pet-bubble.fire-aura .b-emoji {
  filter: drop-shadow(0 0 6px rgba(252, 211, 77, 0.8));
}

/* ===== SPEECH BUBBLE (口吐芬芳) ===== */
.pet-bubble {
  position: absolute;
  left: 0;
  top: 0;
  max-width: 240px;
  min-width: 90px;
  padding: 12px 16px;
  background: white;
  border-radius: 14px;
  box-shadow: 0 8px 24px rgba(0,0,0,0.18), 0 2px 6px rgba(0,0,0,0.08);
  font-size: 13px;
  line-height: 1.45;
  color: #0F172A;
  font-weight: 500;
  pointer-events: none;
  transform: translate(-50%, -100%) scale(0);
  transform-origin: 50% 110%;
  opacity: 0;
  transition: transform 0.32s var(--ease-spring), opacity 0.25s ease-out;
  will-change: transform, opacity;
  display: flex;
  align-items: center;
  gap: 8px;
}
.pet-bubble.visible {
  transform: translate(-50%, -100%) scale(1);
  opacity: 1;
}
.pet-bubble::after {
  content: '';
  position: absolute;
  bottom: -7px;
  left: 50%;
  transform: translateX(-50%);
  width: 0; height: 0;
  border-left: 8px solid transparent;
  border-right: 8px solid transparent;
  border-top: 8px solid white;
  filter: drop-shadow(0 2px 1px rgba(0,0,0,0.06));
}
.pet-bubble .b-emoji { font-size: 18px; flex-shrink: 0; }
.pet-bubble .b-text { flex: 1; word-break: break-word; }
.pet-bubble.level-1 { border-left: 3px solid #6EE7B7; }
.pet-bubble.level-2 { border-left: 3px solid #FBBF24; }
.pet-bubble.level-3 { border-left: 3px solid #F87171; }
.pet-bubble.level-4 { border-left: 3px solid #C084FC; }

/* ===== STATE VISIBILITY SWITCHING (only idle/focus now) ===== */
.island[data-state="idle"] .layer-idle { opacity: 1; pointer-events: auto; }
.island[data-state="idle"] .layer-focus { opacity: 0; pointer-events: none; }

.island[data-state="focus"] .layer-focus { opacity: 1; pointer-events: auto; }
.island[data-state="focus"] .layer-idle { opacity: 0; pointer-events: none; }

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

<!-- Notch 内灵动岛（idle / focus 两态） -->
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

</div>

<!-- 桌面灵宠（matter.js 控制位置 + Three.js 3D 渲染 via pet3DCanvas）— 当前等级：${petSpec.level}=${petSpec.name} -->
<!-- petCat 作为虚拟碰撞体定位参考（不可见，3D 渲染在独立 canvas 层） -->
<div class="pet-cat" id="petCat"></div>

<!-- 屏幕碎裂叠加层（裂纹 SVG）-->
<div class="crack-layer" id="crackLayer"></div>

<!-- 内容包装层（用于砸屏震动 transform，不影响 BrowserWindow）-->
<div id="contentShakeWrap" style="position:absolute;inset:0;pointer-events:none;will-change:transform;"></div>

<!-- 对话气泡（口吐芬芳） -->
<div class="pet-bubble" id="petBubble">
  <span class="b-emoji" id="bubbleEmoji">🐱</span>
  <span class="b-text" id="bubbleText"></span>
</div>

<!-- 内联 matter.js 物理引擎 -->
<script>${matterScript}</script>

<script>
(function() {
  'use strict';

  // ===== DOM 引用 =====
  const island = document.getElementById('island');
  const petCat = document.getElementById('petCat');
  const bubble = document.getElementById('petBubble');
  const bubbleEmoji = document.getElementById('bubbleEmoji');
  const bubbleText = document.getElementById('bubbleText');

  // ===== 配置 =====
  const SCREEN_W = ${screenW};
  const SCREEN_H = ${screenH};
  const NOTCH_CX = ${notchCenterX};
  const NOTCH_H = ${notchHeight};
  const PET_SIZE = ${petCatSize};
  const PET_R = ${petBodyRadius};
  const CIRCUMFERENCE = 2 * Math.PI * 15.5;

  // ===== PetSpec 注入（来自 ${petSpec.name} Lv${petSpec.level}） =====
  const PET_LEVEL = ${petSpec.level};
  const PET_NAME = '${petSpec.name}';
  const PET_TIMELINE = ${JSON.stringify(petSpec.timeline)};
  const PET_SIGNATURE = ${JSON.stringify(petSpec.signature)};
  const PET_PHRASES = ${JSON.stringify(petSpec.signaturePhrases)};
  const PET_PHYSICS = ${JSON.stringify(petSpec.physics)};

  // ===== 3D 宠物渲染（由 executeJavaScript 注入 pet-3d-renderer 驱动）=====
  // 不再使用 Lottie，3D Canvas 通过 window.__pet3DSetPosition 接收 matter.js 坐标

  // ===== 灵动岛状态机（仅 idle/focus，alert 已迁移到桌面灵宠） =====
  let currentState = 'idle';

  function setIslandState(state) {
    island.classList.remove('state-focus');
    if (state === 'focus') island.classList.add('state-focus');
    island.setAttribute('data-state', state);
    currentState = state;
  }

  // ===== 物理引擎初始化 =====
  const Engine = Matter.Engine;
  const World = Matter.World;
  const Bodies = Matter.Bodies;
  const Body = Matter.Body;
  const Events = Matter.Events;

  const engine = Engine.create({
    gravity: { x: 0, y: 1.5, scale: 0.001 },
  });
  const world = engine.world;

  // 地面位置：屏幕中部偏下（55%），让灵宠掉到屏幕中间就停住，碎片在中间堆积
  const GROUND_Y = SCREEN_H * 0.55;
  // 地面（虚拟，位于 GROUND_Y 处）+ 左右墙（限制在 GROUND_Y 以上）— 显式 category=0x0002，让 catBody/碎片只跟它碰，互不打架
  const groundOpts = { isStatic: true, collisionFilter: { category: 0x0002, mask: 0xFFFFFFFF } };
  const ground = Bodies.rectangle(SCREEN_W / 2, GROUND_Y + 25, SCREEN_W * 2, 50, groundOpts);
  const wallL = Bodies.rectangle(-25, GROUND_Y / 2, 50, GROUND_Y, groundOpts);
  const wallR = Bodies.rectangle(SCREEN_W + 25, GROUND_Y / 2, 50, GROUND_Y, groundOpts);
  World.add(world, [ground, wallL, wallR]);

  // 猫咪刚体（参数来自 PetSpec）
  const catBody = Bodies.circle(NOTCH_CX, NOTCH_H, PET_R, {
    restitution: PET_PHYSICS.restitution,
    friction: PET_PHYSICS.friction,
    frictionAir: PET_PHYSICS.frictionAir,
    density: PET_PHYSICS.density,
    // 碎片与 catBody 不互相碰撞（避免猫被自己的碎片冲飞）
    collisionFilter: { category: 0x0001, mask: 0x0002 },
  });

  // 碎片刚体管理
  const shards = []; // [{ body, dom }]
  const SHARD_CATEGORY = 0x0004;
  const SHARD_MASK = 0x0002; // 只与地面/墙碰
  const contentShakeWrap = document.getElementById('contentShakeWrap');
  const crackLayer = document.getElementById('crackLayer');

  // ===== matter 主循环（手动 tick，不用 Render） =====
  let physicsActive = false;
  let lastTick = performance.now();

  function tick(now) {
    const dt = Math.min(now - lastTick, 33);
    lastTick = now;
    if (physicsActive) {
      Engine.update(engine, dt);
      // 同步 body 位置到 3D 渲染器（如果已注入）
      const bx = catBody.position.x;
      const by = catBody.position.y;
      const bAngle = catBody.angle;
      // CSS 定位用于虚拟碰撞参考（petCat div 不可见，仅用于 bubble 追踪）
      petCat.style.transform =
        'translate(' + (bx - PET_R).toFixed(1) + 'px, ' + (by - PET_R).toFixed(1) + 'px) rotate(' + bAngle.toFixed(3) + 'rad)';
      // 3D 渲染器位置同步
      if (window.__pet3DSetPosition) {
        window.__pet3DSetPosition(bx, by, bAngle);
      }
      // 气泡跟随
      if (bubble.classList.contains('visible')) {
        bubble.style.left = bx.toFixed(1) + 'px';
        bubble.style.top = (by - PET_R - 14) + 'px';
      }
      // 同步碎片位置
      for (let i = 0; i < shards.length; i++) {
        const s = shards[i];
        s.dom.style.transform =
          'translate(' + (s.body.position.x - s.halfW).toFixed(1) + 'px, ' +
          (s.body.position.y - s.halfH).toFixed(1) + 'px) rotate(' + s.body.angle.toFixed(3) + 'rad)';
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ===== 暴力六段时间轴（蓄力 → 掉落 → 砸屏 → 碎裂 → 吐字 → 归位）=====
  let alertBusy = false;

  // ----- helper: 内容层震屏（不动 BrowserWindow，防白闪）-----
  function triggerShake(px, durationMs) {
    contentShakeWrap.style.setProperty('--shake-px', String(px));
    contentShakeWrap.classList.remove('smash-shake-x');
    void contentShakeWrap.offsetWidth; // reflow 以重启动画
    contentShakeWrap.style.animationDuration = durationMs + 'ms';
    contentShakeWrap.classList.add('smash-shake-x');
    setTimeout(function() {
      contentShakeWrap.classList.remove('smash-shake-x');
    }, durationMs + 20);
  }

  // ----- helper: 添加一条裂纹到屏幕（每次砸击叠加一根）-----
  function addCrackLine(originX, originY) {
    const line = document.createElement('div');
    line.className = 'crack-line';
    const length = 80 + Math.random() * 220;
    const angle = Math.random() * Math.PI * 2;
    line.style.left = originX + 'px';
    line.style.top = originY + 'px';
    line.style.width = length.toFixed(1) + 'px';
    line.style.transform = 'rotate(' + angle.toFixed(3) + 'rad)';
    crackLayer.appendChild(line);
    crackLayer.classList.add('visible');
  }

  // ----- helper: 扩散圈（狮子 roar / 飞龙 fire shockwave）-----
  function spawnShockwave(x, y, fireStyle) {
    const wave = document.createElement('div');
    wave.className = 'shockwave' + (fireStyle ? ' fire-shockwave' : '');
    wave.style.left = x + 'px';
    wave.style.top = y + 'px';
    wave.style.width = '40px';
    wave.style.height = '40px';
    document.body.appendChild(wave);
    requestAnimationFrame(function() { wave.classList.add('active'); });
    setTimeout(function() { wave.remove(); }, 800);
  }

  // ----- helper: 火球抛物线（飞龙）-----
  function spawnFireball(fromX, fromY, toX, toY, durationMs) {
    const fb = document.createElement('div');
    fb.className = 'fireball';
    fb.style.left = fromX + 'px';
    fb.style.top = fromY + 'px';
    document.body.appendChild(fb);
    const startTs = performance.now();
    function step(now) {
      const t = Math.min(1, (now - startTs) / durationMs);
      const x = fromX + (toX - fromX) * t;
      // 抛物线：高度 = 4 * h * t * (1 - t)
      const arc = -160 * t * (1 - t);
      const y = fromY + (toY - fromY) * t + arc;
      fb.style.left = x.toFixed(1) + 'px';
      fb.style.top = y.toFixed(1) + 'px';
      if (t < 1) {
        requestAnimationFrame(step);
      } else {
        fb.classList.add('exploded');
        spawnShockwave(toX, toY, true);
        setTimeout(function() { fb.remove(); }, 460);
      }
    }
    requestAnimationFrame(step);
  }

  // ----- helper: 砸屏序列（按 PET_SIGNATURE.smashCount 调度多次）-----
  function runSmashSequence() {
    const count = PET_SIGNATURE.smashCount;
    const totalMs = PET_TIMELINE.smash;
    const interval = Math.floor(totalMs / Math.max(count, 1));
    for (let i = 0; i < count; i++) {
      setTimeout(function() {
        const px = catBody.position.x;
        const py = catBody.position.y;
        if (PET_SIGNATURE.smashType === 'punch') {
          // 拳头敲：catBody.applyForce 短暂向下冲击 + 震屏 + 裂纹
          Body.applyForce(catBody, { x: px, y: py }, { x: 0, y: 0.012 });
          triggerShake(PET_SIGNATURE.shakePx, 80);
          addCrackLine(px, py + PET_R);
        } else if (PET_SIGNATURE.smashType === 'roar') {
          // 咆哮震波：扩散圈 + 强震屏 + 裂纹
          spawnShockwave(px, py + PET_R, false);
          triggerShake(PET_SIGNATURE.shakePx, 120);
          addCrackLine(px, py + PET_R);
        } else if (PET_SIGNATURE.smashType === 'fireball') {
          // 火球：从龙口喷向地面随机偏移点
          const targetX = px + (Math.random() - 0.5) * 200;
          const targetY = py + 80 + Math.random() * 60;
          spawnFireball(px, py, targetX, targetY, 480);
          setTimeout(function() {
            triggerShake(PET_SIGNATURE.shakePx, 100);
            addCrackLine(targetX, targetY);
          }, 480);
        }
      }, i * interval + 60);
    }
    // 狮子专属：落地额外触发一次大型咆哮震波
    if (PET_SIGNATURE.hasShockwave) {
      setTimeout(function() {
        spawnShockwave(catBody.position.x, catBody.position.y + PET_R, false);
      }, 0);
    }
  }

  // ----- helper: 创建碎屏碎片（matter.js 刚体 + DOM）-----
  function spawnShards() {
    const centerX = catBody.position.x;
    const centerY = catBody.position.y;
    const count = 16;
    for (let i = 0; i < count; i++) {
      const w = 18 + Math.random() * 28;
      const h = 18 + Math.random() * 28;
      const sx = centerX + (Math.random() - 0.5) * 240;
      const sy = centerY + (Math.random() - 0.5) * 80;
      const body = Bodies.rectangle(sx, sy, w, h, {
        restitution: 0.45,
        friction: 0.10,
        frictionAir: 0.012,
        density: 0.0006,
        angle: Math.random() * Math.PI * 2,
        collisionFilter: { category: SHARD_CATEGORY, mask: SHARD_MASK },
      });
      // 给随机爆炸初速度
      const ang = Math.random() * Math.PI * 2;
      const sp = 6 + Math.random() * 8;
      Body.setVelocity(body, { x: Math.cos(ang) * sp, y: Math.sin(ang) * sp - 4 });
      Body.setAngularVelocity(body, (Math.random() - 0.5) * 0.3);
      const dom = document.createElement('div');
      dom.className = 'shard';
      dom.style.width = w.toFixed(1) + 'px';
      dom.style.height = h.toFixed(1) + 'px';
      document.body.appendChild(dom);
      shards.push({ body: body, dom: dom, halfW: w / 2, halfH: h / 2 });
      World.add(world, body);
    }
  }

  // ----- helper: 清理碎片（World.remove + DOM 删除，防内存泄漏）-----
  function cleanupShards() {
    for (let i = 0; i < shards.length; i++) {
      try { World.remove(world, shards[i].body); } catch (e) {}
      try { shards[i].dom.remove(); } catch (e) {}
    }
    shards.length = 0;
    // 清理裂纹层
    while (crackLayer.firstChild) crackLayer.removeChild(crackLayer.firstChild);
    crackLayer.classList.remove('visible');
  }

  // ----- helper: 显示气泡（飞龙带 fire-aura）-----
  function showBubble(emoji, message, level) {
    bubbleEmoji.textContent = emoji || '🐱';
    // 优先用 message，留空时从 PET_PHRASES 随机一条芬芳
    const text = (message && message.trim().length > 0)
      ? message
      : PET_PHRASES[Math.floor(Math.random() * PET_PHRASES.length)];
    bubbleText.textContent = text;
    let cls = 'pet-bubble level-' + level;
    if (PET_SIGNATURE.hasFireAura) cls += ' fire-aura';
    bubble.className = cls;
    bubble.classList.add('visible');
    bubble.style.left = catBody.position.x + 'px';
    bubble.style.top = (catBody.position.y - PET_R - 14) + 'px';
  }

  // ----- 主时间轴 -----
  function startAlertSequence(emoji, message, level) {
    if (alertBusy) return;
    alertBusy = true;
    level = level || 2;

    const T = PET_TIMELINE;
    let cursor = 0;

    // 段 1: 蓄力（island.crouch → launch）
    island.classList.add('crouch');
    setTimeout(function() {
      island.classList.remove('crouch');
      island.classList.add('launch');
    }, Math.round(T.crouch * 0.7));

    // 段 2: 掉落（island 隐藏 + 3D pet 显现 + 物理 setVelocity）
    setTimeout(function() {
      island.classList.remove('launch');
      island.classList.add('hidden');
      Body.setPosition(catBody, { x: NOTCH_CX, y: NOTCH_H + 4 });
      Body.setVelocity(catBody, {
        x: (Math.random() - 0.5) * 4,
        y: PET_LEVEL === 4 ? 0.4 : 2.5, // 飞龙轻飘
      });
      Body.setAngularVelocity(catBody, (Math.random() - 0.5) * 0.06);
      if (!world.bodies.includes(catBody)) {
        World.add(world, catBody);
      }
      petCat.classList.add('visible');
      // 显示 3D 宠物
      if (window.__pet3DSetVisible) window.__pet3DSetVisible(true);
      physicsActive = true;
    }, T.crouch);
    cursor = T.crouch;

    // 段 3: 砸屏（落地稳定 + 多次砸击）
    cursor += T.fall;
    setTimeout(function() {
      Body.setAngularVelocity(catBody, 0);
      runSmashSequence();
    }, cursor);

    // 段 4: 碎裂（撒碎片刚体）
    cursor += T.smash;
    setTimeout(function() {
      spawnShards();
    }, cursor);

    // 段 5: 吐字芬芳
    cursor += T.shatter;
    setTimeout(function() {
      showBubble(emoji, message, level);
    }, cursor);

    cursor += T.bubble;
    setTimeout(function() {
      bubble.classList.remove('visible');
    }, cursor);

    // 段 6: 反向起跳 + 清理碎片 + 归位
    setTimeout(function() {
      const dx = NOTCH_CX - catBody.position.x;
      const dy = NOTCH_H - catBody.position.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const speed = Math.min(dist / 60, 18);
      Body.setVelocity(catBody, {
        x: (dx / dist) * speed,
        y: (dy / dist) * speed - 6,
      });
    }, cursor);

    setTimeout(function() {
      cleanupShards();
      physicsActive = false;
      // 隐藏 3D 宠物（淡出由渲染器控制）
      if (window.__pet3DSetVisible) window.__pet3DSetVisible(false);
      petCat.style.transition = 'transform 0.3s var(--ease-spring-out), opacity 0.25s ease-out';
      petCat.style.transform =
        'translate(' + (NOTCH_CX - PET_R) + 'px, ' + (-PET_SIZE) + 'px) scale(0.4)';
      petCat.style.opacity = '0';
    }, cursor + Math.round(T.return * 0.7));

    setTimeout(function() {
      petCat.classList.remove('visible');
      petCat.style.transition = '';
      petCat.style.opacity = '';
      petCat.style.transform = 'translate(-200px, -200px)';
      island.classList.remove('hidden');
      // 重置物理状态
      Body.setPosition(catBody, { x: NOTCH_CX, y: NOTCH_H });
      Body.setVelocity(catBody, { x: 0, y: 0 });
      Body.setAngle(catBody, 0);
      Body.setAngularVelocity(catBody, 0);
      alertBusy = false;
    }, cursor + T.return);
  }

  // ===== Public API =====
  window.setCatState = function(catState) {
    const cats = document.querySelectorAll('.cat');
    cats.forEach(function(cat) {
      cat.classList.remove('alert', 'happy', 'sleepy');
      if (catState === 'focus' || catState === 'alert') cat.classList.add('alert');
      else if (catState === 'happy') cat.classList.add('happy');
      else if (catState === 'sleepy') cat.classList.add('sleepy');
    });
  };

  window.updateFocusTimer = function(remaining, total, elapsedToday) {
    if (currentState !== 'focus' && !alertBusy) {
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

  // 通知 alert：触发桌面灵宠跳出 + 气泡
  window.showAlert = function(emoji, message, level) {
    startAlertSequence(emoji, message, level || 2);
  };
  window.expand = function(emoji, message) {
    window.showAlert(emoji, message, 2);
  };
  // showPanel/collapse 在新形态下退化为空操作（保留 API 兼容）
  window.showPanel = function() { /* deprecated */ };
  window.collapse = function() { /* deprecated, alert 自带回收 */ };

  window.updateStats = function(focusTime) {
    document.getElementById('idleStats').textContent = focusTime;
  };

  // Initialize
  document.getElementById('focusRing').style.strokeDasharray = CIRCUMFERENCE.toFixed(2);
  document.getElementById('focusRing').style.strokeDashoffset = '0';

  // Theme API: called from main process via executeJavaScript
  window.setTheme = function(isDark) {
    if (isDark) {
      document.documentElement.classList.remove('theme-light');
    } else {
      document.documentElement.classList.add('theme-light');
    }
  };
})();
</script>
</body>
</html>`;
}

/** 当前 PetSpec 总时长（ms）— 用于计算队列缓冲 */
function getCurrentPetTotalMs(): number {
  const t = getPetSpec(currentPetLevel).timeline;
  return t.crouch + t.fall + t.smash + t.shatter + t.bubble + t.return;
}

/** 桌面灵宠通知：触发猫咪跳出+砸屏+碎裂+气泡+跳回完整循环（时长按当前 PetSpec 动态） */
function expandNotchWithAlert(alert: CatAlert): void {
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

  // 注入 showAlert：HTML 内的 startAlertSequence 自带六段完整时间轴
  const escapedMsg = alert.message.replace(/'/g, "\\'").replace(/\n/g, ' ');
  const escapedEmoji = alert.emoji.replace(/'/g, "\\'");
  notchWindow.webContents.executeJavaScript(
    `showAlert('${escapedEmoji}', '${escapedMsg}', ${alert.level})`
  ).catch(() => {});

  // 总时长 + 200ms 缓冲，按当前灵宠等级动态计算（Lv1 ~8.2s / Lv4 ~12.3s）
  const bufferMs = getCurrentPetTotalMs() + 200;
  notchExpandTimer = setTimeout(() => {
    notchExpandTimer = null;
    if (notchAlertQueue.length > 0) {
      const next = notchAlertQueue.shift()!;
      expandNotchWithAlert(next);
    }
  }, bufferMs);
}

/** 触发灵宠变身：3D宠物蓄力动画 → morphing → 占3/4屏大型灵宠（Three.js WebGL + GSAP 动画）*/
async function triggerSpiritPet(): Promise<void> {
  if (!notchWindow || notchWindow.isDestroyed()) {
    createNotchWindow();
    setTimeout(() => triggerSpiritPet(), 400);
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

  // 触发 3D 宠物蓄力动画（颤抖+发光+缩小），完成后再启动 spirit-pet morph
  const chargeDuration = spiritSpec.morphTimeline.charge;
  const chargeJS = `
    (function() {
      if (window.__pet3DCharge && window.__pet3DActive) {
        window.__pet3DSetVisible && window.__pet3DSetVisible(true);
        window.__pet3DCharge(${chargeDuration}, function() {
          // charge 完成后隐藏 petCat 参考体
          var petEl = document.getElementById('petCat');
          if (petEl) petEl.style.opacity = '0';
        });
      } else {
        // 3D 渲染器未就绪，直接隐藏 petCat
        var petEl = document.getElementById('petCat');
        if (petEl) {
          petEl.style.transition = 'opacity 0.3s';
          petEl.style.opacity = '0';
        }
      }
    })();
  `;
  notchWindow.webContents.executeJavaScript(chargeJS).catch(() => {});

  // 在蓄力动画结束后注入 spirit-pet morph 动画
  const modelBase64 = loadSpiritModelData(currentPetLevel);
  setTimeout(() => {
    if (!notchWindow || notchWindow.isDestroyed()) return;
    const inlineJS = buildSpiritPetInlineJS(screenW, screenH, spiritSpec, modelBase64);
    notchWindow.webContents.executeJavaScript(inlineJS).catch((err) => {
      console.error('[SpiritPet] executeJavaScript failed:', err);
    });
  }, chargeDuration);

  console.log(`[SpiritPet] triggered: Lv${currentPetLevel} ${spiritSpec.spiritName} (charge=${chargeDuration}ms + ${getSpiritPetDuration(currentPetLevel)}ms)`);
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

  // 200ms 延迟后重建（让 OS 完成销毁，避免同帧 destroy+create 白闪）
  setTimeout(() => {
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
