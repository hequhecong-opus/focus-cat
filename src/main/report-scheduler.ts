import cron from 'node-cron';
import {
  getWindowEvents, getAppSwitchEvents, getKeyboardEvents,
  getScreenshotInsights, getGitSnapshots, getBrowserUrlEvents,
  saveDailyReport, getDailyReport, getRecentReports, runDataCleanup,
} from './database';
import { generateDailyReport } from './ai-service';
import {
  WorkModeStats, APP_CATEGORY, WorkMode, ScreenshotInsight,
  ENTERTAINMENT_DOMAINS, IM_BUNDLE_IDS, DEEP_WORK_BUNDLE_IDS, DailyReport,
  WeeklyReport, MonthlyReport, DimensionWeekComparison,
  BROWSER_BUNDLE_IDS, DEEP_WORK_DOMAINS,
} from '../shared/types';
import { AgentTaskMonitor } from './agent-task-monitor';

/**
 * 日报调度器
 * 动态触发：当用户 idle > 20 分钟且当日数据充足时自动生成日报
 * Fallback：每天 20:00 cron 兜底触发
 */
export class ReportScheduler {
  private cronJob: cron.ScheduledTask | null = null;
  private onReportGenerated: ((date: string) => void) | null = null;
  private taskMonitor: AgentTaskMonitor | null = null;
  /** 今日是否已生成日报（避免重复） */
  private todayReportGenerated: boolean = false;
  /** 报告生成进行中锁：防止 cron 20:00 + idle 60s 并发触发两次 LLM + DB 写入 */
  private reportInFlight: boolean = false;
  /** 用户空闲秒数（由外部注入） */
  private currentIdleSeconds: number = 0;
  /** idle 触发检测定时器 */
  private idleCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** idle 触发阈值（秒）：用户空闲超过此值时考虑生成日报 */
  private static readonly IDLE_TRIGGER_THRESHOLD_SEC = 20 * 60;
  /** 数据充足阈值：至少需要多少条 window_events 才认为数据充足 */
  private static readonly MIN_DATA_EVENTS = 50;
  /** 周级清理 cron */
  private cleanupCronJob: cron.ScheduledTask | null = null;
  /** 每日零点重置 todayReportGenerated 的 cron */
  private resetCronJob: cron.ScheduledTask | null = null;

  /** 注入 AgentTask 监控器（供日报使用） */
  setTaskMonitor(monitor: AgentTaskMonitor): void {
    this.taskMonitor = monitor;
  }

  start(onReportGenerated?: (date: string) => void): void {
    this.onReportGenerated = onReportGenerated || null;

    // Fallback: 每天 20:00 兜底生成当日日报
    this.cronJob = cron.schedule('0 20 * * *', () => {
      this.generateTodayReport().catch(e => console.error('[ReportScheduler] 20:00 cron report error:', e));
    });

    // 每 60 秒检测一次 idle 状态，满足条件时动态触发
    this.idleCheckTimer = setInterval(() => {
      this.checkIdleTrigger();
    }, 60 * 1000);

    // 每日零点重置 todayReportGenerated 标记
    this.resetCronJob = cron.schedule('0 0 * * *', () => {
      this.todayReportGenerated = false;
      this.reportInFlight = false;
    });

    // 每周日凌晨 3:00 运行数据清理（聚合归档 30 天前的高频原始事件）
    this.cleanupCronJob = cron.schedule('0 3 * * 0', () => {
      console.log('[ReportScheduler] Weekly data cleanup triggered');
      try {
        const result = runDataCleanup();
        console.log(`[ReportScheduler] Cleanup done: ${result.archivedDays} days archived, ${result.deletedRows} rows deleted`);
      } catch (e) {
        console.error('[ReportScheduler] Weekly data cleanup failed:', e);
      }
    });

    console.log('[ReportScheduler] Scheduled: dynamic idle trigger + 20:00 fallback + weekly cleanup');
  }

  stop(): void {
    if (this.cronJob) {
      this.cronJob.stop();
      this.cronJob = null;
    }
    if (this.resetCronJob) {
      this.resetCronJob.stop();
      this.resetCronJob = null;
    }
    if (this.cleanupCronJob) {
      this.cleanupCronJob.stop();
      this.cleanupCronJob = null;
    }
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
  }

  /** 外部注入当前用户空闲秒数（由 systemState 事件驱动） */
  updateIdleSeconds(idleSeconds: number): void {
    this.currentIdleSeconds = idleSeconds;
  }

