import { HelperBridge } from './helper-bridge';
import { FlowStateMachine } from './flow-state-machine';
import { CatAdvisor } from './cat-advisor';
import { ScreenshotService } from './screenshot-service';
import { AgentTaskMonitor } from './agent-task-monitor';
import { FridayBridge } from './friday-bridge';
import { ReportScheduler } from './report-scheduler';
import { evaluateFlowState } from './ai-service';
// import { GitTracker } from './git-tracker';
import {
  insertWindowEvent, insertKeyboardEvent, insertAppSwitchEvent,
  insertMouseEvent, insertBrowserUrlEvent, insertSystemEvent,
  insertScreenLockEvent, insertClipboardEvent,
} from './database';
import {
  WindowFocusEvent, KeyboardRhythmEvent, AppSwitchEvent,
  MouseActivityEvent, BrowserUrlEvent, SystemStateEvent,
  ScreenLockEvent, ClipboardFlowEvent, CatAlert, ScreenshotInsight,
  FlowEvaluator, AgentTaskAnomaly, AgentTaskEntry,
  // GitSnapshot,
} from '../shared/types';

/**
 * 数据采集管理器
 * 协调所有信号源：HelperBridge + ScreenshotService + GitTracker → FlowStateMachine + CatAdvisor
 */
export class Collector {
  private helperBridge: HelperBridge;
  private flowMachine: FlowStateMachine;
  private advisor: CatAdvisor;
  private screenshotService: ScreenshotService;
  private taskMonitor: AgentTaskMonitor;
  private fridayBridge: FridayBridge | null = null;
  private reportScheduler: ReportScheduler | null = null;
  // private gitTracker: GitTracker;
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private patrolTimeout: ReturnType<typeof setTimeout> | null = null;
  private tickCount: number = 0;
  private onAlert: ((alert: CatAlert) => void) | null = null;
  /** 今日目标（晨间规划设定，供猫咪基于目标主动提醒） */
  private dayGoals: string[] = [];
  /** Overlay 通知开关 */
  private overlayNotificationEnabled: boolean = true;

  constructor(fridayBridge?: FridayBridge) {
    this.helperBridge = new HelperBridge();
    this.flowMachine = new FlowStateMachine();
    this.advisor = new CatAdvisor(this.flowMachine);
    this.screenshotService = new ScreenshotService();
    this.taskMonitor = new AgentTaskMonitor();
    this.fridayBridge = fridayBridge || null;
    // this.gitTracker = new GitTracker();

    // 注入 LLM 心流评估器
    const flowEvaluator: FlowEvaluator = { evaluate: (ctx) => evaluateFlowState(ctx) };
    this.flowMachine.setFlowEvaluator(flowEvaluator);

    // AgentTask 异常 → CatAdvisor 事件
    this.taskMonitor.setAnomalyHandler((anomaly: AgentTaskAnomaly) => {
      this.advisor.onAgentTaskAnomaly(anomaly);
    });
    this.taskMonitor.setCompletionHandler((task: AgentTaskEntry) => {
      this.advisor.onAgentTaskCompleted(task);
    });
  }

  getFlowMachine(): FlowStateMachine { return this.flowMachine; }
  getAdvisor(): CatAdvisor { return this.advisor; }
  getScreenshotService(): ScreenshotService { return this.screenshotService; }
  getTaskMonitor(): AgentTaskMonitor { return this.taskMonitor; }

  setAlertHandler(handler: (alert: CatAlert) => void): void {
    this.onAlert = handler;
  }

  /** 注入 ReportScheduler 以便转发 idle 信号 */
  setReportScheduler(scheduler: ReportScheduler): void {
    this.reportScheduler = scheduler;
  }

  /** 设置今日目标（晨间规划） */
  setDayGoals(goals: string[]): void {
    this.dayGoals = goals;
  }

  /** 获取今日目标 */
  getDayGoals(): string[] {
    return this.dayGoals;
  }

  /** 设置 Overlay 通知开关 */
  setOverlayNotificationEnabled(enabled: boolean): void {
    this.overlayNotificationEnabled = enabled;
  }

  /** 获取 Overlay 通知开关状态 */
  getOverlayNotificationEnabled(): boolean {
    return this.overlayNotificationEnabled;
  }

