import { EventEmitter } from 'events';
import {
  FlowState, FlowStateChange, FlowEvaluator, FlowEvalContext,
  ScreenshotInsight, DEEP_WORK_BUNDLE_IDS, IM_BUNDLE_IDS,
  BROWSER_BUNDLE_IDS, DEEP_WORK_DOMAINS,
} from '../shared/types';
import { insertFlowSession, endFlowSession } from './database';

/** 心流状态机配置 */
const CONFIG = {
  /** 进入心流所需的连续深度工作秒数 */
  flowEntryThresholdSec: 15 * 60,
  /** 热身阶段持续秒数 */
  warmUpDurationSec: 5 * 60,
  /** 判定分心的窗口切换次数阈值（5 分钟内） */
  distractionSwitchThreshold: 8,
  /** 分心状态超时后回到空闲（秒） */
  distractionTimeoutSec: 10 * 60,
  /** 恢复期持续秒数 */
  recoveryDurationSec: 5 * 60,
  /** IM 切换宽限期（秒）：心流中短暂查看 IM 不算中断 */
  imGracePeriodSec: 30,
  /** LLM 评估最小间隔（毫秒），避免密集调用 */
  evalMinIntervalMs: 15 * 1000,
};

/** 应用切换记录（带应用名称，供 LLM 评估使用） */
interface AppSwitchRecord {
  timestamp: number;
  fromApp: string;
  toApp: string;
}

/**
 * 心流状态机
 * 追踪用户的工作状态：idle → warming_up → in_flow → distracted → recovering → idle/warming_up
 * 支持 LLM 智能评估：在关键转换点调用 FlowEvaluator 生成语义化心流描述
 */
export class FlowStateMachine extends EventEmitter {
  private currentState: FlowState = 'idle';
  private stateEnteredAt: number = Date.now();
  private currentBundleId: string = '';
  private recentSwitches: number[] = [];
  private currentFlowSessionId: number | null = null;
  private flowInterruptions: number = 0;
  private flowStartTime: number = 0;
  /** IM 宽限期定时器 */
  private imGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private inImGracePeriod: boolean = false;

  /** LLM 心流评估器 */
  private flowEvaluator: FlowEvaluator | null = null;
  /** 当前心流的语义描述 */
  private flowDescription: string = '';
  /** 最近的应用切换记录（带名称，供 LLM 上下文） */
  private recentAppSwitches: AppSwitchRecord[] = [];
  /** 最新截屏分析结果（由外部注入） */
  private latestInsight: ScreenshotInsight | null = null;
  /** 最近截屏分析摘要（由外部注入） */
  private recentInsightSummaries: Array<{ time: string; activity: string; detail: string; project: string | null }> = [];
  /** 上一次 LLM 评估时间 */
  private lastEvalTime: number = 0;
  /** 是否正在进行 LLM 评估（防重入） */
  private isEvaluating: boolean = false;
  /** tick 已触发评估但尚未完成，阻止重复触发 */
  private pendingFlowEntry: boolean = false;
  /** debounce 计数器：连续满足心流进入条件的 tick 次数（需 >= 2 才触发 LLM） */
  private flowEntryDebounceCount: number = 0;
  /** 当前浏览器活跃域名（由外部注入，用于 URL 级别深度工作判定） */
  private currentBrowserDomain: string = '';
  /** 浏览器 bundleId 集合（缓存） */
  private browserBundleIdSet = new Set(BROWSER_BUNDLE_IDS);
  /** 深度工作域名集合（缓存） */
  private deepWorkDomainSet = new Set(DEEP_WORK_DOMAINS);

  getState(): FlowState {
    return this.currentState;
  }

  getStateDurationMinutes(): number {
    return (Date.now() - this.stateEnteredAt) / 60000;
  }

  getFlowDurationMinutes(): number {
    if (this.currentState !== 'in_flow') return 0;
    return (Date.now() - this.flowStartTime) / 60000;
  }

  getFlowDescription(): string {
    return this.flowDescription;
  }

