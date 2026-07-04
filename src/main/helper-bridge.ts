import net from 'net';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { app } from 'electron';
import { EventEmitter } from 'events';
import {
  HelperMessage, WindowFocusEvent, KeyboardRhythmEvent, AppSwitchEvent,
  MouseActivityEvent, BrowserUrlEvent, SystemStateEvent, ScreenLockEvent, ClipboardFlowEvent,
} from '../shared/types';
import { getDataDir } from './database';

const SOCKET_PATH = path.join(getDataDir(), 'helper.sock');

/**
 * Swift Helper 桥接层
 * 负责启动 Swift Helper 进程并通过 Unix Domain Socket 接收采集数据
 */
export class HelperBridge extends EventEmitter {
  private helperProcess: ChildProcess | null = null;
  private socketServer: net.Server | null = null;
  private clientSocket: net.Socket | null = null;
  private buffer: string = '';
  // 模拟模式所有 timer（setInterval + 递归 setTimeout），stop() 时统一清理
  private simTimerIds: Set<NodeJS.Timeout> = new Set();
  private restartCount = 0;

  async start(): Promise<void> {
    await this.startSocketServer();
    this.startHelperProcess();
  }

  private startSocketServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      // 清理残留 socket 文件
      const fs = require('fs');
      if (fs.existsSync(SOCKET_PATH)) {
        fs.unlinkSync(SOCKET_PATH);
      }

      this.socketServer = net.createServer((socket) => {
        console.log('[HelperBridge] Swift Helper connected');
        // 覆盖旧 socket 前先 destroy，避免半开/僵尸连接泄漏
        this.clientSocket?.destroy();
        this.clientSocket = socket;

        socket.on('data', (data) => this.handleData(data));
        socket.on('end', () => {
          console.log('[HelperBridge] Swift Helper disconnected');
          this.clientSocket = null;
        });
        socket.on('error', (err) => {
          console.error('[HelperBridge] Socket error:', err.message);
        });
      });

      // listen 成功前 reject，成功后改仅日志（Promise 已 settle 不能再 reject）
      let settled = false;
      const onErr = (err: Error) => {
        if (!settled) { settled = true; reject(err); return; }
        console.error('[HelperBridge] server error:', err.message);
      };
      this.socketServer.on('error', onErr);

