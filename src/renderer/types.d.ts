import { DailyReport, FlowState, AgentTaskSummary, AgentTaskAnalysis, TimelineDistribution } from '../shared/types';

interface FocusCatApi {
  openExternal: (url: string) => Promise<boolean>;
  getApiKey: () => Promise<string | null>;
  saveApiKey: (key: string) => Promise<boolean>;
  validateApiKey: (key: string) => Promise<boolean>;
  deleteApiKey: () => Promise<boolean>;
  apiKeyExists: () => Promise<boolean>;
  getReport: (date: string) => Promise<DailyReport | null>;
  getRecentReports: (limit?: number) => Promise<DailyReport[]>;
  generateReportNow: () => Promise<boolean>;
  getFlowState: () => Promise<{ state: FlowState; durationMinutes: number; flowDurationMinutes: number; flowDescription?: string }>;
  getTimelineEntries: (startTs: number, endTs: number) => Promise<Array<{ timestamp: number; primaryActivity: string; activityDetail: string; contentCategory: string }>>;
  getTimelineDistribution: (startTs: number, endTs: number) => Promise<TimelineDistribution>;
  getHeatmapData: (startTs: number, endTs: number) => Promise<Array<{ date: string; hour: number; count: number }>>;
  getTodayStats: (startTs: number, endTs: number) => Promise<{ eventCount: number; insightCount: number; firstEventTs: number | null; lastEventTs: number | null; focusMinutes: number; topActivity: string | null }>;
  setAdvisorEnabled: (enabled: boolean) => Promise<boolean>;
  getTodayAlerts: () => Promise<Array<{ timestamp: number; message: string; level: number }>>;
  getAgentTaskSummary: () => Promise<AgentTaskSummary>;
  getAgentTaskAnalysis: () => Promise<AgentTaskAnalysis>;
  onNavigate: (callback: (page: string) => void) => void;
}

declare global {
  interface Window {
    focusCatApi: FocusCatApi;
  }
}

export {};
