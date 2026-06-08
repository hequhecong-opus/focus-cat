import { EventEmitter } from 'events';
import { FlowState, FlowStateChange, DEEP_WORK_BUNDLE_IDS, IM_BUNDLE_IDS } from '../shared/types';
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
};

/**
 * 心流状态机
 * 追踪用户的工作状态：idle → warming_up → in_flow → distracted → recovering → idle/warming_up
 */
export class FlowStateMachine extends EventEmitter {
  private currentState: FlowState = 'idle';
  private stateEnteredAt: number = Date.now();
  private currentBundleId: string = '';
  private recentSwitches: number[] = [];
  private currentFlowSessionId: number | null = null;
  private flowInterruptions: number = 0;
  private flowStartTime: number = 0;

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

  /** 应用退出时调用，保存正在进行的心流会话 */
  stop(): void {
    this.endCurrentFlowSession();
  }

  /** 处理窗口焦点变更 */
  onWindowFocus(bundleId: string): void {
    const previousBundleId = this.currentBundleId;
    this.currentBundleId = bundleId;

    if (previousBundleId && previousBundleId !== bundleId) {
      this.recentSwitches.push(Date.now());
      this.pruneOldSwitches();
    }

    const isDeepWorkApp = DEEP_WORK_BUNDLE_IDS.includes(bundleId);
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
        } else if (isDeepWorkApp && this.getStateDurationMinutes() * 60 >= CONFIG.warmUpDurationSec) {
          // 热身够久了，准备进入心流（由定时器触发）
        }
        break;

      case 'in_flow':
        if (isImApp) {
          this.flowInterruptions++;
          this.transitionTo('distracted', `心流被 IM 打断 (${bundleId})`);
        } else if (this.isSwitchingTooFast()) {
          this.flowInterruptions++;
          this.transitionTo('distracted', '窗口切换过于频繁');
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
        this.transitionTo('in_flow', '持续深度工作，进入心流');
      }
    }

    if (this.currentState === 'recovering' && hasActiveTyping) {
      const durationSec = (Date.now() - this.stateEnteredAt) / 1000;
      if (durationSec >= CONFIG.recoveryDurationSec) {
        this.transitionTo('in_flow', '恢复完成，重新进入心流');
      }
    }
  }

  /** 定期检查（由外部定时器调用，每 30 秒一次） */
  tick(): void {
    const durationSec = (Date.now() - this.stateEnteredAt) / 1000;

    switch (this.currentState) {
      case 'warming_up':
        if (durationSec >= CONFIG.flowEntryThresholdSec) {
          this.transitionTo('in_flow', '持续深度工作达到阈值');
        }
        break;

      case 'distracted':
        if (durationSec >= CONFIG.distractionTimeoutSec) {
          this.endCurrentFlowSession();
          this.transitionTo('idle', '分心时间过长');
        }
        break;

      case 'recovering':
        if (durationSec >= CONFIG.recoveryDurationSec) {
          this.transitionTo('in_flow', '恢复期结束，重新进入心流');
        }
        break;
    }
  }

  private transitionTo(newState: FlowState, reason: string): void {
    const previousState = this.currentState;
    if (previousState === newState) return;

    // 心流开始时记录
    if (newState === 'in_flow' && previousState !== 'recovering') {
      this.flowStartTime = Date.now();
      this.flowInterruptions = 0;
      this.currentFlowSessionId = insertFlowSession(Date.now());
    }

    // 心流结束时保存记录
    if (previousState === 'in_flow' && newState !== 'recovering' && newState !== 'distracted') {
      this.endCurrentFlowSession();
    }

    // distracted → idle 也意味着心流结束
    if (previousState === 'distracted' && newState === 'idle') {
      this.endCurrentFlowSession();
    }

    this.currentState = newState;
    this.stateEnteredAt = Date.now();

    const change: FlowStateChange = {
      previousState,
      currentState: newState,
      timestamp: Date.now(),
      triggerReason: reason,
    };

    console.log(`[FlowState] ${previousState} → ${newState}: ${reason}`);
    this.emit('stateChange', change);
  }

  private endCurrentFlowSession(): void {
    if (this.currentFlowSessionId !== null && this.flowStartTime > 0) {
      const durationMinutes = Math.round((Date.now() - this.flowStartTime) / 60000);
      endFlowSession(this.currentFlowSessionId, Date.now(), durationMinutes, this.flowInterruptions);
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
