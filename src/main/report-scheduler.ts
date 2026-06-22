import cron from 'node-cron';
import {
  getWindowEvents, getAppSwitchEvents, getKeyboardEvents,
  getScreenshotInsights, getGitSnapshots, getBrowserUrlEvents,
  saveDailyReport, getDailyReport, getRecentReports,
} from './database';
import { generateDailyReport } from './ai-service';
import { WorkModeStats, APP_CATEGORY, WorkMode, ScreenshotInsight, ENTERTAINMENT_DOMAINS } from '../shared/types';
import { AgentTaskMonitor } from './agent-task-monitor';

/**
 * 日报调度器
 * 每 10 分钟自动生成/更新当天的工作日报
 */
export class ReportScheduler {
  private cronJob: cron.ScheduledTask | null = null;
  private onReportGenerated: ((date: string) => void) | null = null;
  private taskMonitor: AgentTaskMonitor | null = null;

  /** 注入 AgentTask 监控器（供日报使用） */
  setTaskMonitor(monitor: AgentTaskMonitor): void {
    this.taskMonitor = monitor;
  }

  start(onReportGenerated?: (date: string) => void): void {
    this.onReportGenerated = onReportGenerated || null;

    // 每天 20:00 自动生成当日日报
    this.cronJob = cron.schedule('0 20 * * *', () => {
      this.generateTodayReport();
    });

    console.log('[ReportScheduler] Scheduled daily report at 20:00');
  }

  stop(): void {
    if (this.cronJob) {
      this.cronJob.stop();
      this.cronJob = null;
    }
  }

  /** 手动触发生成今日日报 */
  async generateTodayReport(): Promise<void> {
    const today = new Date();
    const dateStr = formatDateStr(today);

    const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const endOfDay = startOfDay + 24 * 60 * 60 * 1000;

    await this.generateReportForRange(dateStr, startOfDay, endOfDay);
  }

  private async generateReportForRange(dateStr: string, startTs: number, endTs: number): Promise<void> {
    console.log(`[ReportScheduler] Generating report for ${dateStr}...`);

    const windowEvents = getWindowEvents(startTs, endTs);
    const appSwitchEvents = getAppSwitchEvents(startTs, endTs);
    const keyboardEvents = getKeyboardEvents(startTs, endTs);
    const screenshotInsights = getScreenshotInsights(startTs, endTs);
    const gitSnapshots = getGitSnapshots(startTs, endTs);
    const browserUrlEvents = getBrowserUrlEvents(startTs, endTs);

    if (windowEvents.length === 0) {
      console.log(`[ReportScheduler] No data for ${dateStr}, skipping`);
      return;
    }

    const modeStats = calculateModeStats(windowEvents, screenshotInsights);
    const totalWorkMinutes = modeStats.reduce((sum, s) => sum + s.durationMinutes, 0);
    const deepWorkMinutes = modeStats
      .filter(s => s.mode === 'deep_work')
      .reduce((sum, s) => sum + s.durationMinutes, 0);

    const flowSessions = calculateFlowSessions(windowEvents, keyboardEvents);
    const longestFlowMinutes = flowSessions.length > 0
      ? Math.max(...flowSessions.map(s => s.durationMinutes))
      : 0;

    const flowInterruptions = countFlowInterruptions(windowEvents, appSwitchEvents);

    // 新增：项目时间分布（基于截屏理解）
    const projectTimeMap = calculateProjectTime(screenshotInsights);

    // 新增：活动类型分布（基于截屏理解）
    const activityDistribution = calculateActivityDistribution(screenshotInsights);

    // 新增：Git 产出统计
    const gitSummary = summarizeGitActivity(gitSnapshots);

    // 新增：浏览行为分析
    const browsingSummary = summarizeBrowsing(browserUrlEvents);

    // 查询近 7 天日报供 AI 参考（纵向对比+趋势分析）
    const recentReports = getRecentReports(7).filter(r => r.date !== dateStr);

    // 灰度开关（P2-T1）：FRIDAY_DAILY_REPORT_MIGRATED=true 时日报走 friday A 形态 agent loop
    // （daily-report skill v2 + friday_submit_daily_report）。推 schedule.daily_report 事件触发，
    // 跳过本地 generateDailyReport。报告写入 friday historical-notes（focus-cat 前端回显留后续 polish）。
    if (process.env.FRIDAY_DAILY_REPORT_MIGRATED === 'true') {
      await this.publishDailyReportEvent(dateStr);
      console.log(`[ReportScheduler] Daily report delegated to friday (A-form) for ${dateStr}`);
      return;
    }

    const report = await generateDailyReport({
      date: dateStr,
      windowEvents,
      appSwitchEvents: appSwitchEvents.map(e => ({
        timestamp: e.timestamp, from_app: e.from_app, to_app: e.to_app,
      })),
      keyboardEvents: keyboardEvents.map(e => ({
        timestamp: e.timestamp, key_count: e.key_count,
      })),
      modeStats,
      totalWorkMinutes,
      deepWorkMinutes,
      longestFlowMinutes,
      flowInterruptions,
      projectTimeMap,
      activityDistribution,
      gitSummary,
      browsingSummary,
      recentReports: recentReports.length > 0 ? recentReports : undefined,
      agentTaskSummary: this.buildAgentTaskSummary(),
    });

    saveDailyReport(report);
    console.log(`[ReportScheduler] Report saved for ${dateStr}`);

    if (this.onReportGenerated) {
      this.onReportGenerated(dateStr);
    }
  }