  /** 检测 idle 条件，满足时动态触发日报生成 */
  private checkIdleTrigger(): void {
    if (this.todayReportGenerated) return;

    const now = new Date();
    const hour = now.getHours();
    // 仅在 17:00 ~ 23:59 之间允许 idle 触发（避免午休误触发）
    if (hour < 17) return;

    if (this.currentIdleSeconds >= ReportScheduler.IDLE_TRIGGER_THRESHOLD_SEC) {
      // 检查今日数据是否充足
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const todayEnd = todayStart + 24 * 60 * 60 * 1000;
      const windowEvents = getWindowEvents(todayStart, todayEnd);
      if (windowEvents.length >= ReportScheduler.MIN_DATA_EVENTS) {
        console.log(`[ReportScheduler] Idle trigger: ${this.currentIdleSeconds}s idle, ${windowEvents.length} events`);
        this.generateTodayReport().catch(e => console.error('[ReportScheduler] idle trigger report error:', e));
      }
    }
  }

  /** 手动触发生成日报，默认今天，可指定日期（YYYY-MM-DD） */
  async generateTodayReport(dateStr?: string): Promise<void> {
    // Dedup：今日日报已生成则直接返回（避免 17:00-23:59 idle 60s 重复触发）
    if (!dateStr && this.todayReportGenerated) {
      console.log('[ReportScheduler] Today report already generated, skipping');
      return;
    }
    // In-flight 锁：防止 cron 20:00 + idle 60s 在 LLM ~30s 运行期间并发触发两次报告
    if (this.reportInFlight) {
      console.log('[ReportScheduler] Report generation in flight, skipping');
      return;
    }
    this.reportInFlight = true;
    try {
      const target = dateStr ? parseDateStr(dateStr) : new Date();
      const formattedDate = dateStr || formatDateStr(target);

      const startOfDay = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
      const endOfDay = startOfDay + 24 * 60 * 60 * 1000;

      await this.generateReportForRange(formattedDate, startOfDay, endOfDay);
    } catch (error) {
      // 失败时仅记录，不抛出（cron/idle 调用方已有 .catch）；下次触发可重试
      console.error('[ReportScheduler] generateTodayReport failed:', error);
    } finally {
      this.reportInFlight = false;
    }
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

    const modeStats = calculateModeStats(windowEvents, screenshotInsights, browserUrlEvents);
    const totalWorkMinutes = modeStats.reduce((sum, s) => sum + s.durationMinutes, 0);
    const deepWorkMinutes = modeStats
      .filter(s => s.mode === 'deep_work')
      .reduce((sum, s) => sum + s.durationMinutes, 0);

    const flowSessions = calculateFlowSessions(windowEvents, keyboardEvents, browserUrlEvents);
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
    //
    // bugfix 20260630_151949_修复日报功能：原写法 `!== 'false'` 默认走 friday，但 friday→focus-cat
    // 前端回显仍是 TODO，导致 TodayPage `getRecentReports` 永远拿不到当日日报，UI 视角等同失效。
    // 恢复为 opt-in 语义（=== 'true' 才走 friday），默认运行本地 LLM/规则 pipeline + saveDailyReport。
    if (process.env.FRIDAY_DAILY_REPORT_MIGRATED === 'true') {
      await this.publishDailyReportEvent(dateStr);
      // 标记今日已生成，避免 17:00-23:59 idle 60s 重复推 friday 事件
      this.todayReportGenerated = true;
      console.log(`[ReportScheduler] Daily report delegated to friday (A-form) for ${dateStr}`);
      return;
    }

    // === 5 维度评价体系新增指标 ===
    // D2 注意力健康：语义打断（替代裸 App 切换次数）
    const semanticInterruption = calculateSemanticInterruptions(
      windowEvents,
      screenshotInsights,
      totalWorkMinutes,
    );

    // D5 沟通协作质量：仅基于截屏结构化字段
    const communicationQuality = calculateCommunicationQuality(screenshotInsights);

    // 结构化 7 天趋势（含今日箭头）
    const trendLines = calculateTrendMetrics(recentReports, {
      totalWorkMinutes,
      deepWorkMinutes,
      longestFlowMinutes,
      flowInterruptions,
      semanticInterruptions: semanticInterruption.semanticInterruptions,
      fragmentationIndex: semanticInterruption.fragmentationIndex,
    });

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
      // 新指标
      semanticInterruption,
      communicationQuality,
      trendLines,
      // Stage 1 切片所需
      screenshotInsights,
      dayStartTs: startTs,
    });

    saveDailyReport(report);
    console.log(`[ReportScheduler] Report saved for ${dateStr}`);
    this.todayReportGenerated = true;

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
  browserUrlEvents: Array<{ timestamp: number; url: string; domain: string }> = [],
): WorkModeStats[] {
  const durations: Record<WorkMode, number> = {
    deep_work: 0,
    shallow_work: 0,
    communication: 0,
    context_switch_tax: 0,
    low_efficiency: 0,
  };

  const browserBundleIdSet = new Set(BROWSER_BUNDLE_IDS);
  const deepWorkDomainSet = new Set(DEEP_WORK_DOMAINS);

  for (let i = 0; i < windowEvents.length - 1; i++) {
    const event = windowEvents[i];
    const nextEvent = windowEvents[i + 1];
    const durationMs = nextEvent.timestamp - event.timestamp;

    // 忽略超过 30 分钟的间隔（可能是离开电脑）
    if (durationMs > 30 * 60 * 1000) continue;

    let mode: WorkMode;

    if (APP_CATEGORY[event.bundle_id]) {
      mode = APP_CATEGORY[event.bundle_id];
    } else if (browserBundleIdSet.has(event.bundle_id)) {
      // 浏览器：通过最近的 URL 事件判断是否为深度工作域名
      mode = resolveBrowserWorkMode(event.timestamp, nextEvent.timestamp, browserUrlEvents, deepWorkDomainSet);
    } else {
      mode = 'shallow_work';
    }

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

/**
 * 根据浏览器 URL 事件判断某段浏览器使用时间的工作模式。
 * 如果该时间段内的最近 URL 属于深度工作域名，则归类为 deep_work。
 */
function resolveBrowserWorkMode(
  startTs: number,
  endTs: number,
  browserUrlEvents: Array<{ timestamp: number; url: string; domain: string }>,
  deepWorkDomainSet: Set<string>,
): WorkMode {
  // 找到该时间窗口内或之前最近的浏览器 URL 事件
  let latestUrl: { domain: string } | null = null;
  for (const urlEvent of browserUrlEvents) {
    if (urlEvent.timestamp <= endTs) {
      if (urlEvent.timestamp >= startTs || !latestUrl) {
        latestUrl = urlEvent;
      }
    }
    if (urlEvent.timestamp > endTs) break;
  }

  if (latestUrl) {
    // 检查域名是否匹配深度工作域名列表（支持子域名匹配）
    for (const deepDomain of deepWorkDomainSet) {
      if (latestUrl.domain === deepDomain || latestUrl.domain.endsWith('.' + deepDomain)) {
        return 'deep_work';
      }
    }
  }

  return 'shallow_work';
}

/** 识别心流时段 */
function calculateFlowSessions(
  windowEvents: Array<{ timestamp: number; bundle_id: string }>,
  keyboardEvents: Array<{ timestamp: number; key_count: number }>,
  browserUrlEvents: Array<{ timestamp: number; url: string; domain: string }> = [],
): Array<{ startTime: number; endTime: number; durationMinutes: number }> {
  const sessions: Array<{ startTime: number; endTime: number; durationMinutes: number }> = [];
  let flowStart: number | null = null;
  let consecutiveDeepWorkMs = 0;
  const FLOW_THRESHOLD_MS = 15 * 60 * 1000;

  const browserBundleIdSet = new Set(BROWSER_BUNDLE_IDS);
  const deepWorkDomainSet = new Set(DEEP_WORK_DOMAINS);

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

    let isDeepWork = APP_CATEGORY[event.bundle_id] === 'deep_work';
    // 浏览器 URL 深度工作判定
    if (!isDeepWork && browserBundleIdSet.has(event.bundle_id)) {
      isDeepWork = resolveBrowserWorkMode(event.timestamp, nextEvent.timestamp, browserUrlEvents, deepWorkDomainSet) === 'deep_work';
    }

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
  const deepWorkBundleIds = new Set(DEEP_WORK_BUNDLE_IDS);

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
    const isEntertainment = ENTERTAINMENT_DOMAINS.some(d => event.domain === d || event.domain.endsWith('.' + d));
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

function parseDateStr(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(year, month - 1, day);
}

// ===== 5 维度评价体系新增计算函数 =====

/** 语义打断分析结果（D2 注意力健康核心指标） */
export interface SemanticInterruptionResult {
  /** 语义打断次数（不是裸切换） */
  semanticInterruptions: number;
  /** 平均恢复到深度工作的时长（分钟） */
  avgRecoveryMinutes: number;
  /** 碎片指数 = 打断次数 × 平均恢复时长 / 总工作分钟数（健康线 < 0.05） */
  fragmentationIndex: number;
  /** 正常工具联动次数（同一任务内的多工具切换，不算打断） */
  normalToolSwitches: number;
  /** 打断详情列表 */
  interruptionDetails: Array<{
    timestamp: number;
    fromApp: string;
    toApp: string;
    recoveryMinutes: number;
    reason: string;
  }>;
}

/**
 * 计算语义打断（替代裸 App 切换次数）。
 *
 * 判断规则：
 * 1. 从深度工作 APP 切到 IM/娱乐 APP
 * 2. 在该非深度 APP 停留 > 2 分钟（排除快速查看）
 * 3. 切回深度工作 APP 后，恢复到稳定深度工作的时长 > 5 分钟才算一次有效打断
 * 4. 利用最近一条截屏洞察的 chatContext / browsingContext 推断打断原因
 */
export function calculateSemanticInterruptions(
  windowEvents: Array<{ timestamp: number; app_name: string; bundle_id: string }>,
  insights: ScreenshotInsight[],
  totalWorkMinutes: number,
): SemanticInterruptionResult {
  const deepSet = new Set<string>(DEEP_WORK_BUNDLE_IDS);
  const interruptSet = new Set<string>(IM_BUNDLE_IDS);
  const ENTERTAINMENT_ACTIVITIES = new Set(['entertainment', 'idle']);

  const STAY_THRESHOLD_MS = 2 * 60 * 1000;
  const RECOVERY_THRESHOLD_MS = 5 * 60 * 1000;
  const STABLE_DEEP_MS = 3 * 60 * 1000;

  const details: SemanticInterruptionResult['interruptionDetails'] = [];
  let normalToolSwitches = 0;

  // 找出所有 deep -> non-deep -> deep 的序列
  let i = 0;
  while (i < windowEvents.length - 1) {
    const cur = windowEvents[i];
    const next = windowEvents[i + 1];
    const inDeep = deepSet.has(cur.bundle_id);
    const nextNotDeep = !deepSet.has(next.bundle_id);

    if (inDeep && nextNotDeep) {
      // 进入潜在打断段，找出离开深度工作的时长以及目标 App 类型
      let exitIdx = i + 1;
      let stayMs = 0;
      let returnIdx = -1;
      // 累计在非深度 App 的停留时长，直到再次回到深度工作
      while (exitIdx < windowEvents.length) {
        const a = windowEvents[exitIdx];
        const b = windowEvents[exitIdx + 1];
        if (deepSet.has(a.bundle_id)) {
          returnIdx = exitIdx;
          break;
        }
        if (b) {
          stayMs += b.timestamp - a.timestamp;
        }
        exitIdx++;
      }

      if (returnIdx === -1) {
        // 没有再次回到深度工作，结束扫描
        break;
      }

      const isInterruptApp =
        windowEvents.slice(i + 1, returnIdx).some(e => interruptSet.has(e.bundle_id)) ||
        // 截屏判断：该窗口内的活动是否为娱乐
        insights.some(ins =>
          ins.timestamp >= next.timestamp &&
          ins.timestamp <= windowEvents[returnIdx].timestamp &&
          ENTERTAINMENT_ACTIVITIES.has(ins.primaryActivity)
        );

      if (stayMs > STAY_THRESHOLD_MS && isInterruptApp) {
        // 计算恢复时长：从回到深度工作起，到稳定停留 deep_work 累计 STABLE_DEEP_MS 为止
        let recoveryStart = windowEvents[returnIdx].timestamp;
        let stableMs = 0;
        let recoveryEnd = recoveryStart;
        for (let k = returnIdx; k < windowEvents.length - 1; k++) {
          const a = windowEvents[k];
          const b = windowEvents[k + 1];
          const dt = b.timestamp - a.timestamp;
          if (deepSet.has(a.bundle_id)) {
            stableMs += dt;
            recoveryEnd = b.timestamp;
            if (stableMs >= STABLE_DEEP_MS) break;
          } else {
            // 中途又跑了，归零
            stableMs = 0;
            recoveryEnd = b.timestamp;
          }
        }
        const recoveryMs = Math.max(0, recoveryEnd - recoveryStart);

        if (recoveryMs >= RECOVERY_THRESHOLD_MS) {
          // 推断打断原因
          const ctxInsight = insights.find(ins =>
            ins.timestamp >= next.timestamp &&
            ins.timestamp <= windowEvents[returnIdx].timestamp,
          );
          let reason = '未知';
          if (ctxInsight) {
            const dd = ctxInsight.contentDrilldown;
            if (dd?.chatContext?.topic) reason = dd.chatContext.topic;
            else if (dd?.browsingContext?.pageTitle) reason = dd.browsingContext.pageTitle;
            else if (ctxInsight.activityDetail) reason = ctxInsight.activityDetail;
            else reason = ctxInsight.primaryActivity;
          }

          details.push({
            timestamp: next.timestamp,
            fromApp: cur.app_name,
            toApp: next.app_name,
            recoveryMinutes: Math.round(recoveryMs / 60000),
            reason: reason.slice(0, 40),
          });
        }
      } else if (stayMs <= STAY_THRESHOLD_MS) {
        // 短暂离开后回到深度工作，算正常工具联动
        normalToolSwitches++;
      }

      i = returnIdx;
      continue;
    }

    // 同一类内部的切换计入正常工具联动
    if (cur.bundle_id !== next.bundle_id && (deepSet.has(cur.bundle_id) || deepSet.has(next.bundle_id))) {
      normalToolSwitches++;
    }
    i++;
  }

  const semanticInterruptions = details.length;
  const avgRecoveryMinutes = semanticInterruptions === 0
    ? 0
    : Math.round(details.reduce((s, d) => s + d.recoveryMinutes, 0) / semanticInterruptions);
  const fragmentationIndex = totalWorkMinutes > 0
    ? Number(((semanticInterruptions * avgRecoveryMinutes) / totalWorkMinutes).toFixed(3))
    : 0;

  return {
    semanticInterruptions,
    avgRecoveryMinutes,
    fragmentationIndex,
    normalToolSwitches,
    interruptionDetails: details,
  };
}

/** 沟通协作质量分析结果（D5） */
export interface CommunicationQualityResult {
  /** 沟通总分钟数（按截屏粒度，每条 = 1 分钟） */
  communicationMinutes: number;
  /** 有明确主题的沟通占比 0-1 */
  communicationEfficiency: number;
  /** 会议总分钟数 */
  meetingMinutes: number;
  /** 会议后是否有代码/文档产出关联（0-1，1 = 完全有产出） */
  meetingProductivity: number;
  /** 从深度工作切到沟通的频率（截屏维度估算） */
  contextSwitchToComm: number;
  /** 沟通对象集中度 0-1（Top1 对象占比） */
  collaborationFocus: number;
  /** Top 沟通对象列表 */
  topChatTargets: Array<{ target: string; minutes: number }>;
}

/**
 * 计算沟通协作质量。
 * 严格只读截屏洞察的结构化字段（chatContext.topic / chatContext.chatTarget / meetingContext），
 * 禁止读取消息内容。
 */
export function calculateCommunicationQuality(insights: ScreenshotInsight[]): CommunicationQualityResult {
  const commInsights = insights.filter(i => i.primaryActivity === 'chatting');
  const meetingInsights = insights.filter(i => i.primaryActivity === 'meeting');

  const communicationMinutes = commInsights.length;
  const meetingMinutes = meetingInsights.length;

  // 有明确主题的沟通：chatContext.topic 非空且非"无主题"占位
  const focusedComm = commInsights.filter(i => {
    const topic = i.contentDrilldown?.chatContext?.topic?.trim();
    return Boolean(topic) && topic !== '未知' && topic !== '无主题';
  }).length;
  const communicationEfficiency = communicationMinutes === 0
    ? 0
    : Number((focusedComm / communicationMinutes).toFixed(2));

  // 会议产出关联：会议结束后 30 分钟内是否出现 coding / ai_collab 活动
  let meetingsWithFollowup = 0;
  const meetingClusters = clusterByTimeGap(meetingInsights, 10 * 60 * 1000);
  for (const cluster of meetingClusters) {
    if (cluster.length === 0) continue;
    const endTs = cluster[cluster.length - 1].timestamp;
    const followup = insights.find(i =>
      i.timestamp > endTs &&
      i.timestamp <= endTs + 30 * 60 * 1000 &&
      (i.primaryActivity === 'coding' || i.primaryActivity === 'ai_collab' || i.primaryActivity === 'reading_docs'),
    );
    if (followup) meetingsWithFollowup++;
  }
  const meetingProductivity = meetingClusters.length === 0
    ? 0
    : Number((meetingsWithFollowup / meetingClusters.length).toFixed(2));

  // 从深度工作切到沟通的频率（按相邻截屏推断）
  let contextSwitchToComm = 0;
  for (let k = 0; k < insights.length - 1; k++) {
    const a = insights[k];
    const b = insights[k + 1];
    const aDeep = a.primaryActivity === 'coding' || a.primaryActivity === 'ai_collab' || a.primaryActivity === 'debugging';
    const bComm = b.primaryActivity === 'chatting' || b.primaryActivity === 'meeting';
    if (aDeep && bComm) contextSwitchToComm++;
  }

  // 沟通对象集中度
  const targetMinutes: Record<string, number> = {};
  for (const i of commInsights) {
    const target = i.contentDrilldown?.chatContext?.chatTarget?.trim() || '未知对象';
    targetMinutes[target] = (targetMinutes[target] || 0) + 1;
  }
  const sortedTargets = Object.entries(targetMinutes)
    .map(([target, minutes]) => ({ target, minutes }))
    .sort((a, b) => b.minutes - a.minutes);
  const totalCommMinutes = sortedTargets.reduce((s, t) => s + t.minutes, 0);
  const collaborationFocus = totalCommMinutes === 0
    ? 0
    : Number((sortedTargets[0].minutes / totalCommMinutes).toFixed(2));

  return {
    communicationMinutes,
    communicationEfficiency,
    meetingMinutes,
    meetingProductivity,
    contextSwitchToComm,
    collaborationFocus,
    topChatTargets: sortedTargets.slice(0, 5),
  };
}

function clusterByTimeGap<T extends { timestamp: number }>(items: T[], gapMs: number): T[][] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.timestamp - b.timestamp);
  const clusters: T[][] = [[sorted[0]]];
  for (let k = 1; k < sorted.length; k++) {
    const last = clusters[clusters.length - 1];
    if (sorted[k].timestamp - last[last.length - 1].timestamp <= gapMs) {
      last.push(sorted[k]);
    } else {
      clusters.push([sorted[k]]);
    }
  }
  return clusters;
}

/** 趋势线（含 7 日序列与今日箭头） */
export interface TrendLine {
  label: string;
  /** 已格式化的序列字符串，如 "40% → 38% → ... → 45%（今日 ↑）" */
  series: string;
  /** 今日相对昨日的变化方向 */
  todayTrend: '↑' | '↓' | '→';
}

/**
 * 计算近 7 天的结构化趋势指标。
 * 输入近 7 天日报（按时间倒序）+ 今日值，输出每个指标的趋势字符串供 Prompt 使用。
 */
export function calculateTrendMetrics(
  recentReports: DailyReport[],
  today: {
    totalWorkMinutes: number;
    deepWorkMinutes: number;
    longestFlowMinutes: number;
    flowInterruptions: number;
    semanticInterruptions: number;
    fragmentationIndex: number;
  },
): TrendLine[] {
  // recentReports 假定按 date 倒序（从近到远）。组装时反转为从远到近，最后追加今日。
  const ordered = [...recentReports].reverse();

  function arrowFrom(prev: number | null, curr: number, biggerIsBetter: boolean): '↑' | '↓' | '→' {
    if (prev === null) return '→';
    const diffPct = prev === 0 ? (curr === 0 ? 0 : 1) : Math.abs(curr - prev) / Math.max(1, Math.abs(prev));
    if (diffPct < 0.05) return '→';
    const up = curr > prev;
    if (biggerIsBetter) return up ? '↑' : '↓';
    return up ? '↓' : '↑';
  }

  function buildLine(label: string, getValue: (r: DailyReport) => number, todayValue: number, format: (v: number) => string, biggerIsBetter: boolean): TrendLine {
    const histVals = ordered.map(getValue);
    const all = [...histVals, todayValue];
    const prev = histVals.length > 0 ? histVals[histVals.length - 1] : null;
    const arrow = arrowFrom(prev, todayValue, biggerIsBetter);
    const seriesText = all.map(format).join(' → ') + `（今日 ${arrow}）`;
    return { label, series: seriesText, todayTrend: arrow };
  }

  const lines: TrendLine[] = [];

  // D1 深度产出
  lines.push(buildLine(
    '深度工作占比',
    r => r.totalWorkMinutes > 0 ? Math.round(r.deepWorkMinutes / r.totalWorkMinutes * 100) : 0,
    today.totalWorkMinutes > 0 ? Math.round(today.deepWorkMinutes / today.totalWorkMinutes * 100) : 0,
    v => `${v}%`,
    true,
  ));
  lines.push(buildLine(
    '最长心流',
    r => r.longestFlowMinutes,
    today.longestFlowMinutes,
    v => `${v}min`,
    true,
  ));

  // D2 注意力健康
  lines.push(buildLine(
    '语义打断次数',
    r => r.flowInterruptions,
    today.semanticInterruptions,
    v => `${v}`,
    false,
  ));
  // 碎片指数：历史日报无对应字段，仅用当前值占位（前 N 天用 0）
  const fragSeries = ordered.map(() => 0);
  fragSeries.push(today.fragmentationIndex);
  lines.push({
    label: '碎片指数',
    series: fragSeries.map(v => v.toFixed(3)).join(' → ') + '（今日数据）',
    todayTrend: '→',
  });

  return lines;
}

/** 时段切片 */
export interface PeriodSlice {
  /** 形如 "上午前半 (09:00-11:00)" */
  periodLabel: string;
  periodStart: number;
  periodEnd: number;
  insights: ScreenshotInsight[];
}

/**
 * 将一天的截屏洞察按 2 小时切分为 4 段，供 Stage 1 flash 预分析并行调用。
 * 默认窗口：09-11 / 11-13 / 13-15 / 15-17。
 * dayStartTs 为 0:00 当天的时间戳。
 */
export function splitInsightsByPeriod(
  insights: ScreenshotInsight[],
  dayStartTs: number,
): PeriodSlice[] {
  const HOUR = 60 * 60 * 1000;
  const periods: Array<{ label: string; startHour: number; endHour: number }> = [
    { label: '上午前半 (09:00-11:00)', startHour: 9, endHour: 11 },
    { label: '上午后半 (11:00-13:00)', startHour: 11, endHour: 13 },
    { label: '下午前半 (13:00-15:00)', startHour: 13, endHour: 15 },
    { label: '下午后半 (15:00-17:00)', startHour: 15, endHour: 17 },
  ];

  return periods.map(p => {
    const startTs = dayStartTs + p.startHour * HOUR;
    const endTs = dayStartTs + p.endHour * HOUR;
    return {
      periodLabel: p.label,
      periodStart: startTs,
      periodEnd: endTs,
      insights: insights.filter(i => i.timestamp >= startTs && i.timestamp < endTs),
    };
  });
}

// ===== 周报/月报生成 =====

/**
 * 生成周报：基于 7 天日报的 dimensionScores，计算 5 维度雷达图趋势 + 周环比。
 * 可手动触发调用。
 */
export function generateWeeklyReport(endDate?: Date): WeeklyReport | null {
  const end = endDate || new Date();
  // 本周一开始（ISO 周：周一为第一天）
  const dayOfWeek = end.getDay() || 7; // Sunday=7
  const thisMonday = new Date(end);
  thisMonday.setDate(end.getDate() - dayOfWeek + 1);
  thisMonday.setHours(0, 0, 0, 0);

  const lastMonday = new Date(thisMonday);
  lastMonday.setDate(thisMonday.getDate() - 7);

  // 获取本周日报
  const thisWeekReports: DailyReport[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(thisMonday);
    d.setDate(thisMonday.getDate() + i);
    const dateStr = formatWeekDate(d);
    const report = getDailyReport(dateStr);
    if (report) thisWeekReports.push(report);
  }

  if (thisWeekReports.length === 0) return null;

  // 获取上周日报
  const lastWeekReports: DailyReport[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(lastMonday);
    d.setDate(lastMonday.getDate() + i);
    const dateStr = formatWeekDate(d);
    const report = getDailyReport(dateStr);
    if (report) lastWeekReports.push(report);
  }

  // 计算本周 5 维度平均分
  const thisWeekAvg = calcDimensionAverages(thisWeekReports);
  const lastWeekAvg = calcDimensionAverages(lastWeekReports);

  // 周环比
  const weekOverWeek = buildWeekComparison(thisWeekAvg, lastWeekAvg);

  // 总工作时长
  const totalWorkMinutes = thisWeekReports.reduce((s, r) => s + r.totalWorkMinutes, 0);
  const totalDeepWorkMinutes = thisWeekReports.reduce((s, r) => s + r.deepWorkMinutes, 0);

  // 亮点和改进机会
  const highlights: string[] = [];
  const improvements: string[] = [];
  for (const comp of weekOverWeek) {
    if (comp.trend === 'improved' && comp.changePercent >= 10) {
      highlights.push(`${comp.dimensionLabel}提升 ${comp.changePercent}%`);
    } else if (comp.trend === 'declined' && comp.changePercent <= -10) {
      improvements.push(`${comp.dimensionLabel}下降 ${Math.abs(comp.changePercent)}%`);
    }
  }

  // 如果最长心流有突破
  const maxFlow = Math.max(...thisWeekReports.map(r => r.longestFlowMinutes));
  if (maxFlow >= 90) {
    highlights.push(`本周最长心流达到 ${maxFlow} 分钟`);
  }

  const weekNum = getISOWeekNumber(thisMonday);
  const weekId = `${thisMonday.getFullYear()}-W${weekNum.toString().padStart(2, '0')}`;

  return {
    weekId,
    startDate: formatWeekDate(thisMonday),
    endDate: formatWeekDate(new Date(thisMonday.getTime() + 6 * 24 * 60 * 60 * 1000)),
    totalWorkMinutes,
    totalDeepWorkMinutes,
    dimensionAverages: thisWeekAvg,
    weekOverWeek,
    highlights,
    improvements,
    dailyReportDates: thisWeekReports.map(r => r.date),
  };
}

/**
 * 生成月报：基于当月所有日报，按周分组计算趋势。
 * 可手动触发调用。
 */
export function generateMonthlyReport(year?: number, month?: number): MonthlyReport | null {
  const now = new Date();
  const targetYear = year || now.getFullYear();
  const targetMonth = month || now.getMonth() + 1;

  const daysInMonth = new Date(targetYear, targetMonth, 0).getDate();

  // 获取全月日报
  const allReports: DailyReport[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${targetYear}-${targetMonth.toString().padStart(2, '0')}-${d.toString().padStart(2, '0')}`;
    const report = getDailyReport(dateStr);
    if (report) allReports.push(report);
  }

  if (allReports.length === 0) return null;

  // 按 ISO 周分组
  const weekGroups = new Map<string, DailyReport[]>();
  for (const report of allReports) {
    const [y, m, day] = report.date.split('-').map(Number);
    const date = new Date(y, m - 1, day);
    const wn = getISOWeekNumber(date);
    const weekKey = `${y}-W${wn.toString().padStart(2, '0')}`;
    if (!weekGroups.has(weekKey)) weekGroups.set(weekKey, []);
    weekGroups.get(weekKey)!.push(report);
  }

  // 各周维度走势
  const weeklyTrend = Array.from(weekGroups.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekId, reports]) => ({
      weekId,
      scores: calcDimensionAverages(reports),
    }));

  // 全月平均
  const dimensionAverages = calcDimensionAverages(allReports);
  const totalWorkMinutes = allReports.reduce((s, r) => s + r.totalWorkMinutes, 0);
  const totalDeepWorkMinutes = allReports.reduce((s, r) => s + r.deepWorkMinutes, 0);

  // 月度里程碑
  const milestones: string[] = [];
  const maxFlow = Math.max(...allReports.map(r => r.longestFlowMinutes));
  if (maxFlow >= 90) milestones.push(`最长心流 ${maxFlow} 分钟`);
  if (allReports.length >= 20) milestones.push(`记录了 ${allReports.length} 天的工作数据`);
  const avgDeepRatio = totalWorkMinutes > 0 ? Math.round(totalDeepWorkMinutes / totalWorkMinutes * 100) : 0;
  if (avgDeepRatio >= 40) milestones.push(`月均深度工作占比 ${avgDeepRatio}%`);

  return {
    monthId: `${targetYear}-${targetMonth.toString().padStart(2, '0')}`,
    totalWorkMinutes,
    totalDeepWorkMinutes,
    dimensionAverages,
    weeklyTrend,
    milestones,
    weekCount: weekGroups.size,
  };
}

/** 从日报列表计算 5 维度平均分 */
function calcDimensionAverages(reports: DailyReport[]): {
  deepProductivity: number;
  attentionHealth: number;
  aiCollabEfficiency: number;
  workPace: number;
  communicationQuality: number;
} {
  const defaults = { deepProductivity: 5, attentionHealth: 5, aiCollabEfficiency: 5, workPace: 5, communicationQuality: 5 };
  if (reports.length === 0) return defaults;

  const sums = { deepProductivity: 0, attentionHealth: 0, aiCollabEfficiency: 0, workPace: 0, communicationQuality: 0 };
  let count = 0;

  for (const r of reports) {
    if (r.dimensionScores) {
      sums.deepProductivity += r.dimensionScores.deepProductivity.score;
      sums.attentionHealth += r.dimensionScores.attentionHealth.score;
      sums.aiCollabEfficiency += r.dimensionScores.aiCollabEfficiency.score;
      sums.workPace += r.dimensionScores.workPace.score;
      sums.communicationQuality += r.dimensionScores.communicationQuality.score;
      count++;
    }
  }

  if (count === 0) return defaults;

  return {
    deepProductivity: Math.round(sums.deepProductivity / count * 10) / 10,
    attentionHealth: Math.round(sums.attentionHealth / count * 10) / 10,
    aiCollabEfficiency: Math.round(sums.aiCollabEfficiency / count * 10) / 10,
    workPace: Math.round(sums.workPace / count * 10) / 10,
    communicationQuality: Math.round(sums.communicationQuality / count * 10) / 10,
  };
}

/** 计算周环比 */
function buildWeekComparison(
  thisWeek: ReturnType<typeof calcDimensionAverages>,
  lastWeek: ReturnType<typeof calcDimensionAverages>,
): DimensionWeekComparison[] {
  const dimensions: Array<{ key: keyof typeof thisWeek; label: string }> = [
    { key: 'deepProductivity', label: '深度产出' },
    { key: 'attentionHealth', label: '注意力健康' },
    { key: 'aiCollabEfficiency', label: 'AI协作效能' },
    { key: 'workPace', label: '工作节奏' },
    { key: 'communicationQuality', label: '沟通协作' },
  ];

  return dimensions.map(d => {
    const thisAvg = thisWeek[d.key];
    const lastAvg = lastWeek[d.key];
    const changePercent = lastAvg > 0 ? Math.round((thisAvg - lastAvg) / lastAvg * 100) : 0;
    const trend: DimensionWeekComparison['trend'] =
      changePercent >= 5 ? 'improved' : changePercent <= -5 ? 'declined' : 'stable';

    return {
      dimension: d.key,
      dimensionLabel: d.label,
      thisWeekAvg: thisAvg,
      lastWeekAvg: lastAvg,
      changePercent,
      trend,
    };
  });
}

function formatWeekDate(date: Date): string {
  return `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date.getDate().toString().padStart(2, '0')}`;
}

function getISOWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}
