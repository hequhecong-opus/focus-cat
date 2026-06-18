import { DailyReport, FlowState, AgentTaskSummary, AgentTaskAnalysis, DailyTaskAnalysis } from '../shared/types';

interface FocusSessionState {
  status: 'idle' | 'active' | 'paused' | 'break' | 'completed';
  durationMinutes: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  goal: string;
  startedAt: number | null;
  distractionCount: number;
}

interface FocusCatApi {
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
  getHeatmapData: (startTs: number, endTs: number) => Promise<Array<{ date: string; hour: number; count: number }>>;
  getTodayStats: (startTs: number, endTs: number) => Promise<{ eventCount: number; insightCount: number; firstEventTs: number | null; lastEventTs: number | null; focusMinutes: number; topActivity: string | null }>;
  setAdvisorEnabled: (enabled: boolean) => Promise<boolean>;
  getTodayAlerts: () => Promise<Array<{ timestamp: number; message: string; level: number }>>;
  getAgentTaskSummary: () => Promise<AgentTaskSummary>;
  getAgentTaskAnalysis: () => Promise<AgentTaskAnalysis>;
  getAgentTaskDailyAnalysis: (days?: number) => Promise<DailyTaskAnalysis>;
  getYesterdaySuggestions: () => Promise<Array<{ action: string; reason: string; expectedEffect: string; verificationCondition?: string }>>;
  saveDayGoals: (goals: string[]) => Promise<boolean>;
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  onNavigate: (callback: (page: string) => void) => void;
  onSessionTick?: (callback: (state: FocusSessionState) => void) => (() => void) | undefined;
}

declare global {
  interface Window {
    focusCatApi: FocusCatApi;
  }
}

export {};
