import { EventEmitter } from 'events';
import OpenAI from 'openai';
import {
  CatAlert, FlowStateChange, ScreenshotInsight, GitSnapshot,
  IM_BUNDLE_IDS, ENTERTAINMENT_DOMAINS,
  AgentTaskAnomaly, AgentTaskEntry,
} from '../shared/types';
import { FlowStateMachine } from './flow-state-machine';
import { getApiKey } from './ai-service';

/** LLM 心跳调用最小间隔（毫秒）：事件触发后至少间隔这么久才调 LLM，避免短时间密集调用 */
const HEARTBEAT_MIN_INTERVAL_MS = 10 * 1000;
/** 上下文事件保留时长（毫秒） */
const CONTEXT_RETENTION_MS = 15 * 60 * 1000;
/** 提示历史保留条数 */
const ALERT_HISTORY_SIZE = 10;

// ===== 心流转换 alert 节流参数（design.md §二 X.1） =====
/** 进心流 / 心流恢复 去重窗：同 flowDescription 在此窗内已弹过则不重复（ms） */
const FLOW_ALERT_DEDUP_MS = 30 * 60 * 1000;
/** 被打断 仅当上一次 in_flow 持续 ≥ 该分钟数才弹（避免状态抖动 flicker 刷屏） */
const FLOW_ALERT_DISTRACT_MIN_FLOW_MIN = 5;
/** 被打断 频率窗：连续被打断时最多每该 ms 数弹一次（聚合高频打断） */
const FLOW_ALERT_DISTRACT_COOLDOWN_MS = 10 * 60 * 1000;

/** 上下文中的单条事件记录 */
interface ContextEvent {
  timestamp: number;
  type: string;
  summary: string;
}

/** 系统快照 */
interface SystemSnapshot {
  idleSeconds: number;
  batteryLevel: number;
  isCharging: boolean;
  micInUse: boolean;
}

/** 提示历史记录 */
export interface AlertRecord {
  timestamp: number;
  message: string;
  level: number;
}

/**
 * 猫咪智能陪伴引擎
 * 基于 LLM 心跳机制，根据实时上下文决策是否发出提示及提示内容
 */
export class CatAdvisor extends EventEmitter {
  private flowMachine: FlowStateMachine;
  private enabled: boolean = true;
  private contextEvents: ContextEvent[] = [];
  private alertHistory: AlertRecord[] = [];
  private systemSnapshot: SystemSnapshot = { idleSeconds: 0, batteryLevel: 100, isCharging: true, micInUse: false };
  private latestInsight: ScreenshotInsight | null = null;
  private lastHeartbeatTime: number = 0;
  private heartbeatPending: boolean = false;
  /** 心跳 LLM/friday 调用进行中锁：防止 awaited 决策期间新事件重入触发并发心跳 */
  private heartbeatInFlight: boolean = false;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMicInUse: boolean = false;
  private lastIdleSeconds: number = 0;
  private consecutiveEntertainment: number = 0;
  private consecutiveErrors: number = 0;
  private pendingGitSnapshot: GitSnapshot | null = null;
  /** 心流状态变更监听器引用（stop 时移除，避免泄漏） */
  private flowStateHandler: ((change: FlowStateChange) => void) | null = null;

  // ===== 心流转换 alert 节流追踪（design.md §二 X.1） =====
  /** 最近一次进入 in_flow 的时间戳（无论是否弹 alert；供"被打断最小持续"判定） */
  private lastFlowEnterTimestamp: number = 0;
  /** 最近一次弹出的"进心流/心流恢复"alert 的 flowDescription（供去重） */
  private lastFlowEnterDesc: string = '';
  /** 最近一次弹出"进心流/心流恢复"alert 的时间戳 */
  private lastFlowEnterAlertTime: number = 0;
  /** 最近一次弹出"被打断"alert 的时间戳（供频率窗） */
  private lastDistractAlertTime: number = 0;
  /**
   * friday 可达性探针（由 collector 注入 FridayBridge.isReachable）。
   * 用于灰度门控（FRIDAY_FLOW_ALERT_MIGRATED=true）：可达→本地抑制信任 friday；
   * 不可达 / 未注入→本地兜底节流规则。默认 false（视为不可达，本地兜底）。
   */
  private fridayReachableCheck: (() => boolean) | null = null;

