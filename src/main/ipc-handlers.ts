import { ipcMain, shell } from 'electron';
import { getTimelineEntries, getTimelineDistribution, getHeatmapData } from './database';
import { AgentTaskMonitor } from './agent-task-monitor';
import { ScreenshotService } from './screenshot-service';
import { listTodayAgentTasks } from './agent-task-index';

/**
 * 注册所有 IPC 处理器
 * 供渲染进程（React UI）调用主进程能力
 */
export function registerIpcHandlers(taskMonitor: AgentTaskMonitor, screenshotService: ScreenshotService): void {
  // 系统能力
  ipcMain.handle('shell:open-external', async (_event, url: string) => {
    // 仅允许 http/https，防止 file://、smb://、自定义 URI handler 被触发（XSS 可打开任意 URI）
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('blocked non-http(s) url: ' + String(url));
    }
    await shell.openExternal(url);
    return true;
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

  // AgentTask 任务汇总
  ipcMain.handle('agent-task:summary', () => {
    return taskMonitor.getTaskSummary();
  });

  // AgentTask 完整分析（含 LLM 归类 + 统计）
  ipcMain.handle('agent-task:analysis', async () => {
    const t0 = Date.now();
    try {
      const r = await taskMonitor.getTaskAnalysis();
      console.log(`[AgentTask] analysis served in ${Date.now() - t0}ms`);
      return r;
    } catch (e) {
      console.error('[AgentTask] analysis failed:', e);
      throw e;
    }
  });

  // AgentTask 天级别分析（每日产能饱和度）
  ipcMain.handle('agent-task:daily-analysis', async (_event, days?: number) => {
    return taskMonitor.getDailyTaskAnalysis(days);
  });

  // ===== AgentTask 今日抽屉数据源 =====
  // 给 notch 抽屉 + AgentTask 页面共用：读 ~/agentTask/INDEX.md，过滤"开始时间"前缀 == 本地今日。
  // 文件缺失/格式破损 → 返回 [] + console.warn（不抛），UI 走空态。
  ipcMain.handle('agentTask:listToday', async () => {
    return listTodayAgentTasks();
  });
}