  /** 注入 LLM 评估器 */
  setFlowEvaluator(evaluator: FlowEvaluator): void {
    this.flowEvaluator = evaluator;
  }

  /** 外部注入最新截屏分析结果，供 LLM 评估使用 */
  updateInsightContext(insight: ScreenshotInsight, summaries: Array<{ time: string; activity: string; detail: string; project: string | null }>): void {
    this.latestInsight = insight;
    this.recentInsightSummaries = summaries;
  }

  /**
   * 外部注入当前浏览器 URL 域名。
   * 当浏览器为焦点窗口且域名属于深度工作域名时，视为深度工作应用。
   */
  onBrowserUrl(domain: string): void {
    this.currentBrowserDomain = domain;

    // 如果当前焦点是浏览器，且新域名是深度工作域名，重新评估状态
    if (this.browserBundleIdSet.has(this.currentBundleId)) {
      const isDeepWork = this.isDomainDeepWork(domain);
      if (isDeepWork && this.currentState === 'idle') {
        this.transitionTo('warming_up', `浏览器访问深度工作域名: ${domain}`);
      }
    }
  }

  /** 判断当前 bundleId 是否为深度工作应用（含浏览器 URL 判定） */
  private isCurrentAppDeepWork(bundleId: string): boolean {
    if (DEEP_WORK_BUNDLE_IDS.includes(bundleId)) return true;
    // 浏览器 + 深度工作域名 = 深度工作
    if (this.browserBundleIdSet.has(bundleId) && this.isDomainDeepWork(this.currentBrowserDomain)) {
      return true;
    }
    return false;
  }

  /** 检查域名是否属于深度工作域名（支持子域名匹配） */
  private isDomainDeepWork(domain: string): boolean {
    if (!domain) return false;
    for (const deepDomain of this.deepWorkDomainSet) {
      if (domain === deepDomain || domain.endsWith('.' + deepDomain)) {
        return true;
      }
    }
    return false;
  }

  /** 应用退出时调用，保存正在进行的心流会话 */
  stop(): void {
    this.clearImGraceTimer();
    this.endCurrentFlowSession();
  }

  /** 记录应用切换（带名称，供 LLM 使用） */
  recordAppSwitch(fromApp: string, toApp: string): void {
    this.recentAppSwitches.push({ timestamp: Date.now(), fromApp, toApp });
    // 只保留最近 5 分钟
    const cutoff = Date.now() - 5 * 60 * 1000;
    this.recentAppSwitches = this.recentAppSwitches.filter(r => r.timestamp > cutoff);
  }

  /** 处理窗口焦点变更 */
  onWindowFocus(bundleId: string): void {
    const previousBundleId = this.currentBundleId;
    this.currentBundleId = bundleId;

    if (previousBundleId && previousBundleId !== bundleId) {
      this.recentSwitches.push(Date.now());
      this.pruneOldSwitches();
    }

    const isDeepWorkApp = this.isCurrentAppDeepWork(bundleId);
    const isImApp = IM_BUNDLE_IDS.includes(bundleId);

    switch (this.currentState) {
      case 'idle':
        if (isDeepWorkApp) {
          this.transitionTo('warming_up', `开始使用 ${bundleId}`);
        }
        break;

      case 'warming_up':
        if (isImApp || this.isSwitchingTooFast()) {
          this.transitionTo('idle', isImApp ? '切换到 IM 应用' : '窗口切换过于频繁');
        }
        break;

      case 'in_flow':
        if (isImApp) {
          this.startImGracePeriod(bundleId);
        } else if (this.inImGracePeriod && isDeepWorkApp) {
          this.clearImGraceTimer();
          console.log('[FlowState] IM 宽限期内切回，心流保持');
        } else if (this.isSwitchingTooFast()) {
          this.clearImGraceTimer();
          this.flowInterruptions++;
          this.requestFlowExitEval('窗口切换过于频繁');
        }
        break;

      case 'distracted':
        if (isDeepWorkApp) {
          this.transitionTo('recovering', '回到深度工作应用');
        }
        break;

      case 'recovering':
        if (isImApp || this.isSwitchingTooFast()) {
          this.transitionTo('distracted', '恢复期再次被打断');
        }
        break;
    }
  }

