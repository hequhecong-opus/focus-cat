import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('agentDispatcherApi', {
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
  generateReportNow: (date?: string) => ipcRenderer.invoke('report:generate-now', date),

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

  // AgentTask 天级别分析（每日产能饱和度）
  getAgentTaskDailyAnalysis: (days?: number) => ipcRenderer.invoke('agent-task:daily-analysis', days),

  // AgentTask 今日抽屉（notch hover + AgentTask 页可共用）：channel = 'agentTask:listToday'
  listTodayAgentTasks: () => ipcRenderer.invoke('agentTask:listToday'),

  // 晨间规划
  getYesterdaySuggestions: () => ipcRenderer.invoke('day-planning:yesterday-suggestions'),
  saveDayGoals: (goals: string[]) => ipcRenderer.invoke('day-planning:save-goals', goals),

  // 通用 invoke（供新页面使用）
  invoke: (channel: string, ...args: any[]) => ipcRenderer.invoke(channel, ...args),

  // 导航事件监听（返回 unsubscribe，避免重复挂载累积 listener）
  onNavigate: (callback: (page: string) => void) => {
    const handler = (_event: unknown, page: string) => callback(page);
    ipcRenderer.on('navigate', handler);
    return () => { ipcRenderer.removeListener('navigate', handler); };
  },

  // 主题变化监听
  onThemeChange: (callback: (isDark: boolean) => void) => {
    const handler = (_event: any, isDark: boolean) => callback(isDark);
    ipcRenderer.on('theme:changed', handler);
    return () => { ipcRenderer.removeListener('theme:changed', handler); };
  },
  getTheme: () => ipcRenderer.invoke('theme:get'),

  // ===== 三档主题偏好（'light' | 'dark' | 'auto'）=====
  // 与 getTheme/onThemeChange 共存，互不替代：
  //  - getTheme/onThemeChange：返回布尔 isDark，用于 applyTheme(data-theme)
  //  - getThemePreference/setThemePreference：读写三档枚举（持久化到 userData）
  getThemePreference: () => ipcRenderer.invoke('theme:getPreference'),
  setThemePreference: (preference: 'light' | 'dark' | 'auto') =>
    ipcRenderer.invoke('theme:setPreference', { preference }),

  // Focus Session tick 监听
  onSessionTick: (callback: (state: any) => void) => {
    const handler = (_event: any, state: any) => callback(state);
    ipcRenderer.on('focus-session:tick', handler);
    return () => { ipcRenderer.removeListener('focus-session:tick', handler); };
  },

  // ===== 灵宠等级（Pet Level）=====
  getPetLevel: () => ipcRenderer.invoke('pet:get-level'),
  setPetLevel: (level: 1 | 2 | 3 | 4) => ipcRenderer.invoke('pet:set-level', { level }),
  listPetLevels: () => ipcRenderer.invoke('pet:list-all'),

  // ===== 灵宠变身（Spirit Pet Morph）=====
  triggerSpiritPet: () => ipcRenderer.invoke('pet:trigger-spirit'),

  // ===== Friday 通知历史 / 未读 =====
  listNotifications: (opts?: { limit?: number; offset?: number; onlyUnread?: boolean }) =>
    ipcRenderer.invoke('notifications:list', opts),
  getUnreadNotificationCount: () => ipcRenderer.invoke('notifications:unread-count'),
  markNotificationRead: (id: number) => ipcRenderer.invoke('notifications:mark-read', { id }),
  markAllNotificationsRead: () => ipcRenderer.invoke('notifications:mark-read', { all: true }),
  clearNotifications: (onlyRead?: boolean) => ipcRenderer.invoke('notifications:clear', { onlyRead }),
  // 未读角标刷新推送（主进程 → 渲染）
  onUnreadUpdated: (callback: (count: number) => void) => {
    const handler = (_event: any, count: number) => callback(count);
    ipcRenderer.on('notifications:unread-updated', handler);
    return () => { ipcRenderer.removeListener('notifications:unread-updated', handler); };
  },

  // ===== Friday 监控面板：六大维度快照 =====
  getFridayMonitorSnapshot: () => ipcRenderer.invoke('friday-monitor:snapshot'),
});