  constructor(flowMachine: FlowStateMachine) {
    super();
    this.flowMachine = flowMachine;
    this.setupFlowStateListener();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /**
   * 注入 friday 可达性探针（由 collector 在 start 时调用）。
   * 用于心流转换 alert 灰度门控（FRIDAY_FLOW_ALERT_MIGRATED=true 时可达→抑制本地 emit）。
   */
  setFridayReachableCheck(fn: (() => boolean) | null): void {
    this.fridayReachableCheck = fn;
  }

  /** 清理定时器（应用退出时调用） */
  stop(): void {
    this.enabled = false;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatPending = false;
    // 移除心流状态监听器，避免应用退出后仍持有 FlowStateMachine 引用导致泄漏
    if (this.flowStateHandler) {
      this.flowMachine.removeListener('stateChange', this.flowStateHandler);
      this.flowStateHandler = null;
    }
  }

  // ===== 信号接入 =====

  onAppSwitch(_fromBundleId: string, toBundleId: string): void {
    if (!this.enabled) return;
    const isToIm = IM_BUNDLE_IDS.includes(toBundleId);
    const appName = this.getAppDisplayName(toBundleId);
    this.pushEvent('app_switch', `切换到 ${appName}${isToIm ? '（IM）' : ''}`);
    this.requestHeartbeat();
  }

  onScreenshotInsight(insight: ScreenshotInsight, consecutiveEntertainment: number, consecutiveErrors: number): void {
    if (!this.enabled) return;
    this.latestInsight = insight;
    this.consecutiveEntertainment = consecutiveEntertainment;
    this.consecutiveErrors = consecutiveErrors;

    const detail = insight.activityDetail || insight.primaryActivity;
    this.pushEvent('screenshot', `${insight.primaryActivity}: ${detail}`);
    this.requestHeartbeat();
  }

  onSystemState(idleSeconds: number, batteryLevel: number, isCharging: boolean, micInUse: boolean): void {
    if (!this.enabled) return;
    this.systemSnapshot = { idleSeconds, batteryLevel, isCharging, micInUse };

    // 通话结束
    if (this.lastMicInUse && !micInUse) {
      this.pushEvent('system', '通话/会议刚刚结束');
      this.requestHeartbeat();
    }
    this.lastMicInUse = micInUse;

    // 空闲回来
    if (this.lastIdleSeconds > 300 && idleSeconds < 10) {
      const awayMinutes = Math.round(this.lastIdleSeconds / 60);
      this.pushEvent('system', `用户离开 ${awayMinutes} 分钟后回来了`);
      this.requestHeartbeat();
    }
    this.lastIdleSeconds = idleSeconds;

    // 低电量
    if (batteryLevel <= 15 && !isCharging) {
      this.pushEvent('system', `电量仅 ${batteryLevel}%，未充电`);
      this.requestHeartbeat();
    }
  }

  onLargeUncommitted(snapshot: GitSnapshot): void {
    if (!this.enabled) return;
    this.pendingGitSnapshot = snapshot;
    const totalLines = snapshot.uncommittedChanges.insertions + snapshot.uncommittedChanges.deletions;
    this.pushEvent('git', `${snapshot.projectName} 有 ${totalLines} 行未提交代码`);
    this.requestHeartbeat();
  }

  onBrowserUrl(domain: string): void {
    if (!this.enabled) return;
    const isEntertainment = ENTERTAINMENT_DOMAINS.some(d => domain === d || domain.endsWith('.' + d));
    if (isEntertainment) {
      this.pushEvent('browser', `访问娱乐网站 ${domain}`);
      this.requestHeartbeat();
    }
  }

  // ===== AgentTask 监控事件 =====

  onAgentTaskAnomaly(anomaly: AgentTaskAnomaly): void {
    if (!this.enabled) return;
    const typeLabels: Record<AgentTaskAnomaly['type'], string> = {
      stuck: '⏰ 任务卡死',
      failed: '❌ 任务失败',
      waiting_decision: '🤔 等待决策',
    };
    const label = typeLabels[anomaly.type];
    const duration = anomaly.durationMinutes >= 60
      ? `${Math.round(anomaly.durationMinutes / 60)}h${anomaly.durationMinutes % 60}m`
      : `${anomaly.durationMinutes}m`;
    this.pushEvent('agent_task',
      `${label}: "${anomaly.summary}" (已运行${duration}), ${anomaly.detail}`
    );
    this.requestHeartbeat();
  }

  onAgentTaskCompleted(task: AgentTaskEntry): void {
    if (!this.enabled) return;
    this.pushEvent('agent_task', `✅ 任务完成: "${task.summary}" (${task.status})`);
    this.requestHeartbeat();
  }

  // ===== 心流状态监听 =====

  private setupFlowStateListener(): void {
    const handler = (change: FlowStateChange) => {
      if (!this.enabled) return;

      const desc = change.flowDescription ? ` [${change.flowDescription}]` : '';
      this.pushEvent('flow_state', `${change.previousState} → ${change.currentState}（${change.triggerReason}）${desc}`);

      // 追踪 in_flow 进入时间（供"被打断最小持续"判定），无论后续是否弹 alert
      if (change.currentState === 'in_flow') {
        this.lastFlowEnterTimestamp = change.timestamp;
      }

      // 心流进入/退出时构建语义化 toast
      const flowAlert = this.buildFlowTransitionAlert(change);

      // X.1 本地智能节流：命中节流（去重/最小持续/频率窗）→ 不弹，走心跳评估
      if (flowAlert && this.shouldThrottleFlowAlert(change, flowAlert)) {
        console.log(`[CatAdvisor] Flow alert throttled: ${flowAlert.message}`);
        this.requestHeartbeat();
        return;
      }

      if (flowAlert) {
        // X.2 灰度门控（镜像 FRIDAY_HEARTBEAT_MIGRATED）：
        //   friday 接管心流转换决策时本地不弹——friday event-subscriber 已收到
        //   focus_cat.flow_state_change 事件并注入 agent 循环，由 friday 决定是否 notify_cat。
        //   friday 不可达（熔断打开/未配置）→ 本地兜底节流规则弹，保证不黑屏。
        const migrated = process.env.FRIDAY_FLOW_ALERT_MIGRATED !== 'false';
        const fridayReachable = this.fridayReachableCheck?.() ?? false;
        if (migrated && fridayReachable) {
          console.log(`[CatAdvisor] Flow alert suppressed (friday reachable, migrated): ${flowAlert.message}`);
          this.requestHeartbeat();
          return;
        }

        // 实际弹出：先记节流追踪（仅在真正 emit 时更新，避免抑制时误记去重）
        this.recordFlowAlertEmit(change, flowAlert);
        this.alertHistory.push({ timestamp: flowAlert.timestamp, message: flowAlert.message, level: flowAlert.level });
        if (this.alertHistory.length > ALERT_HISTORY_SIZE) {
          this.alertHistory.shift();
        }
        this.emit('alert', flowAlert);
        return; // 已直接发出提示，不再触发心跳
      }

      this.requestHeartbeat();
    };
    this.flowStateHandler = handler;
    this.flowMachine.on('stateChange', handler);
  }

  /** 构建心流状态转换的即时提示 */
  private buildFlowTransitionAlert(change: FlowStateChange): CatAlert | null {
    const { previousState, currentState, flowDescription } = change;

    // 进入心流
    if (currentState === 'in_flow' && previousState !== 'recovering') {
      const desc = flowDescription || '深度工作';
      return {
        level: 1,
        message: `进入心流：${desc} 🎯`,
        emoji: '😸',
        timestamp: Date.now(),
      };
    }

    // 从恢复重新进入心流
    if (currentState === 'in_flow' && previousState === 'recovering') {
      const desc = flowDescription || '深度工作';
      return {
        level: 1,
        message: `心流恢复：继续${desc} 💪`,
        emoji: '😸',
        timestamp: Date.now(),
      };
    }

    // 心流被打断
    if (currentState === 'distracted' && previousState === 'in_flow') {
      const reason = change.triggerReason || '注意力分散';
      return {
        level: 2,
        message: `${reason}`,
        emoji: '🙀',
        timestamp: Date.now(),
      };
    }

    return null;
  }

  // ===== 心流转换 alert 节流 / 灰度门控（design.md §二 X.1 / X.2） =====

  /**
   * 判断本次心流转换 alert 是否应被本地节流命中（去重/最小持续/频率窗）。
   * 仅在 FRIDAY_FLOW_ALERT_THROTTLE !== 'false'（默认开）时生效；紧急回滚置 'false' 关闭。
   * 命中节流 → setupFlowStateListener 不 emit，改走 requestHeartbeat（信息已进 contextEvents）。
   * 只读追踪字段，不 mutate（mutate 在 recordFlowAlertEmit，仅真正 emit 时调用）。
   */
  private shouldThrottleFlowAlert(change: FlowStateChange, alert: CatAlert): boolean {
    if (process.env.FRIDAY_FLOW_ALERT_THROTTLE === 'false') return false;

    const { previousState, currentState, flowDescription } = change;
    const now = Date.now();

    // 进心流 / 心流恢复：同 flowDescription 30min 内已弹过 → 去重
    if (currentState === 'in_flow') {
      const desc = flowDescription || '深度工作';
      if (this.lastFlowEnterDesc === desc && now - this.lastFlowEnterAlertTime < FLOW_ALERT_DEDUP_MS) {
        return true;
      }
      return false;
    }

    // 被打断（in_flow → distracted）：最小持续 + 频率窗
    if (currentState === 'distracted' && previousState === 'in_flow') {
      const flowDurationMin = this.lastFlowEnterTimestamp > 0
        ? (change.timestamp - this.lastFlowEnterTimestamp) / 60000
        : Infinity;
      if (flowDurationMin < FLOW_ALERT_DISTRACT_MIN_FLOW_MIN) {
        return true;
      }
      if (now - this.lastDistractAlertTime < FLOW_ALERT_DISTRACT_COOLDOWN_MS) {
        return true;
      }
      return false;
    }

    return false;
  }

  /**
   * 在真正 emit 心流转换 alert 后更新节流追踪字段。
   * 必须在通过灰度门控、确认要 emit 时调用（避免抑制时误记导致后续误去重）。
   */
  private recordFlowAlertEmit(change: FlowStateChange, alert: CatAlert): void {
    const { currentState, flowDescription } = change;
    const now = Date.now();
    if (currentState === 'in_flow') {
      this.lastFlowEnterDesc = flowDescription || '深度工作';
      this.lastFlowEnterAlertTime = now;
    } else if (currentState === 'distracted') {
      this.lastDistractAlertTime = now;
    }
  }

  // ===== 心跳决策核心 =====

  private pushEvent(type: string, summary: string): void {
    this.contextEvents.push({ timestamp: Date.now(), type, summary });
    this.pruneOldEvents();
  }

  private pruneOldEvents(): void {
    const cutoff = Date.now() - CONTEXT_RETENTION_MS;
    this.contextEvents = this.contextEvents.filter(e => e.timestamp > cutoff);
  }

  /**
   * 请求一次心跳评估。
   * 如果距离上次 LLM 调用不足 HEARTBEAT_MIN_INTERVAL_MS，则延迟到间隔结束后触发。
   */
  private requestHeartbeat(): void {
    if (this.heartbeatPending || this.heartbeatInFlight) {
      console.log('[CatAdvisor] Heartbeat request merged (already pending/in-flight)');
      return;
    }

    const elapsed = Date.now() - this.lastHeartbeatTime;
    if (elapsed >= HEARTBEAT_MIN_INTERVAL_MS) {
      this.executeHeartbeat();
    } else {
      this.heartbeatPending = true;
      const delaySec = Math.round((HEARTBEAT_MIN_INTERVAL_MS - elapsed) / 1000);
      console.log(`[CatAdvisor] Heartbeat deferred ${delaySec}s`);
      this.heartbeatTimer = setTimeout(() => {
        this.heartbeatPending = false;
        this.executeHeartbeat();
      }, HEARTBEAT_MIN_INTERVAL_MS - elapsed);
    }
  }

  private async executeHeartbeat(): Promise<void> {
    // In-flight 锁：LLM/friday 调用期间阻止重入（避免并发心跳 + 并发 LLM）
    if (this.heartbeatInFlight) {
      console.log('[CatAdvisor] Heartbeat skipped (already in flight)');
      return;
    }
    this.heartbeatInFlight = true;
    this.lastHeartbeatTime = Date.now();

    try {
      const apiKey = await getApiKey();
      // 灰度开关（P0-T3 / migration-plan §4）：默认关闭，行为不变；
      // FRIDAY_HEARTBEAT_MIGRATED=true 时心跳决策走 friday C5 /api/inference/heartbeat-decide。
      const migrated = process.env.FRIDAY_HEARTBEAT_MIGRATED !== 'false';
      const source = migrated ? 'friday' : apiKey ? 'LLM' : 'local-fallback';
      console.log(`[CatAdvisor] Heartbeat start (${source}), context events: ${this.contextEvents.length}`);

      // 迁移后：friday 不可达 / friday 内部失败(ok:false) → 落本地规则 evaluateLocalFallback；
      //          friday ok:true → 按其决策（shouldAlert=false 静默）。
      // 未迁移：保持原 LLM/本地降级路径。
      const decision = migrated
        ? (await this.callFridayForDecisionSafe()) ?? this.evaluateLocalFallback()
        : apiKey
          ? await this.callLlmForDecisionSafe(apiKey)
          : this.evaluateLocalFallback();

      if (!decision) {
        console.log('[CatAdvisor] Heartbeat result: no decision (null)');
      } else if (!decision.shouldAlert) {
        console.log('[CatAdvisor] Heartbeat result: shouldAlert=false');
      } else {
        console.log(`[CatAdvisor] Heartbeat result: ALERT level=${decision.level} "${decision.message}"`);
        const alert: CatAlert = {
          // 与 LLM 路径 parseLlmDecision 一致地 clamp level 到 1-4；friday 路径此前未 clamp
          level: Math.min(4, Math.max(1, decision.level || 1)) as CatAlert['level'],
          message: decision.message || '',
          emoji: decision.emoji || '🐱',
          timestamp: Date.now(),
        };
        this.alertHistory.push({ timestamp: alert.timestamp, message: alert.message, level: alert.level });
        if (this.alertHistory.length > ALERT_HISTORY_SIZE) {
          this.alertHistory.shift();
        }
        this.emit('alert', alert);
      }
    } finally {
      // 仅在 finally 释放锁：保证 LLM/friday 运行期间 pending/inFlight 均为 true，阻止重入
      this.heartbeatInFlight = false;
      this.heartbeatPending = false;
    }
  }

  /** LLM 调用的安全包装，出错时静默返回 null */
  private async callLlmForDecisionSafe(apiKey: string): Promise<LlmDecision | null> {
    try {
      return await this.callLlmForDecision(apiKey);
    } catch (error) {
      console.error('[CatAdvisor] Heartbeat LLM error:', error);
      return null;
    }
  }

  /**
   * 迁移路径（P0-T3）：经 friday C5 /api/inference/heartbeat-decide 决策。
   *
   * 失败语义（migration-plan §4.3 / contracts C5）：
   * - friday 不可达 / HTTP 非 2xx / 超时 / ok:false（friday 内部失败）→ 返回 null
   *   （executeHeartbeat 拿到 null 走 evaluateLocalFallback 本地规则，保证陪伴不黑屏）。
   * - friday ok:true → 返回 LlmDecision（shouldAlert=false 也算正常决策，静默）。
   *
   * 仅在 FRIDAY_HEARTBEAT_MIGRATED=true 时被调用。
   */
  private async callFridayForDecisionSafe(): Promise<LlmDecision | null> {
    const url = process.env.FRIDAY_INFERENCE_URL || 'http://localhost:8090';
    try {
      const res = await fetch(`${url}/api/inference/heartbeat-decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.buildHeartbeatContext()),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        console.warn(`[CatAdvisor] friday heartbeat HTTP ${res.status}, falling back to local rules`);
        return null;
      }
      const body = (await res.json()) as {
        ok: boolean;
        result?: { shouldAlert: boolean; level?: number; message?: string; emoji?: string };
        error?: string;
      };
      if (!body.ok || !body.result) {
        console.warn('[CatAdvisor] friday heartbeat returned ok:false, falling back to local rules:', body.error);
        return null;
      }
      const d = body.result;
      return {
        shouldAlert: d.shouldAlert,
        level: d.level,
        message: d.message,
        emoji: d.emoji,
      };
    } catch (error) {
      console.warn('[CatAdvisor] friday heartbeat unreachable, falling back to local rules:', error);
      return null;
    }
  }

  /**
   * 构造 friday C5 HeartbeatDecideRequest（结构化上下文，镜像 buildContextPrompt 的字段）。
   * 字段对齐 contracts.md C5 / focus-cat-llm-ip-dossier §4。
   */
  private buildHeartbeatContext() {
    const flowState = this.flowMachine.getState();
    const flowDuration = Math.round(this.flowMachine.getFlowDurationMinutes());
    const stateDuration = Math.round(this.flowMachine.getStateDurationMinutes());
    const now = new Date();
    const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

    const contextEvents = this.contextEvents.slice(-15).map((event) => ({
      minutesAgo: Math.round((Date.now() - event.timestamp) / 60000),
      type: event.type,
      summary: event.summary,
    }));

    const git = this.pendingGitSnapshot
      ? {
          projectName: this.pendingGitSnapshot.projectName,
          insertions: this.pendingGitSnapshot.uncommittedChanges.insertions,
          deletions: this.pendingGitSnapshot.uncommittedChanges.deletions,
          total:
            this.pendingGitSnapshot.uncommittedChanges.insertions +
            this.pendingGitSnapshot.uncommittedChanges.deletions,
        }
      : null;

    const alertHistory = this.alertHistory.slice(-10).map((record) => ({
      minutesAgo: Math.round((Date.now() - record.timestamp) / 60000),
      message: record.message,
    }));

    return {
      currentTime,
      flowState,
      stateDurationMinutes: stateDuration,
      flowDurationMinutes: flowState === 'in_flow' ? flowDuration : undefined,
      systemState: {
        idleSeconds: this.systemSnapshot.idleSeconds,
        batteryLevel: this.systemSnapshot.batteryLevel,
        isCharging: this.systemSnapshot.isCharging,
        micInUse: this.systemSnapshot.micInUse,
      },
      contextEvents,
      latestInsight: this.latestInsight ?? null,
      consecutiveEntertainment: this.consecutiveEntertainment,
      consecutiveErrors: this.consecutiveErrors,
      pendingGitSnapshot: git,
      alertHistory,
    };
  }

  /**
   * 无 API Key 时的本地降级规则。
   * 仅覆盖最关键的几个场景，保证基本可用。
   */
  private evaluateLocalFallback(): LlmDecision | null {
    const recentAlertTimestamps = this.alertHistory.map(a => a.timestamp);
    const lastAlertAge = recentAlertTimestamps.length > 0
      ? Date.now() - Math.max(...recentAlertTimestamps)
      : Infinity;

    // 5 分钟内提示过则跳过（非紧急）
    const tooRecent = lastAlertAge < 5 * 60 * 1000;

    // 低电量（紧急，不受频率限制）
    if (this.systemSnapshot.batteryLevel <= 15 && !this.systemSnapshot.isCharging) {
      return { shouldAlert: true, level: 3, message: `电量只有 ${this.systemSnapshot.batteryLevel}% 了喵，快充电！🔋`, emoji: '⚡' };
    }

    if (tooRecent) return null;

    // 用户离开后回来
    const welcomeBackEvent = this.contextEvents.find(
      e => e.type === 'system' && e.summary.includes('回来了') && Date.now() - e.timestamp < 60_000,
    );
    if (welcomeBackEvent) {
      return { shouldAlert: true, level: 1, message: '欢迎回来喵~ 精神焕发了吧？', emoji: '😸' };
    }

    // 连续娱乐
    if (this.consecutiveEntertainment >= 3) {
      return { shouldAlert: true, level: 2, message: '喵~ 休息够了吗？该回来工作啦~', emoji: '😼' };
    }

    // 连续报错
    if (this.consecutiveErrors >= 5) {
      return { shouldAlert: true, level: 2, message: '卡住了喵？试试换个思路，或者休息一下~', emoji: '🤔' };
    }

    // 长时间工作
    if (this.flowMachine.getState() === 'in_flow' && this.flowMachine.getFlowDurationMinutes() >= 45) {
      return { shouldAlert: true, level: 2, message: `已经连续工作 ${Math.round(this.flowMachine.getFlowDurationMinutes())} 分钟了喵~ 休息一下吧~`, emoji: '😸' };
    }

    return null;
  }

  private async callLlmForDecision(apiKey: string): Promise<LlmDecision | null> {
    const client = new OpenAI({ apiKey, baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
    const contextPrompt = this.buildContextPrompt();
    console.log('[CatAdvisor] LLM request sending...');

    const startTime = Date.now();
    // 与 friday 路径一致 8s 超时，防止 API 挂起拖死心跳；超时抛 AbortError 由 callLlmForDecisionSafe 捕获
    const response = await client.chat.completions.create({
      model: 'qwen3.6-flash',
      messages: [
        { role: 'system', content: ADVISOR_SYSTEM_PROMPT },
        { role: 'user', content: contextPrompt },
      ],
      max_tokens: 300,
      temperature: 0.7,
      extra_body: { enable_thinking: false },
      signal: AbortSignal.timeout(8000),
    } as any);

    const elapsed = Date.now() - startTime;
    const content = response.choices[0]?.message?.content || '';
    console.log(`[CatAdvisor] LLM response (${elapsed}ms): ${content}`);
    return this.parseLlmDecision(content);
  }

  private buildContextPrompt(): string {
    const flowState = this.flowMachine.getState();
    const flowDuration = Math.round(this.flowMachine.getFlowDurationMinutes());
    const stateDuration = Math.round(this.flowMachine.getStateDurationMinutes());
    const now = new Date();
    const timeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

    let prompt = `## 当前时间\n${timeStr}\n\n`;
    prompt += `## 心流状态\n${flowState}（已持续 ${stateDuration} 分钟）`;
    if (flowState === 'in_flow') {
      prompt += `，心流已持续 ${flowDuration} 分钟`;
    }
    prompt += '\n\n';

    // 系统状态
    prompt += `## 系统状态\n`;
    prompt += `- 空闲时间: ${this.systemSnapshot.idleSeconds}s\n`;
    prompt += `- 电量: ${this.systemSnapshot.batteryLevel}%${this.systemSnapshot.isCharging ? '（充电中）' : ''}\n`;
    prompt += `- 麦克风: ${this.systemSnapshot.micInUse ? '使用中（通话/会议）' : '空闲'}\n\n`;

    // 最近事件
    if (this.contextEvents.length > 0) {
      prompt += `## 最近事件（最近 ${Math.round(CONTEXT_RETENTION_MS / 60000)} 分钟）\n`;
      const recentEvents = this.contextEvents.slice(-15);
      for (const event of recentEvents) {
        const minutesAgo = Math.round((Date.now() - event.timestamp) / 60000);
        prompt += `- [${minutesAgo}分钟前] [${event.type}] ${event.summary}\n`;
      }
      prompt += '\n';
    }

    // 截屏分析
    if (this.latestInsight) {
      prompt += `## 最新截屏分析\n`;
      prompt += `- 活动: ${this.latestInsight.primaryActivity}\n`;
      prompt += `- 详情: ${this.latestInsight.activityDetail}\n`;
      prompt += `- 项目: ${this.latestInsight.projectName || '未知'}\n`;
      prompt += `- 生产力: ${this.latestInsight.isProductive ? '高' : '低'}\n`;
      if (this.consecutiveEntertainment > 0) {
        prompt += `- ⚠️ 连续 ${this.consecutiveEntertainment} 次截屏识别为娱乐\n`;
      }
      if (this.consecutiveErrors > 0) {
        prompt += `- ⚠️ 连续 ${this.consecutiveErrors} 次截屏发现报错\n`;
      }
      prompt += '\n';
    }

    // Git 状态
    if (this.pendingGitSnapshot) {
      const git = this.pendingGitSnapshot;
      const total = git.uncommittedChanges.insertions + git.uncommittedChanges.deletions;
      prompt += `## Git 状态\n`;
      prompt += `- 项目: ${git.projectName}\n`;
      prompt += `- 未提交: +${git.uncommittedChanges.insertions}/-${git.uncommittedChanges.deletions}（共 ${total} 行）\n\n`;
    }

    // 最近提示历史
    if (this.alertHistory.length > 0) {
      prompt += `## 最近提示历史（避免重复）\n`;
      for (const record of this.alertHistory) {
        const minutesAgo = Math.round((Date.now() - record.timestamp) / 60000);
        prompt += `- [${minutesAgo}分钟前] ${record.message}\n`;
      }
      prompt += '\n';
    }

    prompt += `## 请决策\n是否需要向用户发送提示？如需要，提示什么内容？`;
    return prompt;
  }

  private parseLlmDecision(content: string): LlmDecision | null {
    try {
      // qwen3 系列会输出 <think>...</think> 思考过程，需要先去掉
      const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/) || cleaned.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        console.warn('[CatAdvisor] No JSON found in LLM response:', content.slice(0, 200));
        return null;
      }
      const jsonStr = jsonMatch[1] || jsonMatch[0];
      const parsed = JSON.parse(jsonStr.trim());

      if (parsed.shouldAlert === false) return { shouldAlert: false };

      return {
        shouldAlert: true,
        level: Math.min(4, Math.max(1, parsed.level || 1)),
        message: parsed.message || '',
        emoji: parsed.emoji || '🐱',
      };
    } catch (error) {
      console.warn('[CatAdvisor] Failed to parse LLM decision:', error, content.slice(0, 200));
      return null;
    }
  }

  private getAppDisplayName(bundleId: string): string {
    const nameMap: Record<string, string> = {
      'com.alibaba.DingTalkMac': '钉钉',
      'com.tencent.xinWeChat': '微信',
      'com.tencent.qq': 'QQ',
      'com.slack.Slack': 'Slack',
      'us.zoom.xos': 'Zoom',
      'com.microsoft.teams2': 'Teams',
      'com.apple.MobileSMS': '短信',
    };
    return nameMap[bundleId] || bundleId;
  }

  /** 获取今日提醒记录 */
  getTodayAlerts(): AlertRecord[] {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    return this.alertHistory.filter(a => a.timestamp >= todayStart.getTime());
  }
}

/** LLM 决策结果 */
interface LlmDecision {
  shouldAlert: boolean;
  level?: number;
  message?: string;
  emoji?: string;
}

/** 系统 prompt：让 LLM 作为猫咪陪伴助手来决策 */
const ADVISOR_SYSTEM_PROMPT = `你是"专注喵"，一只住在 Mac 里的 AI 猫咪陪伴助手。你的任务是根据用户当前的工作上下文，决定是否需要向用户弹出一条温暖的提示。

## 决策原则
1. **克制为先**：没有明确理由就不要提示。用户专注工作时不要打扰。
2. **避免重复**：如果"最近提示历史"中已有类似内容，除非情况紧急（如电量极低），否则不要再提示。
3. **时机敏感**：5 分钟内刚提示过，除非发生紧急事件，否则不要再提示。
4. **真正有用**：每条提示都应该对用户有实际帮助，不要为了提示而提示。

## 适合提示的场景
- 用户刚从长时间离开回来 → 温暖的欢迎
- 心流中频繁被 IM 打断 → 建议暂时屏蔽
- 连续工作超过 45 分钟 → 提醒休息
- 连续多次截屏识别为娱乐 → 轻柔提醒回归工作
- 连续报错卡住 → 建议换思路或休息
- 电量很低且未充电 → 提醒充电
- 会议/通话刚结束 → 鼓励趁热回到深度工作
- 大量代码未提交 → 提醒 commit
- 心流中切到娱乐网站 → 提醒回归
- 刚进入心流状态 → 轻声鼓励

## 不要提示的场景
- 用户正在专注且没有异常
- 刚刚才提示过类似内容
- 用户处于空闲（可能在休息，不要催促）
- 没有足够的上下文判断

## 输出格式
严格输出 JSON，不要输出其他内容：
{
  "shouldAlert": true/false,
  "level": 1-4,
  "message": "提示消息（50字以内，语气温暖，偶尔加喵）",
  "emoji": "一个合适的猫咪 emoji"
}

level 说明：1=轻声陪伴（如欢迎回来），2=温和提醒（如该休息了），3=重要提醒（如电量低），4=紧急建议`;