  /** 处理键盘节奏 */
  onKeyboardRhythm(keyCount: number): void {
    const hasActiveTyping = keyCount > 5;

    if (this.currentState === 'warming_up' && hasActiveTyping) {
      const durationSec = (Date.now() - this.stateEnteredAt) / 1000;
      if (durationSec >= CONFIG.warmUpDurationSec) {
        this.requestFlowEntryEval('持续深度工作，进入心流');
      }
    }

    if (this.currentState === 'recovering' && hasActiveTyping) {
      const durationSec = (Date.now() - this.stateEnteredAt) / 1000;
      if (durationSec >= CONFIG.recoveryDurationSec) {
        this.requestFlowEntryEval('恢复完成，重新进入心流');
      }
    }
  }

  /** 定期检查（由外部定时器调用，每 30 秒一次） */
  tick(): void {
    const durationSec = (Date.now() - this.stateEnteredAt) / 1000;

    switch (this.currentState) {
      case 'warming_up':
        if (durationSec >= CONFIG.flowEntryThresholdSec && !this.pendingFlowEntry) {
          // Debounce: require consecutive 2 ticks satisfying condition to avoid false positives
          this.flowEntryDebounceCount++;
          if (this.flowEntryDebounceCount >= 2) {
            this.requestFlowEntryEval('持续深度工作达到阈值');
          }
        } else if (durationSec < CONFIG.flowEntryThresholdSec) {
          // Reset debounce if condition no longer met
          this.flowEntryDebounceCount = 0;
        }
        break;

      case 'distracted':
        if (durationSec >= CONFIG.distractionTimeoutSec) {
          this.endCurrentFlowSession();
          this.transitionTo('idle', '分心时间过长');
        }
        break;

      case 'recovering':
        if (durationSec >= CONFIG.recoveryDurationSec && !this.pendingFlowEntry) {
          this.requestFlowEntryEval('恢复期结束，重新进入心流');
        }
        break;
    }
  }

  // ===== LLM 智能评估 =====

  /** 请求 LLM 评估：即将进入心流 */
  private requestFlowEntryEval(fallbackReason: string): void {
    if (this.pendingFlowEntry) return; // 已有评估在进行中

    console.log(`[FlowState] requestFlowEntryEval: canEval=${this.canEval()}, hasEvaluator=${!!this.flowEvaluator}`);
    if (!this.flowEvaluator || !this.canEval()) {
      this.transitionTo('in_flow', fallbackReason);
      return;
    }

    this.pendingFlowEntry = true;
    this.asyncEval('entering_flow', fallbackReason).then(result => {
      console.log(`[FlowState] Entry eval callback: state=${this.currentState}, isInFlow=${result.isInFlow}`);
      if (this.currentState !== 'warming_up' && this.currentState !== 'recovering') return;

      if (result.isInFlow) {
        if (result.flowDescription) {
          this.flowDescription = result.flowDescription;
        }
        const reason = this.flowDescription
          ? `进入心流：${this.flowDescription}`
          : fallbackReason;
        this.transitionTo('in_flow', reason);
      } else if (result.confidence === 'high') {
        console.log(`[FlowState] LLM 否决心流进入: ${result.reasoning}`);
      } else {
        if (result.flowDescription) {
          this.flowDescription = result.flowDescription;
        }
        this.transitionTo('in_flow', fallbackReason);
      }
    }).catch(error => {
      console.error('[FlowState] Entry eval error, fallback:', error);
      // 评估失败时回退进入心流；但 transitionTo 自身若再抛 DB 错会变成 unhandled rejection，
      // 这里包一层 try/catch 降级为仅 log（DB 写已在 transitionTo/endCurrentFlowSession 内 try/catch）。
      try {
        if (this.currentState === 'warming_up' || this.currentState === 'recovering') {
          this.transitionTo('in_flow', fallbackReason);
        }
      } catch (e) {
        console.error('[FlowState] Fallback transitionTo(in_flow) failed:', e instanceof Error ? e.message : String(e));
      }
    }).finally(() => {
      this.pendingFlowEntry = false;
    });
  }