      this.socketServer.listen(SOCKET_PATH, () => {
        console.log('[HelperBridge] Socket server listening at', SOCKET_PATH);
        settled = true;
        resolve();
      });
    });
  }

  private startHelperProcess(): void {
    const helperPath = this.getHelperPath();
    const fs = require('fs');

    if (!fs.existsSync(helperPath)) {
      console.warn('[HelperBridge] Swift Helper not found at', helperPath);
      console.warn('[HelperBridge] Starting in simulation mode for development');
      this.startSimulationMode();
      return;
    }

    this.helperProcess = spawn(helperPath, [SOCKET_PATH], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // spawn 失败（ENOENT/EACCES/PATH 缺失等）时 Node 抛 ERR_UNHANDLED_ERROR 致主进程崩，必须捕获
    this.helperProcess.on('error', (err) => {
      console.error('[HelperBridge] spawn error:', err.message, '— falling back to simulation mode');
      this.helperProcess = null;
      this.startSimulationMode();
    });

    this.helperProcess.stdout?.on('data', (data) => {
      console.log('[SwiftHelper]', data.toString().trim());
    });

    this.helperProcess.stderr?.on('data', (data) => {
      console.error('[SwiftHelper ERROR]', data.toString().trim());
    });

    this.helperProcess.on('exit', (code, signal) => {
      console.log('[HelperBridge] Swift Helper exited code=', code, 'signal=', signal);
      this.helperProcess = null;
      // 信号杀死（SIGKILL/SIGSEGV）时 code===null 但 signal 非空，也需重启
      const crashed = (code !== 0 && code !== null) || (signal !== null && signal !== undefined);
      if (!crashed) {
        this.restartCount = 0; // 正常退出重置
        return;
      }
      this.restartCount += 1;
      if (this.restartCount > 5) {
        console.error('[HelperBridge] restart limit (5) reached, stop restarting');
        return;
      }
      // 指数退避，上限 30s，避免崩溃循环每 5s 永久重试
      const delay = Math.min(5000 * this.restartCount, 30000);
      setTimeout(() => this.startHelperProcess(), delay);
    });
  }

  private getHelperPath(): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'AgentDispatcherHelper');
    }
    return path.join(app.getAppPath(), 'resources', 'AgentDispatcherHelper');
  }

  /**
   * 开发模式下的模拟数据生成
   * 当 Swift Helper 未编译时，生成模拟事件流用于开发调试
   */
  private startSimulationMode(): void {
    const simulatedApps = [
      { name: 'Visual Studio Code', bundleId: 'com.microsoft.VSCode', title: 'main.ts — agent-dispatcher' },
      { name: 'Google Chrome', bundleId: 'com.google.Chrome', title: 'Stack Overflow - How to...' },
      { name: 'DingTalk', bundleId: 'com.alibaba.DingTalkMac', title: '技术群' },
      { name: 'Terminal', bundleId: 'com.apple.Terminal', title: 'zsh — agent-dispatcher' },
      { name: 'Finder', bundleId: 'com.apple.finder', title: 'Documents' },
    ];

    let currentAppIndex = 0;
    let lastApp = simulatedApps[0];

    // 模拟窗口焦点事件（每 3 秒）
    this.simTimerIds.add(setInterval(() => {
      const currentApp = simulatedApps[currentAppIndex];
      const event: WindowFocusEvent = {
        timestamp: Date.now(),
        appName: currentApp.name,
        windowTitle: currentApp.title,
        bundleId: currentApp.bundleId,
      };
      this.emit('window_focus', event);
    }, 3000));

    // 模拟键盘节奏事件（每 5 秒）
    this.simTimerIds.add(setInterval(() => {
      const currentApp = simulatedApps[currentAppIndex];
      const isDeepWork = ['com.microsoft.VSCode', 'com.apple.Terminal'].includes(currentApp.bundleId);
      const event: KeyboardRhythmEvent = {
        timestamp: Date.now(),
        keyCount: isDeepWork ? Math.floor(Math.random() * 30) + 10 : Math.floor(Math.random() * 5),
        intervalMs: isDeepWork ? Math.floor(Math.random() * 200) + 50 : Math.floor(Math.random() * 1000) + 500,
      };
      this.emit('keyboard_rhythm', event);
    }, 5000));

    // 模拟 App 切换事件（随机 10-30 秒）
    const scheduleSwitch = () => {
      const delayMs = (Math.floor(Math.random() * 20) + 10) * 1000;
      this.simTimerIds.add(setTimeout(() => {
        const previousApp = simulatedApps[currentAppIndex];
        currentAppIndex = (currentAppIndex + 1) % simulatedApps.length;
        const nextApp = simulatedApps[currentAppIndex];

        const event: AppSwitchEvent = {
          timestamp: Date.now(),
          fromApp: previousApp.name,
          toApp: nextApp.name,
          fromBundleId: previousApp.bundleId,
          toBundleId: nextApp.bundleId,
        };
        this.emit('app_switch', event);
        lastApp = nextApp;
        scheduleSwitch();
      }, delayMs));
    };
    scheduleSwitch();

    // 模拟鼠标活动事件（每 10 秒）
    this.simTimerIds.add(setInterval(() => {
      const event: MouseActivityEvent = {
        timestamp: Date.now(),
        movePixels: Math.floor(Math.random() * 5000) + 500,
        moveCount: Math.floor(Math.random() * 100) + 10,
        clickCount: Math.floor(Math.random() * 20),
        scrollDeltaY: Math.floor(Math.random() * 500),
      };
      this.emit('mouse_activity', event);
    }, 10000));

    // 模拟浏览器 URL 事件（每 15 秒，仅当在 Chrome 时）
    const simulatedUrls = [
      { url: 'https://stackoverflow.com/questions/12345', domain: 'stackoverflow.com' },
      { url: 'https://github.com/user/agent-dispatcher/pulls', domain: 'github.com' },
      { url: 'https://developer.mozilla.org/en-US/docs/Web', domain: 'developer.mozilla.org' },
      { url: 'https://weibo.com/feed', domain: 'weibo.com' },
    ];
    let urlIndex = 0;
    this.simTimerIds.add(setInterval(() => {
      const currentApp = simulatedApps[currentAppIndex];
      if (currentApp.bundleId === 'com.google.Chrome') {
        const simUrl = simulatedUrls[urlIndex % simulatedUrls.length];
        urlIndex++;
        const event: BrowserUrlEvent = {
          timestamp: Date.now(),
          url: simUrl.url,
          domain: simUrl.domain,
          browserApp: 'Google Chrome',
          browserBundleId: 'com.google.Chrome',
        };
        this.emit('browser_url', event);
      }
    }, 15000));

    // 模拟系统状态事件（每 30 秒）
    this.simTimerIds.add(setInterval(() => {
      const event: SystemStateEvent = {
        timestamp: Date.now(),
        idleSeconds: Math.floor(Math.random() * 10),
        screenCount: 1,
        batteryLevel: Math.max(20, 100 - Math.floor(Date.now() / 60000) % 80),
        isCharging: true,
        micInUse: false,
      };
      this.emit('system_state', event);
    }, 30000));

    console.log('[HelperBridge] Simulation mode started (all signal sources)');
  }

  private handleData(data: Buffer): void {
    this.buffer += data.toString();
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message: HelperMessage = JSON.parse(line);
        this.emit(message.type, message.payload);
      } catch (error) {
        console.error('[HelperBridge] Failed to parse message:', line);
      }
    }
  }

  stop(): void {
    // 清理模拟模式所有 timer，避免 stop 后继续向已停 bridge emit 事件
    for (const id of this.simTimerIds) {
      clearInterval(id);
      clearTimeout(id);
    }
    this.simTimerIds.clear();
    if (this.helperProcess) {
      this.helperProcess.kill('SIGTERM');
      this.helperProcess = null;
    }
    if (this.clientSocket) {
      this.clientSocket.destroy();
      this.clientSocket = null;
    }
    if (this.socketServer) {
      this.socketServer.close();
      this.socketServer = null;
    }
  }
}