  /** 推 schedule.daily_report 事件给 friday，触发 A 形态日报 agent loop（P2-T1 灰度）。失败仅 warn，不阻塞。 */
  private async publishDailyReportEvent(dateStr: string): Promise<void> {
    const url = process.env.FRIDAY_INFERENCE_URL || 'http://localhost:8090';
    try {
      const res = await fetch(`${url}/api/event/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'schedule.daily_report',
          timestamp: new Date().toISOString(),
          source: 'focus-cat',
          location: { directory: process.cwd() },
          data: { date: dateStr },
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        console.warn(`[ReportScheduler] friday event/publish HTTP ${res.status}`);
      }
    } catch (error) {
      console.warn('[ReportScheduler] friday daily-report delegation failed:', error);
    }
  }

  /** 构建 AgentTask 汇总数据供日报使用 */
  private buildAgentTaskSummary(): { totalTasks: number; completedToday: number; failedToday: number; inProgress: number; waitingDecision: number; tasks: Array<{ taskId: string; summary: string; status: string; startTime: string; endTime: string }> } | undefined {
    if (!this.taskMonitor) return undefined;
    const summary = this.taskMonitor.getTaskSummary();
    if (summary.totalTasks === 0) return undefined;

    // 只暴露当天相关的任务给 LLM（当天启动的 + 当天完成的 + 仍在运行中的）
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayTasks = summary.tasks.filter(t =>
      t.startTime.startsWith(todayStr) ||
      t.endTime.startsWith(todayStr) ||
      t.status === '运作中' ||
      t.status === '重试中' ||
      t.status === '等待人工决策'
    );

    if (todayTasks.length === 0) return undefined;

    return {
      totalTasks: todayTasks.length,
      completedToday: summary.completedToday,
      failedToday: summary.failedToday,
      inProgress: summary.inProgress,
      waitingDecision: summary.waitingDecision,
      tasks: todayTasks.map(t => ({
        taskId: t.taskId,
        summary: t.summary,
        status: t.status,
        startTime: t.startTime,
        endTime: t.endTime,
      })),
    };
  }
}

/** 基于窗口事件+截屏理解计算各工作模式时长 */
function calculateModeStats(
  windowEvents: Array<{ timestamp: number; app_name: string; bundle_id: string }>,
  _screenshotInsights: ScreenshotInsight[] = [],
): WorkModeStats[] {
  const durations: Record<WorkMode, number> = {
    deep_work: 0,
    shallow_work: 0,
    communication: 0,
    context_switch_tax: 0,
    low_efficiency: 0,
  };

  for (let i = 0; i < windowEvents.length - 1; i++) {
    const event = windowEvents[i];
    const nextEvent = windowEvents[i + 1];
    const durationMs = nextEvent.timestamp - event.timestamp;

    // 忽略超过 30 分钟的间隔（可能是离开电脑）
    if (durationMs > 30 * 60 * 1000) continue;

    const mode = APP_CATEGORY[event.bundle_id] || 'shallow_work';
    durations[mode] += durationMs;
  }

  const labels: Record<WorkMode, string> = {
    deep_work: '深度工作',
    shallow_work: '浅层工作',
    communication: '沟通协作',
    context_switch_tax: '上下文切换税',
    low_efficiency: '低效消耗',
  };

  return Object.entries(durations)
    .filter(([, ms]) => ms > 0)
    .map(([mode, ms]) => ({
      mode: mode as WorkMode,
      durationMinutes: Math.round(ms / 60000),
      label: labels[mode as WorkMode],
    }))
    .sort((a, b) => b.durationMinutes - a.durationMinutes);
}

/** 识别心流时段 */
function calculateFlowSessions(
  windowEvents: Array<{ timestamp: number; bundle_id: string }>,
  keyboardEvents: Array<{ timestamp: number; key_count: number }>
): Array<{ startTime: number; endTime: number; durationMinutes: number }> {
  const sessions: Array<{ startTime: number; endTime: number; durationMinutes: number }> = [];
  let flowStart: number | null = null;
  let consecutiveDeepWorkMs = 0;
  const FLOW_THRESHOLD_MS = 15 * 60 * 1000;

  for (let i = 0; i < windowEvents.length - 1; i++) {
    const event = windowEvents[i];
    const nextEvent = windowEvents[i + 1];
    const durationMs = nextEvent.timestamp - event.timestamp;

    if (durationMs > 30 * 60 * 1000) {
      if (flowStart !== null) {
        const endTime = event.timestamp;
        sessions.push({
          startTime: flowStart,
          endTime,
          durationMinutes: Math.round((endTime - flowStart) / 60000),
        });
        flowStart = null;
      }
      consecutiveDeepWorkMs = 0;
      continue;
    }

    const isDeepWork = APP_CATEGORY[event.bundle_id] === 'deep_work';

    if (isDeepWork) {
      consecutiveDeepWorkMs += durationMs;
      if (consecutiveDeepWorkMs >= FLOW_THRESHOLD_MS && flowStart === null) {
        flowStart = event.timestamp - consecutiveDeepWorkMs + FLOW_THRESHOLD_MS;
      }
    } else {
      if (flowStart !== null) {
        sessions.push({
          startTime: flowStart,
          endTime: event.timestamp,
          durationMinutes: Math.round((event.timestamp - flowStart) / 60000),
        });
        flowStart = null;
      }
      consecutiveDeepWorkMs = 0;
    }
  }

  // 处理最后一个心流段
  if (flowStart !== null && windowEvents.length > 0) {
    const lastEvent = windowEvents[windowEvents.length - 1];
    sessions.push({
      startTime: flowStart,
      endTime: lastEvent.timestamp,
      durationMinutes: Math.round((lastEvent.timestamp - flowStart) / 60000),
    });
  }

  return sessions;
}

/** 统计心流被打断的次数 */
function countFlowInterruptions(
  windowEvents: Array<{ timestamp: number; bundle_id: string }>,
  appSwitchEvents: Array<{ timestamp: number; from_bundle_id: string; to_bundle_id: string }>
): number {
  const imBundleIds = new Set([
    'com.alibaba.DingTalkMac', 'com.tencent.xinWeChat', 'com.tencent.qq',
    'com.slack.Slack', 'us.zoom.xos', 'com.microsoft.teams2',
  ]);
  const deepWorkBundleIds = new Set([
    'com.microsoft.VSCode', 'com.apple.dt.Xcode', 'com.jetbrains.intellij',
    'com.sublimetext.4', 'com.googlecode.iterm2', 'com.apple.Terminal',
  ]);

  let interruptions = 0;
  for (const switchEvent of appSwitchEvents) {
    if (deepWorkBundleIds.has(switchEvent.from_bundle_id) && imBundleIds.has(switchEvent.to_bundle_id)) {
      interruptions++;
    }
  }
  return interruptions;
}

/** 基于截屏理解计算项目时间分布 */
function calculateProjectTime(insights: ScreenshotInsight[]): Record<string, number> {
  const projectMinutes: Record<string, number> = {};
  for (const insight of insights) {
    const project = insight.projectName || '其他';
    projectMinutes[project] = (projectMinutes[project] || 0) + 1; // 每次截屏代表 1 分钟
  }
  return projectMinutes;
}

/** 基于截屏理解计算活动类型分布 */
function calculateActivityDistribution(insights: ScreenshotInsight[]): Record<string, number> {
  const activityMinutes: Record<string, number> = {};
  const activityLabels: Record<string, string> = {
    coding: '编码', ai_collab: 'AI 协作', reading_docs: '阅读文档', browsing: '浏览', chatting: '聊天',
    meeting: '会议', designing: '设计', debugging: '调试', idle: '空闲',
    entertainment: '娱乐', unknown: '其他',
  };
  for (const insight of insights) {
    const label = activityLabels[insight.primaryActivity] || insight.primaryActivity;
    activityMinutes[label] = (activityMinutes[label] || 0) + 1; // 每次截屏代表 1 分钟
  }
  return activityMinutes;
}

/** 汇总 Git 活动 */
function summarizeGitActivity(snapshots: import('../shared/types').GitSnapshot[]): {
  totalCommits: number; totalInsertions: number; totalDeletions: number; projects: string[];
} {
  const commitHashes = new Set<string>();
  let totalInsertions = 0;
  let totalDeletions = 0;
  const projects = new Set<string>();

  for (const snapshot of snapshots) {
    projects.add(snapshot.projectName);
    for (const commit of snapshot.recentCommits) {
      if (!commitHashes.has(commit.hash)) {
        commitHashes.add(commit.hash);
        totalInsertions += commit.insertions;
        totalDeletions += commit.deletions;
      }
    }
  }

  return {
    totalCommits: commitHashes.size,
    totalInsertions,
    totalDeletions,
    projects: Array.from(projects),
  };
}

/** 汇总浏览行为 */
function summarizeBrowsing(urlEvents: Array<{ domain: string; timestamp: number }>): {
  topDomains: Array<{ domain: string; visits: number }>;
  entertainmentMinutes: number;
  workMinutes: number;
} {
  const domainCounts: Record<string, number> = {};
  let entertainmentVisits = 0;
  let workVisits = 0;

  for (const event of urlEvents) {
    domainCounts[event.domain] = (domainCounts[event.domain] || 0) + 1;
    const isEntertainment = ENTERTAINMENT_DOMAINS.some(d => event.domain.includes(d));
    if (isEntertainment) {
      entertainmentVisits++;
    } else {
      workVisits++;
    }
  }

  const topDomains = Object.entries(domainCounts)
    .map(([domain, visits]) => ({ domain, visits }))
    .sort((a, b) => b.visits - a.visits)
    .slice(0, 10);

  // 粗估每次 URL 事件代表约 15 秒
  return {
    topDomains,
    entertainmentMinutes: Math.round(entertainmentVisits * 15 / 60),
    workMinutes: Math.round(workVisits * 15 / 60),
  };
}

function formatDateStr(date: Date): string {
  const year = date.getFullYear();
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  const day = date.getDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}