  /** 请求 LLM 评估：即将退出心流 */
  private requestFlowExitEval(fallbackReason: string): void {
    console.log(`[FlowState] requestFlowExitEval: canEval=${this.canEval()}, hasEvaluator=${!!this.flowEvaluator}`);
    if (!this.flowEvaluator || !this.canEval()) {
      this.transitionTo('distracted', fallbackReason);
      return;
    }

    this.asyncEval('exiting_flow', fallbackReason).then(result => {
      console.log(`[FlowState] Exit eval callback: state=${this.currentState}, isInFlow=${result.isInFlow}`);
      if (this.currentState !== 'in_flow') return;

      if (!result.isInFlow) {
        const reason = result.reasoning
          ? `心流中断：${result.reasoning}`
          : fallbackReason;
        this.transitionTo('distracted', reason);
      } else {
        console.log(`[FlowState] LLM 保持心流: ${result.reasoning}`);
        if (result.flowDescription) {
          this.flowDescription = result.flowDescription;
        }
      }
    }).catch(error => {
      console.error('[FlowState] Exit eval error, fallback:', error);
      // 同 requestFlowEntryEval：transitionTo 自身再抛时降级为仅 log，避免 unhandled rejection。
      try {
        if (this.currentState === 'in_flow') {
          this.transitionTo('distracted', fallbackReason);
        }
      } catch (e) {
        console.error('[FlowState] Fallback transitionTo(distracted) failed:', e instanceof Error ? e.message : String(e));
      }
    });
  }

