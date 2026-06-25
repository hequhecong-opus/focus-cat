import { ScreenshotInsight, FlowStateChange } from '../shared/types';

/** Friday 事件信封 */
export interface FridayEventEnvelope {
  type: string;
  timestamp: string;
  source: 'focus-cat';
  location: {
    directory: string;
  };
  data: Record<string, unknown>;
}

/** FridayBridge 配置 */
export interface FridayBridgeConfig {
  serverUrl: string;
  enabled: boolean;
}

/**
 * FridayBridge - 将 focus-cat 关键事件转发到星期五 Server
 */
export class FridayBridge {
  private config: FridayBridgeConfig;
  /** 连续失败计数：达到阈值后短路熔断 */
  private consecutiveFailures: number = 0;
  /** 熔断打开后的冷却截止时间（ms 时间戳）；冷却期内跳过发布，避免高频事件堆积 5s fetch */
  private circuitOpenUntil: number = 0;

  constructor(config: FridayBridgeConfig) {
    this.config = config;
  }

  /**
   * 发布事件到星期五 Server
   * 超时 5s，失败仅 log.warn 不阻塞主流程。
   * 简单熔断：连续失败 N 次后进入 30s 冷却，冷却期内直接跳过（friday 宕机时避免堆积并发 fetch）。
   */
  async publishEvent(event: FridayEventEnvelope): Promise<void> {
    if (!this.config.enabled) {
      return;
    }

    // 熔断冷却期内直接跳过，不再发起 fetch
    if (Date.now() < this.circuitOpenUntil) {
      return;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      await fetch(`${this.config.serverUrl}/api/event/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(event),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // friday 可达（未抛错）→ 重置失败计数与熔断
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
    } catch (error) {
      console.warn('[FridayBridge] Failed to publish event:', error instanceof Error ? error.message : String(error));
      this.recordFailure();
    }
  }

  /** 记录一次失败，达到阈值（3 次）后打开 30s 熔断冷却 */
  private recordFailure(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= 3) {
      this.circuitOpenUntil = Date.now() + 30_000;
      console.warn(`[FridayBridge] ${this.consecutiveFailures} consecutive failures, circuit open for 30s`);
    }
  }

  /**
   * friday 是否"看起来可达"——熔断闭合且 bridge 已启用。
   * 供 cat-advisor 心流转换 alert 灰度门控使用：可达时本地抑制（信任 friday agent 决策），
   * 不可达时本地兜底（避免 friday 宕机期间心流转换完全无提示）。
   * 语义与 publishEvent 的熔断跳过一致：circuitOpenUntil 之前=最近失败=视为不可达。
   */
  isReachable(): boolean {
    return this.config.enabled && Date.now() >= this.circuitOpenUntil;
  }

  /**
   * 构建截屏理解事件
   */
  buildScreenshotInsightEvent(insight: ScreenshotInsight, workspaceDir: string): FridayEventEnvelope {
    return {
      type: 'focus_cat.screenshot_insight',
      timestamp: new Date(insight.timestamp).toISOString(),
      source: 'focus-cat',
      location: {
        directory: workspaceDir,
      },
      data: insight as unknown as Record<string, unknown>,
    };
  }

  /**
   * 构建心流状态变化事件
   */
  buildFlowStateChangeEvent(change: FlowStateChange, workspaceDir: string): FridayEventEnvelope {
    return {
      type: 'focus_cat.flow_state_change',
      timestamp: new Date(change.timestamp).toISOString(),
      source: 'focus-cat',
      location: {
        directory: workspaceDir,
      },
      data: change as unknown as Record<string, unknown>,
    };
  }
}
