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
  password: string;
  enabled: boolean;
}

/**
 * FridayBridge - 将 focus-cat 关键事件转发到星期五 Server
 */
export class FridayBridge {
  private config: FridayBridgeConfig;

  constructor(config: FridayBridgeConfig) {
    this.config = config;
  }

  /**
   * 发布事件到星期五 Server
   * 超时 5s，失败仅 log.warn 不阻塞主流程
   */
  async publishEvent(event: FridayEventEnvelope): Promise<void> {
    if (!this.config.enabled) {
      return;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const credentials = Buffer.from(`friday:${this.config.password}`).toString('base64');

      await fetch(`${this.config.serverUrl}/api/event/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${credentials}`,
        },
        body: JSON.stringify(event),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
    } catch (error) {
      console.warn('[FridayBridge] Failed to publish event:', error instanceof Error ? error.message : String(error));
    }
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
