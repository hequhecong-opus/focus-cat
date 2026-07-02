import { ipcMain, shell, BrowserWindow, app } from 'electron';
import { getApiKey, saveApiKey, deleteApiKey, validateApiKey } from './ai-service';
import { getDailyReport, getRecentReports, getTimelineEntries, getHeatmapData, getTodayStats, getTimelineDistribution } from './database';
import { generateWeeklyReport, generateMonthlyReport } from './report-scheduler';
import { Collector } from './collector';
import { ReportScheduler } from './report-scheduler';
import { FocusSession } from './focus-session';
import { listTodayAgentTasks } from './agent-task-index';
import { getFridayMonitorSnapshot } from './friday-monitor';

// FocusSession 单例句柄（registerIpcHandlers 内创建），供 before-quit 调 dispose 清理 timer/listener
let focusSessionInstance: FocusSession | null = null;

/** before-quit 调用：清理 FocusSession 的内部 timer 与 session-tick 广播监听 */
export function stopFocusSession(): void {
  try { focusSessionInstance?.dispose(); } catch (e) { console.error('[ipc] focusSession dispose failed:', e); }
  focusSessionInstance = null;
}

/**
 * 注册所有 IPC 处理器
 * 供渲染进程（React UI）调用主进程能力
 */
export function registerIpcHandlers(collector: Collector, reportScheduler: ReportScheduler): void {
  // Focus Session 实例（singleton，句柄存模块级供 before-quit 清理）
  focusSessionInstance = new FocusSession();
  const focusSession = focusSessionInstance;

  // 广播 session tick 到所有渲染进程
  focusSession.on('session-tick', (state) => {
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed()) {
        win.webContents.send('focus-session:tick', state);
      }
    });
  });

  // ===== Focus Session =====
  ipcMain.handle('focus-session:start', async (_event, options: { durationMinutes: number; goal?: string }) => {
    focusSession.startSession(options);
    return focusSession.getState();
  });

  ipcMain.handle('focus-session:end', async () => {
    focusSession.endSession();
    return focusSession.getState();
  });

  ipcMain.handle('focus-session:pause', async () => {
    focusSession.pauseSession();
    return focusSession.getState();
  });

  ipcMain.handle('focus-session:resume', async () => {
    focusSession.resumeSession();
    return focusSession.getState();
  });

  ipcMain.handle('focus-session:get-state', () => {
    return focusSession.getState();
  });

  ipcMain.handle('focus-session:get-stats', () => {
    return focusSession.getTodayStats();
  });

  // Flow info (combined endpoint for UI)
  ipcMain.handle('flow:get-info', () => {
    const flowMachine = collector.getFlowMachine();
    return {
      state: flowMachine.getState(),
      description: flowMachine.getFlowDescription() || '',
      durationMinutes: Math.round(flowMachine.getFlowDurationMinutes()),
    };
  });
  // 系统能力
  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    // 仅允许 http/https，防止 file://、smb://、自定义 URI handler 被触发（XSS 可打开任意 URI）
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('blocked non-http(s) url: ' + String(url));
    }
    await shell.openExternal(url);
    return true;
  });

  // API Key 管理
  ipcMain.handle('api-key:get', async () => {
    const key = await getApiKey();
    return key ? maskApiKey(key) : null;
  });

  ipcMain.handle('api-key:save', async (_event, apiKey: string) => {
    await saveApiKey(apiKey);
    return true;
  });

  ipcMain.handle('api-key:validate', async (_event, apiKey: string) => {
    return validateApiKey(apiKey);
  });

  ipcMain.handle('api-key:delete', async () => {
    return deleteApiKey();
  });

  ipcMain.handle('api-key:exists', async () => {
    const key = await getApiKey();
    return key !== null;
  });

  // 日报相关
  ipcMain.handle('report:get', async (_event, date: string) => {
    return getDailyReport(date);
  });

  ipcMain.handle('report:recent', async (_event, limit: number = 7) => {
    return getRecentReports(limit);
  });

  ipcMain.handle('report:generate-now', async (_event, date?: string) => {
    await reportScheduler.generateTodayReport(date);
    return true;
  });

  // 心流状态
  ipcMain.handle('flow:state', () => {
    const flowMachine = collector.getFlowMachine();
    return {
      state: flowMachine.getState(),
      durationMinutes: Math.round(flowMachine.getStateDurationMinutes()),
      flowDurationMinutes: Math.round(flowMachine.getFlowDurationMinutes()),
      flowDescription: flowMachine.getFlowDescription() || undefined,
    };
  });

  // 时间线数据
  ipcMain.handle('timeline:entries', (_event, startTs: number, endTs: number) => {
    return getTimelineEntries(startTs, endTs);
  });

  // 时间线看板聚合分布（活动类型/项目/工作模式 + 小时/每日直方图）
  ipcMain.handle('timeline:distribution', (_event, startTs: number, endTs: number) => {
    return getTimelineDistribution(startTs, endTs);
  });

  // 热力图数据
  ipcMain.handle('heatmap:data', (_event, startTs: number, endTs: number) => {
    return getHeatmapData(startTs, endTs);
  });

  // 今日统计
  ipcMain.handle('today:stats', (_event, startTs: number, endTs: number) => {
    return getTodayStats(startTs, endTs);
  });

  // 猫咪提示开关
  ipcMain.handle('advisor:set-enabled', (_event, enabled: boolean) => {
    collector.getAdvisor().setEnabled(enabled);
    return true;
  });

  // 今日提醒记录
  ipcMain.handle('advisor:today-alerts', () => {
    return collector.getAdvisor().getTodayAlerts();
  });

  // AgentTask 任务汇总
  ipcMain.handle('agent-task:summary', () => {
    return collector.getTaskMonitor().getTaskSummary();
  });

  // AgentTask 完整分析（含 LLM 归类 + 统计）
  ipcMain.handle('agent-task:analysis', async () => {
    const t0 = Date.now();
    try {
      const r = await collector.getTaskMonitor().getTaskAnalysis();
      console.log(`[AgentTask] analysis served in ${Date.now() - t0}ms`);
      return r;
    } catch (e) {
      console.error('[AgentTask] analysis failed:', e);
      throw e;
    }
  });

  // AgentTask 天级别分析（每日产能饱和度）
  ipcMain.handle('agent-task:daily-analysis', async (_event, days?: number) => {
    return collector.getTaskMonitor().getDailyTaskAnalysis(days);
  });

  // 晨间规划：获取昨日 top 建议
  ipcMain.handle('day-planning:yesterday-suggestions', async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const dateStr = `${yesterday.getFullYear()}-${(yesterday.getMonth() + 1).toString().padStart(2, '0')}-${yesterday.getDate().toString().padStart(2, '0')}`;
    const report = getDailyReport(dateStr);
    if (report && report.structuredSuggestions) {
      return report.structuredSuggestions.slice(0, 3);
    }
    return [];
  });

  // 晨间规划：保存今日目标（存储在内存/简单文件，供猫咪基于目标提醒使用）
  ipcMain.handle('day-planning:save-goals', async (_event, goals: string[]) => {
    collector.setDayGoals(goals);
    return true;
  });

  // Overlay 通知设置切换
  ipcMain.handle('settings:set-overlay-notification', async (_event, enabled: boolean) => {
    collector.setOverlayNotificationEnabled(enabled);
    return true;
  });

  ipcMain.handle('settings:get-overlay-notification', async () => {
    return collector.getOverlayNotificationEnabled();
  });

  // 测试 Notch 弹窗（仅 dev 包注册，避免生产可触发）
  if (!app.isPackaged) {
    ipcMain.handle('test:notch-alert', async () => {
      collector.emitTestAlert();
      return true;
    });
  }

  // 周报/月报
  ipcMain.handle('report:weekly', async () => {
    return generateWeeklyReport();
  });

  ipcMain.handle('report:monthly', async (_event, year?: number, month?: number) => {
    return generateMonthlyReport(year, month);
  });

  // ===== AgentTask 今日抽屉数据源 =====
  // 给 notch 抽屉 + AgentTask 页面共用：读 ~/agentTask/INDEX.md，过滤"开始时间"前缀 == 本地今日。
  // 文件缺失/格式破损 → 返回 [] + console.warn（不抛），UI 走空态。
  ipcMain.handle('agentTask:listToday', async () => {
    return listTodayAgentTasks();
  });

  // ===== Friday 后台监控面板（六大维度快照） =====
  // 只读聚合 friday 常驻服务的运行状态：Health / Skill / Notify / Memory / Perf / Error
  // 数据源：友端口探测 / ~/.friday/workspace/ 文件 / focuscat.db friday_notifications / /tmp/friday.log
  // 不改 friday 端任何代码/数据。
  ipcMain.handle('friday-monitor:snapshot', async () => {
    try {
      return await getFridayMonitorSnapshot();
    } catch (e) {
      console.warn('[FridayMonitor] snapshot failed:', e instanceof Error ? e.message : String(e));
      throw e;
    }
  });
}

function maskApiKey(key: string): string {
  if (key.length <= 8) return '****';
  return key.substring(0, 4) + '****' + key.substring(key.length - 4);
}
