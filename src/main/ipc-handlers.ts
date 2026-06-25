import { ipcMain, shell } from 'electron';
import { getApiKey, saveApiKey, deleteApiKey, validateApiKey } from './ai-service';
import { getDailyReport, getRecentReports, getTimelineEntries, getHeatmapData, getTodayStats, getTimelineDistribution } from './database';
import { Collector } from './collector';
import { ReportScheduler } from './report-scheduler';

/**
 * 注册所有 IPC 处理器
 * 供渲染进程（React UI）调用主进程能力
 */
export function registerIpcHandlers(collector: Collector, reportScheduler: ReportScheduler): void {
  // 系统能力
  ipcMain.handle('shell:open-external', async (_event, url: string) => {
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

  ipcMain.handle('report:generate-now', async () => {
    await reportScheduler.generateTodayReport();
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
    return collector.getTaskMonitor().getTaskAnalysis();
  });
}

function maskApiKey(key: string): string {
  if (key.length <= 8) return '****';
  return key.substring(0, 4) + '****' + key.substring(key.length - 4);
}
