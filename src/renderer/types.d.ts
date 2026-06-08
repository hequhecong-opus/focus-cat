import { DailyReport, FlowState } from '../shared/types';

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
  getFlowState: () => Promise<{ state: FlowState; durationMinutes: number; flowDurationMinutes: number }>;
  setAdvisorEnabled: (enabled: boolean) => Promise<boolean>;
  onNavigate: (callback: (page: string) => void) => void;
}

declare global {
  interface Window {
    focusCatApi: FocusCatApi;
  }
}

export {};
