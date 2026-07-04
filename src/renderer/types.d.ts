import { DailyReport, FlowState, AgentTaskSummary, AgentTaskAnalysis, TimelineDistribution, DailyTaskAnalysis, NotificationRecord, ThemePreference, AgentTaskTodayRow, FridayMonitorSnapshot } from '../shared/types';

interface FocusSessionState {
  status: 'idle' | 'active' | 'paused' | 'break' | 'completed';
  durationMinutes: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  goal: string;
  startedAt: number | null;
  distractionCount: number;
}

interface AgentDispatcherApi {
  openExternal: (url: string) => Promise<boolean>;
  getApiKey: () => Promise<string | null>;
  saveApiKey: (key: string) => Promise<boolean>;
  validateApiKey: (key: string) => Promise<boolean>;
  deleteApiKey: () => Promise<boolean>;
  apiKeyExists: () => Promise<boolean>;
  getReport: (date: string) => Promise<DailyReport | null>;
  getRecentReports: (limit?: number) => Promise<DailyReport[]>;
  generateReportNow: (date?: string) => Promise<boolean>;
  getFlowState: () => Promise<{ state: FlowState; durationMinutes: number; flowDurationMinutes: number; flowDescription?: string }>;
  getTimelineEntries: (startTs: number, endTs: number) => Promise<Array<{ timestamp: number; primaryActivity: string; activityDetail: string; contentCategory: string }>>;
  getTimelineDistribution: (startTs: number, endTs: number) => Promise<TimelineDistribution>;
  getHeatmapData: (startTs: number, endTs: number) => Promise<Array<{ date: string; hour: number; count: number }>>;
  getTodayStats: (startTs: number, endTs: number) => Promise<{ eventCount: number; insightCount: number; firstEventTs: number | null; lastEventTs: number | null; focusMinutes: number; topActivity: string | null }>;
  setAdvisorEnabled: (enabled: boolean) => Promise<boolean>;
  getTodayAlerts: () => Promise<Array<{ timestamp: number; message: string; level: number }>>;
  getAgentTaskSummary: () => Promise<AgentTaskSummary>;
  getAgentTaskAnalysis: () => Promise<AgentTaskAnalysis>;
  getAgentTaskDailyAnalysis: (days?: number) => Promise<DailyTaskAnalysis>;
  /**
   * AgentTask 今日抽屉数据源（notch hover 抽屉用，AgentTask 页也可共用）。
   * IPC channel: `agentTask:listToday`
   * 解析 ~/agentTask/INDEX.md，过滤"开始时间"前缀 == 本机今日 YYYY-MM-DD。
   * 文件缺失/格式破损时返回 []。
   */
  listTodayAgentTasks: () => Promise<AgentTaskTodayRow[]>;
  getYesterdaySuggestions: () => Promise<Array<{ action: string; reason: string; expectedEffect: string; verificationCondition?: string }>>;
  saveDayGoals: (goals: string[]) => Promise<boolean>;
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  // 导航事件监听（返回 unsubscribe，避免重复挂载累积 listener）
  onNavigate: (callback: (page: string) => void) => () => void;
  // 主题：跟随系统深色/亮色
  getTheme: () => Promise<boolean>;
  onThemeChange: (callback: (isDark: boolean) => void) => () => void;
  // 三档主题偏好（'light' | 'dark' | 'auto'）
  getThemePreference: () => Promise<ThemePreference>;
  setThemePreference: (preference: ThemePreference) => Promise<{ ok: boolean; preference?: ThemePreference; isDark?: boolean; error?: string }>;
  onSessionTick?: (callback: (state: FocusSessionState) => void) => (() => void) | undefined;
  // 灵宠等级
  getPetLevel?: () => Promise<{ level: number; spec: any }>;
  setPetLevel?: (level: 1 | 2 | 3 | 4) => Promise<{ ok: boolean; level?: number; error?: string }>;
  listPetLevels?: () => Promise<Array<{ level: number; name: string; displayName: string; emoji: string }>>;
  // 灵宠变身
  triggerSpiritPet?: () => Promise<{ ok: boolean; level: number; spiritName: string }>;
  // Friday 通知历史 / 未读
  listNotifications?: (opts?: { limit?: number; offset?: number; onlyUnread?: boolean }) => Promise<NotificationRecord[]>;
  getUnreadNotificationCount?: () => Promise<number>;
  markNotificationRead?: (id: number) => Promise<{ updated: number }>;
  markAllNotificationsRead?: () => Promise<{ updated: number }>;
  clearNotifications?: (onlyRead?: boolean) => Promise<{ deleted: number }>;
  onUnreadUpdated?: (callback: (count: number) => void) => (() => void) | undefined;
  // Friday 监控面板：六大维度只读快照
  getFridayMonitorSnapshot?: () => Promise<FridayMonitorSnapshot>;
}

declare global {
  interface Window {
    agentDispatcherApi: AgentDispatcherApi;
  }
}

export {};
