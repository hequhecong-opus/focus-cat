import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('focusCatApi', {
  // 系统能力
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),

  // API Key 管理
  getApiKey: () => ipcRenderer.invoke('api-key:get'),
  saveApiKey: (key: string) => ipcRenderer.invoke('api-key:save', key),
  validateApiKey: (key: string) => ipcRenderer.invoke('api-key:validate', key),
  deleteApiKey: () => ipcRenderer.invoke('api-key:delete'),
  apiKeyExists: () => ipcRenderer.invoke('api-key:exists'),

  // 日报
  getReport: (date: string) => ipcRenderer.invoke('report:get', date),
  getRecentReports: (limit?: number) => ipcRenderer.invoke('report:recent', limit),
  generateReportNow: () => ipcRenderer.invoke('report:generate-now'),

  // 心流状态
  getFlowState: () => ipcRenderer.invoke('flow:state'),

  // 时间线
  getTimelineEntries: (startTs: number, endTs: number) => ipcRenderer.invoke('timeline:entries', startTs, endTs),

  // 时间线看板聚合分布（活动类型/项目/工作模式 + 小时/每日直方图）
  getTimelineDistribution: (startTs: number, endTs: number) => ipcRenderer.invoke('timeline:distribution', startTs, endTs),

  // 热力图
  getHeatmapData: (startTs: number, endTs: number) => ipcRenderer.invoke('heatmap:data', startTs, endTs),

  // 今日统计
  getTodayStats: (startTs: number, endTs: number) => ipcRenderer.invoke('today:stats', startTs, endTs),

  // 猫咪提示开关
  setAdvisorEnabled: (enabled: boolean) => ipcRenderer.invoke('advisor:set-enabled', enabled),

  // 今日提醒记录
  getTodayAlerts: () => ipcRenderer.invoke('advisor:today-alerts'),

  // AgentTask 任务汇总
  getAgentTaskSummary: () => ipcRenderer.invoke('agent-task:summary'),

  // AgentTask 完整分析（含 LLM 归类 + 统计）
  getAgentTaskAnalysis: () => ipcRenderer.invoke('agent-task:analysis'),

  // 导航事件监听
  onNavigate: (callback: (page: string) => void) => {
    ipcRenderer.on('navigate', (_event, page) => callback(page));
  },
});