  /** 异步执行 LLM 评估，带超时保护 */
  private async asyncEval(trigger: 'entering_flow' | 'exiting_flow', fallbackReason: string): Promise<{ isInFlow: boolean; confidence: string; flowDescription: string; reasoning: string }> {
    if (this.isEvaluating) {
      return { isInFlow: trigger === 'entering_flow', confidence: 'low', flowDescription: this.buildLocalFallbackDescription(), reasoning: '跳过（评估中）' };
    }

    this.isEvaluating = true;
    this.lastEvalTime = Date.now();

    try {
      const context: FlowEvalContext = {
        currentState: this.currentState,
        stateDurationMinutes: Math.round(this.getStateDurationMinutes()),
        recentSwitches: this.recentAppSwitches.slice(-10),
        latestInsight: this.latestInsight,
        recentInsightSummaries: this.recentInsightSummaries.slice(-5),
        evaluationTrigger: trigger,
      };

      const result = await Promise.race([
        this.flowEvaluator!.evaluate(context),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('eval timeout')), 8000)),
      ]);

      console.log(`[FlowState] LLM eval: isInFlow=${result.isInFlow}, desc="${result.flowDescription}", reason="${result.reasoning}"`);
      return result;
    } catch (error) {
      console.warn('[FlowState] LLM eval failed, using fallback:', error);
      return {
        isInFlow: trigger === 'entering_flow',
        confidence: 'low',
        flowDescription: this.buildLocalFallbackDescription(),
        reasoning: fallbackReason,
      };
    } finally {
      this.isEvaluating = false;
    }
  }

  /** 检查是否可以调用 LLM 评估（频率控制） */
  private canEval(): boolean {
    return Date.now() - this.lastEvalTime >= CONFIG.evalMinIntervalMs;
  }

  /** 本地降级：基于截屏分析生成事情维度的描述 */
  private buildLocalFallbackDescription(): string {
    if (this.latestInsight) {
      const project = this.latestInsight.projectName;
      const detail = this.latestInsight.activityDetail;
      // 优先用项目名（更贴近"在做什么事"）
      if (project) return project;
      if (detail && detail.length <= 20) return detail;
    }
    return '深度工作';
  }

  // ===== 状态转换核心 =====

  private transitionTo(newState: FlowState, reason: string): void {
    const previousState = this.currentState;
    if (previousState === newState) return;

    // 心流开始时记录
    if (newState === 'in_flow') {
      // 无论从 warming_up 还是 recovering 进入，都重置 flowStartTime，
      // 避免 endCurrentFlowSession 把 distracted/recovering 时长计入 duration（stats 膨胀）。
      // recovering→in_flow 沿用既有 currentFlowSessionId（不新建会话行，避免行泄漏）。
      this.flowStartTime = Date.now();
      if (previousState !== 'recovering') {
        this.flowInterruptions = 0;
        // DB 写失败不应阻断状态转换：降级为不追踪会话 id
        try {
          this.currentFlowSessionId = insertFlowSession(Date.now());
        } catch (e) {
          console.error('[FlowState] insertFlowSession failed, degrading session tracking:', e instanceof Error ? e.message : String(e));
          this.currentFlowSessionId = null;
        }
      }
    }

    // 心流结束时保存记录、清空描述
    if (previousState === 'in_flow' && newState !== 'recovering' && newState !== 'distracted') {
      this.endCurrentFlowSession();
      this.flowDescription = '';
    }

    // distracted → idle 也意味着心流结束
    if (previousState === 'distracted' && newState === 'idle') {
      this.endCurrentFlowSession();
      this.flowDescription = '';
    }

    this.currentState = newState;
    this.stateEnteredAt = Date.now();
    this.pendingFlowEntry = false; // 状态已变，重置评估锁
    this.flowEntryDebounceCount = 0; // 重置 debounce 计数

    const change: FlowStateChange = {
      previousState,
      currentState: newState,
      timestamp: Date.now(),
      triggerReason: reason,
      flowDescription: this.flowDescription || undefined,
    };

    console.log(`[FlowState] ${previousState} → ${newState}: ${reason}${this.flowDescription ? ` [${this.flowDescription}]` : ''}`);
    this.emit('stateChange', change);
  }

  /** 启动 IM 宽限期 */
  private startImGracePeriod(imBundleId: string): void {
    if (this.inImGracePeriod) return;
    this.inImGracePeriod = true;
    console.log(`[FlowState] IM 宽限期开始 (${CONFIG.imGracePeriodSec}s): ${imBundleId}`);

    this.imGraceTimer = setTimeout(() => {
      if (this.currentState === 'in_flow' && this.inImGracePeriod) {
        this.inImGracePeriod = false;
        this.imGraceTimer = null;
        this.flowInterruptions++;
        this.requestFlowExitEval(`IM 停留超过 ${CONFIG.imGracePeriodSec} 秒 (${imBundleId})`);
      }
    }, CONFIG.imGracePeriodSec * 1000);
  }

  private clearImGraceTimer(): void {
    this.inImGracePeriod = false;
    if (this.imGraceTimer) {
      clearTimeout(this.imGraceTimer);
      this.imGraceTimer = null;
    }
  }

  private endCurrentFlowSession(): void {
    if (this.currentFlowSessionId !== null && this.flowStartTime > 0) {
      const durationMinutes = Math.round((Date.now() - this.flowStartTime) / 60000);
      // DB 写失败仅 log，不影响状态机继续运转
      try {
        endFlowSession(this.currentFlowSessionId, Date.now(), durationMinutes, this.flowInterruptions);
      } catch (e) {
        console.error('[FlowState] endFlowSession failed, skipping session finalize:', e instanceof Error ? e.message : String(e));
      }
      this.currentFlowSessionId = null;
    }
  }

  private isSwitchingTooFast(): boolean {
    this.pruneOldSwitches();
    return this.recentSwitches.length >= CONFIG.distractionSwitchThreshold;
  }

  private pruneOldSwitches(): void {
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    this.recentSwitches = this.recentSwitches.filter(ts => ts > fiveMinutesAgo);
  }
}