  /** 触发测试 alert（供调试用） */
  emitTestAlert(): void {
    if (this.onAlert) {
      this.onAlert({
        level: 2,
        message: '你已经连续工作 45 分钟了喵~ 站起来活动一下吧！',
        emoji: '🐱',
        timestamp: Date.now(),
      });
    }
  }

  async start(): Promise<void> {
    try {
      // 注入 friday 可达性探针给 cat-advisor（心流转换 alert 灰度门控用，design.md §二 X.2）。
      // 必须在 setupHelperEvents（可能触发 flowMachine.stateChange）之前注入。
      this.advisor.setFridayReachableCheck(() => this.fridayBridge?.isReachable() ?? false);

      this.setupHelperEvents();
      this.setupScreenshotEvents();
      // this.setupGitEvents();
      this.setupAdvisorAlerts();

      await this.helperBridge.start();
      // screenshotService.start 可能 async；catch 防止 fire-and-forget 抛错变 unhandled
      void Promise.resolve(this.screenshotService.start()).catch((e) =>
        console.error('[Collector] screenshotService.start failed:', e instanceof Error ? e.message : String(e))
      );
      // this.gitTracker.start();
      this.startFlowTick();

      console.log('[Collector] Started (all signal sources)');
    } catch (e) {
      console.error('[Collector] start failed:', e instanceof Error ? e.message : String(e));
      throw e; // 交 index.ts whenReady().catch 处理
    }
  }

  stop(): void {
    // 每个 stop 独立 try/catch，避免某一项抛错阻塞后续清理
    try { this.flowMachine.stop(); } catch (e) { console.error('[Collector] flowMachine.stop failed:', e); }
    try { this.helperBridge.stop(); } catch (e) { console.error('[Collector] helperBridge.stop failed:', e); }
    try { this.screenshotService.stop(); } catch (e) { console.error('[Collector] screenshotService.stop failed:', e); }
    // this.gitTracker.stop();
    try { this.advisor.stop(); } catch (e) { console.error('[Collector] advisor.stop failed:', e); }
    // 移除心流状态监听，避免 stop 后 listener 仍在
    try { this.flowMachine.removeAllListeners('stateChange'); } catch { /* ignore */ }
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    if (this.patrolTimeout) {
      clearTimeout(this.patrolTimeout);
      this.patrolTimeout = null;
    }
    console.log('[Collector] Stopped');
  }

  // ===== Helper Bridge 事件（系统级采集） =====

  private setupHelperEvents(): void {
    this.helperBridge.on('window_focus', (event: WindowFocusEvent) => {
      insertWindowEvent(event.timestamp, event.appName, event.windowTitle, event.bundleId);
      this.flowMachine.onWindowFocus(event.bundleId);
      // 通过窗口标题动态发现 Git 项目（已暂停）
      // this.gitTracker.addFromWindowTitle(event.windowTitle, event.bundleId);
    });

    this.helperBridge.on('keyboard_rhythm', (event: KeyboardRhythmEvent) => {
      insertKeyboardEvent(event.timestamp, event.keyCount, event.intervalMs);
      this.flowMachine.onKeyboardRhythm(event.keyCount);
    });

    this.helperBridge.on('app_switch', (event: AppSwitchEvent) => {
      insertAppSwitchEvent(event.timestamp, event.fromApp, event.toApp, event.fromBundleId, event.toBundleId);
      this.advisor.onAppSwitch(event.fromBundleId, event.toBundleId);
      // 记录带名称的切换事件，供 LLM 心流评估使用
      this.flowMachine.recordAppSwitch(event.fromApp, event.toApp);
    });

    this.helperBridge.on('mouse_activity', (event: MouseActivityEvent) => {
      insertMouseEvent(event.timestamp, event.movePixels, event.moveCount, event.clickCount, event.scrollDeltaY);
    });

    this.helperBridge.on('browser_url', (event: BrowserUrlEvent) => {
      insertBrowserUrlEvent(event.timestamp, event.url, event.domain, event.browserApp, event.browserBundleId);
      this.advisor.onBrowserUrl(event.domain);
      // 将浏览器 URL 注入心流状态机，支持 URL 级别的深度工作判定
      this.flowMachine.onBrowserUrl(event.domain);
    });

    this.helperBridge.on('system_state', (event: SystemStateEvent) => {
      insertSystemEvent(event.timestamp, event.idleSeconds, event.screenCount, event.batteryLevel, event.isCharging, event.micInUse);
      this.screenshotService.setIdleSeconds(event.idleSeconds);
      this.advisor.onSystemState(event.idleSeconds, event.batteryLevel, event.isCharging, event.micInUse);
      // 转发 idle 信号给日报调度器（动态触发）
      if (this.reportScheduler) {
        this.reportScheduler.updateIdleSeconds(event.idleSeconds);
      }
    });

    this.helperBridge.on('screen_lock', (event: ScreenLockEvent) => {
      insertScreenLockEvent(event.timestamp, event.isLocked);
    });

    this.helperBridge.on('clipboard_flow', (event: ClipboardFlowEvent) => {
      insertClipboardEvent(event.timestamp, event.sourceApp, event.sourceBundleId, event.contentType, event.contentLength);
    });

    // Swift Helper 截屏完成后触发
    this.helperBridge.on('screenshot_ready', (payload: { timestamp: number; filePath: string; error?: string }) => {
      this.screenshotService.onScreenshotReady(payload);
    });

    // 截屏被黑名单拦截
    this.helperBridge.on('screenshot_skipped', (payload: { timestamp: number; reason: string }) => {
      console.log(`[Collector] Screenshot skipped: ${payload.reason}`);
    });

    // TODO: 用户要求暂停心流事件推送给 friday (2026-07-01)
    // // FridayBridge: 监听心流状态变化并转发
    // if (this.fridayBridge) {
    //   this.flowMachine.on('stateChange', (change) => {
    //     const workspaceDir = process.cwd();
    //     const event = this.fridayBridge!.buildFlowStateChangeEvent(change, workspaceDir);
    //     this.fridayBridge!.publishEvent(event);
    //   });
    // }
  }

