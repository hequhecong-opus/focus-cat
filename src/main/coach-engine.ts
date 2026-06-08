import { EventEmitter } from 'events';
import {
  CoachAlert, FlowState, FlowStateChange, IM_BUNDLE_IDS,
  ScreenshotInsight, GitSnapshot, ENTERTAINMENT_DOMAINS,
} from '../shared/types';
import { FlowStateMachine } from './flow-state-machine';

/** 冷却时间常量（毫秒） */
const COOLDOWN = {
  IM_INTERRUPT: 10 * 60 * 1000,
  FREQUENT_SWITCH: 10 * 60 * 1000,
  LONG_WORK: 45 * 60 * 1000,
  FLOW_ENTERED: 15 * 60 * 1000,
  ENTERTAINMENT: 8 * 60 * 1000,
  STUCK: 10 * 60 * 1000,
  LOW_BATTERY: 30 * 60 * 1000,
  WELCOME_BACK: 5 * 60 * 1000,
  MEETING_ENDED: 5 * 60 * 1000,
  GIT_UNCOMMITTED: 30 * 60 * 1000,
  URL_DISTRACTION: 8 * 60 * 1000,
};

/**
 * 教练规则引擎
 * 基于多信号源的实时陪伴提醒
 */
export class CoachEngine extends EventEmitter {
  private flowMachine: FlowStateMachine;
  private cooldowns: Map<string, number> = new Map();
  private enabled: boolean = true;
  private imInterruptCountInHour: number = 0;
  private lastHourReset: number = Date.now();
  private recentAppSwitches: Array<{ timestamp: number; toBundleId: string }> = [];
  private lastMicInUse: boolean = false;
  private lastIdleSeconds: number = 0;
  private idleStartTime: number = 0;