  // ===== 截屏理解事件 =====

  private setupScreenshotEvents(): void {
    this.screenshotService.on('insight', (insight: ScreenshotInsight) => {
      this.advisor.onScreenshotInsight(
        insight,
        this.screenshotService.getConsecutiveEntertainmentCount(),
        this.screenshotService.getConsecutiveErrorCount(),
      );
      // 将截屏上下文注入心流状态机，供 LLM 评估使用
      const summaries = this.screenshotService.getRecentInsightSummaries();
      this.flowMachine.updateInsightContext(insight, summaries);

      // FridayBridge: 转发截屏理解事件
      if (this.fridayBridge) {
        const workspaceDir = process.cwd();
        const event = this.fridayBridge.buildScreenshotInsightEvent(insight, workspaceDir);
        this.fridayBridge.publishEvent(event);
      }
    });
  }

  // ===== Git 追踪事件 =====

  // private setupGitEvents(): void {
  //   this.gitTracker.on('large_uncommitted', (snapshot: GitSnapshot) => {
  //     this.advisor.onLargeUncommitted(snapshot);
  //   });
  // }

  // ===== 猫咪提示输出 =====

  private setupAdvisorAlerts(): void {
    this.advisor.on('alert', (alert: CatAlert) => {
      console.log(`[CatAlert] ${alert.emoji} Level ${alert.level}: ${alert.message}`);
      if (this.onAlert) {
        this.onAlert(alert);
      }
    });
  }

  private startFlowTick(): void {
    // 启动后 60 秒执行首次巡检，不等 5 分钟（patrol 可能 async，catch 防 unhandled）
    this.patrolTimeout = setTimeout(() => {
      this.patrolTimeout = null;
      void Promise.resolve(this.taskMonitor.patrol()).catch((e) =>
        console.error('[Collector] patrol failed:', e instanceof Error ? e.message : String(e))
      );
    }, 60 * 1000);

    this.tickInterval = setInterval(() => {
      try {
        this.flowMachine.tick();
        this.tickCount++;
        // 每 10 次 tick（约 5 分钟）巡检一次 AgentTask
        if (this.tickCount % 10 === 0) {
          void Promise.resolve(this.taskMonitor.patrol()).catch((e) =>
            console.error('[Collector] patrol failed:', e instanceof Error ? e.message : String(e))
          );
        }
      } catch (e) {
        console.error('[Collector] tick failed:', e instanceof Error ? e.message : String(e));
      }
    }, 30 * 1000);
  }
}