  constructor(flowMachine: FlowStateMachine) {
    super();
    this.flowMachine = flowMachine;
    this.setupFlowStateListener();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private setupFlowStateListener(): void {
    this.flowMachine.on('stateChange', (change: FlowStateChange) => {
      if (!this.enabled) return;
      this.evaluateFlowStateChange(change);
    });
  }

  // ===== App 切换规则 =====

  onAppSwitch(fromBundleId: string, toBundleId: string): void {
    if (!this.enabled) return;

    this.recentAppSwitches.push({ timestamp: Date.now(), toBundleId });
    this.pruneOldSwitches();

    if (this.flowMachine.getState() === 'in_flow' && IM_BUNDLE_IDS.includes(toBundleId)) {
      this.resetHourlyCountIfNeeded();
      this.imInterruptCountInHour++;
      this.tryAlert('im_interrupt', COOLDOWN.IM_INTERRUPT, {
        level: 2,
        message: `喵~ 你在心流中又切到${this.getAppDisplayName(toBundleId)}了，已经第 ${this.imInterruptCountInHour} 次了喵。要不要先专注完当前任务？`,
        emoji: '😿',
      });
    }

    if (this.recentAppSwitches.length >= 8) {
      this.tryAlert('frequent_switch', COOLDOWN.FREQUENT_SWITCH, {
        level: 2,
        message: '喵~ 你在快速切换应用喵，要不要停下来理清一下思路？',
        emoji: '🐱',
      });
    }

    if (this.flowMachine.getState() === 'in_flow' && this.flowMachine.getFlowDurationMinutes() >= 45) {
      this.tryAlert('long_work', COOLDOWN.LONG_WORK, {
        level: 2,
        message: `已经连续工作 ${Math.round(this.flowMachine.getFlowDurationMinutes())} 分钟了喵~ 休息一下吧，伸个懒腰喵~`,
        emoji: '😸',
      });
    }
  }

  // ===== 截屏理解规则 =====

  onScreenshotInsight(insight: ScreenshotInsight, consecutiveEntertainment: number, consecutiveErrors: number): void {
    if (!this.enabled) return;

    // 摸鱼检测：连续 3 次截屏（约 6 分钟）识别为娱乐
    if (consecutiveEntertainment >= 3) {
      this.tryAlert('entertainment', COOLDOWN.ENTERTAINMENT, {
        level: 2,
        message: '喵~ 休息够了吗？该回来工作啦~',
        emoji: '😼',
      });
    }

    // 卡住检测：连续 5 次截屏（约 10 分钟）有报错
    if (consecutiveErrors >= 5) {
      const errorHint = insight.errorContext ? `（${insight.errorContext}）` : '';
      this.tryAlert('stuck', COOLDOWN.STUCK, {
        level: 2,
        message: `卡住了喵？${errorHint}试试换个思路，或者休息一下再回来~`,
        emoji: '🤔',
      });
    }
  }

  // ===== 系统状态规则 =====

  onSystemState(idleSeconds: number, batteryLevel: number, isCharging: boolean, micInUse: boolean): void {
    if (!this.enabled) return;

    // 低电量提醒
    if (batteryLevel <= 15 && !isCharging) {
      this.tryAlert('low_battery', COOLDOWN.LOW_BATTERY, {
        level: 2,
        message: `电量只有 ${batteryLevel}% 了喵，记得充电！🔋`,
        emoji: '⚡',
      });
    }

    // 通话结束提醒
    if (this.lastMicInUse && !micInUse) {
      this.tryAlert('meeting_ended', COOLDOWN.MEETING_ENDED, {
        level: 1,
        message: '会议/通话结束了喵~ 趁热回到深度工作？',
        emoji: '😺',
      });
    }
    this.lastMicInUse = micInUse;

    // 空闲回来欢迎
    if (this.lastIdleSeconds > 300 && idleSeconds < 10) {
      const awayMinutes = Math.round(this.lastIdleSeconds / 60);
      this.tryAlert('welcome_back', COOLDOWN.WELCOME_BACK, {
        level: 1,
        message: `欢迎回来喵~ 你离开了 ${awayMinutes} 分钟，精神焕发了吧？`,
        emoji: '😸',
      });
    }
    this.lastIdleSeconds = idleSeconds;
  }

  // ===== Git 规则 =====

  onLargeUncommitted(snapshot: GitSnapshot): void {
    if (!this.enabled) return;

    const totalLines = snapshot.uncommittedChanges.insertions + snapshot.uncommittedChanges.deletions;
    this.tryAlert('git_uncommitted', COOLDOWN.GIT_UNCOMMITTED, {
      level: 2,
      message: `${snapshot.projectName} 有 ${totalLines} 行代码还没提交喵，记得 commit 📝`,
      emoji: '🐱',
    });
  }

  // ===== URL 分心规则 =====

  onBrowserUrl(domain: string): void {
    if (!this.enabled) return;

    const isEntertainment = ENTERTAINMENT_DOMAINS.some(d => domain.includes(d));
    const isInFlow = this.flowMachine.getState() === 'in_flow';

    if (isEntertainment && isInFlow) {
      this.tryAlert('url_distraction', COOLDOWN.URL_DISTRACTION, {
        level: 2,
        message: `喵~ 你从工作切到了 ${domain}，要回来继续专注吗？`,
        emoji: '😿',
      });
    }
  }

  // ===== 心流状态变更 =====

  private evaluateFlowStateChange(change: FlowStateChange): void {
    if (change.currentState === 'in_flow' && change.previousState === 'warming_up') {
      this.tryAlert('flow_entered', COOLDOWN.FLOW_ENTERED, {
        level: 1,
        message: '喵~ 进入心流状态了，我安静陪着你~',
        emoji: '😺',
      });
    }
  }

  // ===== 通用工具方法 =====

  private tryAlert(ruleId: string, cooldownMs: number, alertData: Omit<CoachAlert, 'timestamp' | 'cooldownMinutes'>): void {
    const lastTriggered = this.cooldowns.get(ruleId) || 0;
    if (Date.now() - lastTriggered < cooldownMs) return;

    this.cooldowns.set(ruleId, Date.now());
    const alert: CoachAlert = {
      ...alertData,
      timestamp: Date.now(),
      cooldownMinutes: Math.round(cooldownMs / 60000),
    };
    this.emit('alert', alert);
  }

  private resetHourlyCountIfNeeded(): void {
    if (Date.now() - this.lastHourReset >= 60 * 60 * 1000) {
      this.imInterruptCountInHour = 0;
      this.lastHourReset = Date.now();
    }
  }

  private pruneOldSwitches(): void {
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    this.recentAppSwitches = this.recentAppSwitches.filter(s => s.timestamp > fiveMinutesAgo);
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
}
