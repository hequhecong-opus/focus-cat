import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import {
  AgentTaskEntry, AgentTaskCheckpoint, AgentTaskAnomaly, AgentTaskSummary,
  AgentTaskAnalysis, AgentTaskDetail, ProjectTaskGroup, TaskClassification,
  DailyTaskSummary, DailyTaskContribution, DailyTaskAnalysis,
  DAILY_SATURATION_MINUTES,
} from '../shared/types';
// ai-service 已剥离（编排器降级），classifyAgentTasks 内联 stub：
// 保留 getClassifications 的缓存/in-flight 去重逻辑不变，仅 LLM 归类降级为同步返回"未分类"。
async function classifyAgentTasks(summaries: string[]): Promise<TaskClassification[]> {
  return summaries.map(s => ({ taskSummary: s, projectName: '未分类', projectEmoji: '📦' }));
}

/** 任务卡死阈值（毫秒）：最后一次活动（checkpoint/文件修改）超过此时间才视为 stuck */
const STUCK_INACTIVITY_THRESHOLD_MS = 2 * 60 * 60 * 1000;
/** stuck 告警初始冷却间隔（毫秒） */
const ALERT_COOLDOWN_BASE_MS = 30 * 60 * 1000;
/** stuck 告警最大冷却间隔（指数退避上限） */
const ALERT_COOLDOWN_MAX_MS = 8 * 60 * 60 * 1000;
/** 夜间免打扰时段（本地时间小时数） */
const QUIET_HOURS_START = 23;
const QUIET_HOURS_END = 8;

/**
 * AgentTask 监控器
 * 定期扫描 ~/agentTask/INDEX.md，检测异常任务并向 CatAdvisor 推送事件
 *
 * 【索引分层读取协议（v2 归档后）】
 * ~/agentTask/ 下同时存在：
 *  - INDEX.md：非终态（运作中/partial/重试中/等待人工决策）+ 近 7 天终态（滚动窗口）
 *  - INDEX_archive_{YYYYMM}.md：按月归档的历史终态（由 scripts/index_archive.py 生成）
 *
 * 读取策略按用途分层，避免"每次都全量拼"：
 *  - patrol / detectAnomalies：只读 INDEX.md（scanActiveTasks）
 *      理由：归档规则保证一切非终态都在 INDEX.md；已归档的一定是终态，无需异常检测。
 *  - getTaskAnalysis / getDailyTaskAnalysis / getTaskSummary：读 INDEX.md + 全部归档（scanAllTasks）
 *      理由：项目分组统计 / 天级饱和度 / 月报维度需要历史事实。
 *  - listTodayAgentTasks（agent-task-index.ts，抽屉今日）：只读 INDEX.md
 *      理由：今日任务不会被归档（cutoff 默认 7 天）。
 */
export class AgentTaskMonitor {
  private indexPath: string;
  private taskDir: string;
  /** 上次通知记录：taskId+type → timestamp */
  private lastAlerted: Map<string, number> = new Map();
  /** 告警次数记录：taskId+type → count（用于指数退避） */
  private alertCount: Map<string, number> = new Map();
  /** 上次扫描到的任务状态快照（用于检测状态变更） */
  private previousStatuses: Map<string, string> = new Map();
  private onAnomaly: ((anomaly: AgentTaskAnomaly) => void) | null = null;
  private onTaskCompleted: ((task: AgentTaskEntry) => void) | null = null;

  constructor() {
    const homeDir = app.getPath('home');
    this.taskDir = path.join(homeDir, 'agentTask');
    this.indexPath = path.join(this.taskDir, 'INDEX.md');
  }

  /** 设置异常回调 */
  setAnomalyHandler(handler: (anomaly: AgentTaskAnomaly) => void): void {
    this.onAnomaly = handler;
  }

  /** 设置任务完成回调 */
  setCompletionHandler(handler: (task: AgentTaskEntry) => void): void {
    this.onTaskCompleted = handler;
  }

  /**
   * 获取任务的"最后活跃时间"
   * 综合考虑：checkpoint 最新时间戳 > 文件 mtime > startTime
   */
  private getLastActivityTime(task: AgentTaskEntry): number {
    const startMs = this.parseTimeToMs(task.startTime);
    let lastActive = startMs;

    // 1. 检查 checkpoint 最新时间戳
    const checkpoint = this.getLastCheckpoint(task.taskFilePath);
    if (checkpoint) {
      const cpMs = this.parseTimeToMs(checkpoint.timestamp);
      if (cpMs > lastActive) lastActive = cpMs;
    }

    // 2. 检查任务文件的 mtime（文件最后修改时间）
    try {
      const fullPath = path.join(this.taskDir, task.taskFilePath);
      if (fs.existsSync(fullPath)) {
        const stat = fs.statSync(fullPath);
        const mtimeMs = stat.mtimeMs;
        if (mtimeMs > lastActive) lastActive = mtimeMs;
      }
    } catch { /* ignore */ }

    return lastActive;
  }

  /** 执行一轮巡检：扫描 → 检测异常 → 检测状态变更 → 通知
   *
   * 仅扫描 INDEX.md（scanActiveTasks），不读归档：
   * 归档文件里全是终态，异常检测（stuck/failed/waiting_decision）对它们无意义；
   * 且 patrol 是每 60s 高频巡检，读归档会带来无谓 IO。
   */
  patrol(): void {
    const tasks = this.scanActiveTasks();
    const inProgress = tasks.filter(t => t.status === '运作中' || t.status === '重试中');
    console.log(`[AgentTaskMonitor] patrol: ${tasks.length} tasks, ${inProgress.length} in progress`);

    if (tasks.length === 0) return;

    this.detectStatusChanges(tasks);
    const anomalies = this.detectAnomalies(tasks);

    if (anomalies.length > 0) {
      console.log(`[AgentTaskMonitor] ${anomalies.length} anomalies detected:`, anomalies.map(a => `${a.type}:${a.taskId}`).join(', '));
    }

    for (const anomaly of anomalies) {
      if (this.shouldAlert(anomaly)) {
        this.markAlerted(anomaly);
        console.log(`[AgentTaskMonitor] Alerting: ${anomaly.type} ${anomaly.taskId} "${anomaly.summary}"`);
        if (this.onAnomaly) {
          this.onAnomaly(anomaly);
        }
      }
    }
  }

  /** 扫描 INDEX.md，仅返回当前活跃索引里的任务（不含归档）。
   *  用于异常检测 patrol 与 detectStatusChanges——它们只关心非终态与近期终态。 */
  scanActiveTasks(): AgentTaskEntry[] {
    if (!fs.existsSync(this.indexPath)) return [];

    try {
      const content = fs.readFileSync(this.indexPath, 'utf-8');
      return this.parseIndexTable(content);
    } catch (error) {
      console.warn('[AgentTaskMonitor] Failed to read INDEX.md:', error);
      return [];
    }
  }

  /** 扫描 INDEX.md + 所有 INDEX_archive_*.md，返回合并去重后的全量任务。
   *  taskId 冲突时以 INDEX.md 中的行为准（active 索引更新更及时）。
   *
   *  @param monthFilter 可选：只读匹配的 YYYYMM 归档（周报/月报按需限定范围）。
   *                     不传则读所有归档。 */
  scanAllTasks(monthFilter?: Set<string>): AgentTaskEntry[] {
    const seen = new Set<string>();
    const merged: AgentTaskEntry[] = [];

    // 1. 先读 INDEX.md（优先级最高）
    for (const entry of this.scanActiveTasks()) {
      if (!seen.has(entry.taskId)) {
        seen.add(entry.taskId);
        merged.push(entry);
      }
    }

    // 2. 读归档：~/agentTask/INDEX_archive_{YYYYMM}.md
    try {
      const files = fs.readdirSync(this.taskDir);
      const archives = files
        .filter(f => /^INDEX_archive_\d{6}\.md$/.test(f))
        .sort(); // 按月排序保证稳定
      for (const file of archives) {
        if (monthFilter) {
          const m = file.match(/INDEX_archive_(\d{6})\.md/);
          if (!m || !monthFilter.has(m[1])) continue;
        }
        const archPath = path.join(this.taskDir, file);
        try {
          const content = fs.readFileSync(archPath, 'utf-8');
          const rows = this.parseIndexTable(content);
          for (const entry of rows) {
            if (!seen.has(entry.taskId)) {
              seen.add(entry.taskId);
              merged.push(entry);
            }
          }
        } catch (err) {
          console.warn(`[AgentTaskMonitor] Failed to read archive ${file}:`, err);
        }
      }
    } catch (err) {
      console.warn('[AgentTaskMonitor] readdir agentTask/ failed:', err);
    }

    return merged;
  }

  /** 兼容旧接口。历史调用点已切到 scanAllTasks / scanActiveTasks。
   *  @deprecated 请显式选择 scanActiveTasks（异常检测）或 scanAllTasks（全量分析）。 */
  scanTasks(): AgentTaskEntry[] {
    return this.scanAllTasks();
  }

  /** 检测异常任务 */
  detectAnomalies(tasks: AgentTaskEntry[]): AgentTaskAnomaly[] {
    const now = Date.now();
    const anomalies: AgentTaskAnomaly[] = [];

    for (const task of tasks) {
      if (task.status === '运作中') {
        const startMs = this.parseTimeToMs(task.startTime);
        if (startMs <= 0) continue;

        // 判断"最后活跃时间"：取 checkpoint 时间戳和文件 mtime 中更新的那个
        const lastActivity = this.getLastActivityTime(task);
        const inactiveMs = now - lastActivity;

        // 只有当最后活跃时间超过阈值才视为 stuck（而非从 startTime 算）
        if (inactiveMs > STUCK_INACTIVITY_THRESHOLD_MS) {
          const checkpoint = this.getLastCheckpoint(task.taskFilePath);
          const durationMinutes = Math.round((now - startMs) / 60000);
          const inactiveMinutes = Math.round(inactiveMs / 60000);
          anomalies.push({
            taskId: task.taskId,
            summary: task.summary,
            type: 'stuck',
            detail: checkpoint
              ? `最后活跃 ${inactiveMinutes}分钟前, checkpoint: "${checkpoint.description}", next: "${checkpoint.nextAction}"`
              : `无checkpoint记录，已不活跃 ${inactiveMinutes} 分钟`,
            durationMinutes,
          });
        }
      }

      if (task.status === '多次重试失败') {
        const startMs = this.parseTimeToMs(task.startTime);
        anomalies.push({
          taskId: task.taskId,
          summary: task.summary,
          type: 'failed',
          detail: `重试 ${task.retryCount} 次后失败`,
          durationMinutes: startMs > 0 ? Math.round((now - startMs) / 60000) : 0,
        });
      }

      if (task.status === '等待人工决策') {
        const startMs = this.parseTimeToMs(task.startTime);
        const checkpoint = this.getLastCheckpoint(task.taskFilePath);
        anomalies.push({
          taskId: task.taskId,
          summary: task.summary,
          type: 'waiting_decision',
          detail: checkpoint
            ? `等待决策: "${checkpoint.nextAction}"`
            : '需要人工介入',
          durationMinutes: startMs > 0 ? Math.round((now - startMs) / 60000) : 0,
        });
      }
    }

    return anomalies;
  }

  /** 读取 Task 文件的最后一条 checkpoint */
  getLastCheckpoint(taskFilePath: string): AgentTaskCheckpoint | null {
    const fullPath = path.join(this.taskDir, taskFilePath);
    if (!fs.existsSync(fullPath)) return null;

    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      return this.parseLastCheckpoint(content);
    } catch {
      return null;
    }
  }

  /** 获取今日任务汇总（供日报和前端使用）
   *  读全量（INDEX.md + 归档），保证已归档的今日任务不会漏统计。 */
  getTaskSummary(): AgentTaskSummary {
    const tasks = this.scanAllTasks();
    const todayStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

    const completedToday = tasks.filter(t =>
      (t.status === '运行成功' || t.status === '部分成功') &&
      t.endTime.startsWith(todayStr)
    ).length;

    const failedToday = tasks.filter(t =>
      t.status === '多次重试失败' &&
      t.endTime.startsWith(todayStr)
    ).length;

    const inProgress = tasks.filter(t => t.status === '运作中' || t.status === '重试中').length;
    const waitingDecision = tasks.filter(t => t.status === '等待人工决策').length;
    // anomalies 只对活跃索引里的任务计算——历史归档的失败任务不应作为"当前告警"打扰用户
    const anomalies = this.detectAnomalies(this.scanActiveTasks());

    return {
      totalTasks: tasks.length,
      completedToday,
      failedToday,
      inProgress,
      waitingDecision,
      tasks,
      anomalies,
    };
  }

  /** 上次 LLM 归类缓存：避免频繁调用 */
  private classificationCache: TaskClassification[] = [];
  private lastClassifiedTaskIds: string = '';
  /** In-flight 归类 Promise：并发 IPC 调用同时 cache miss 时复用，避免触发两次 LLM */
  private classificationInFlight: Promise<TaskClassification[]> | null = null;
  private inFlightTaskIds: string = '';

  /**
   * 获取任务归类（带缓存 + in-flight 去重）。
   * 两个并发 IPC 调用（getTaskAnalysis / getDailyTaskAnalysis）若同时 cache miss，
   * 复用同一个 in-flight Promise，只触发一次 classifyAgentTasks LLM 调用。
   */
  private getClassifications(tasks: AgentTaskEntry[]): Promise<TaskClassification[]> {
    const currentTaskIds = tasks.map(t => t.taskId).sort().join(',');
    // Cache hit：taskId 集合未变且缓存非空
    if (currentTaskIds === this.lastClassifiedTaskIds && this.classificationCache.length > 0) {
      return Promise.resolve(this.classificationCache);
    }
    // In-flight dedup：同一批 taskIds 已有 LLM 调用在跑，复用 Promise
    if (this.classificationInFlight && this.inFlightTaskIds === currentTaskIds) {
      return this.classificationInFlight;
    }
    // Cache miss：发起 LLM 归类
    const summaries = tasks.map(t => t.summary);
    const p = classifyAgentTasks(summaries).then(classifications => {
      this.classificationCache = classifications;
      this.lastClassifiedTaskIds = currentTaskIds;
      this.classificationInFlight = null;
      return classifications;
    }).catch(error => {
      // 失败时清空 in-flight，允许下次重试
      this.classificationInFlight = null;
      throw error;
    });
    this.classificationInFlight = p;
    this.inFlightTaskIds = currentTaskIds;
    return p;
  }

  /**
   * 获取完整的任务分析（含 LLM 归类 + 统计）
   * 供 AgentTask Tab 前端使用
   */
  async getTaskAnalysis(): Promise<AgentTaskAnalysis> {
    const summary = this.getTaskSummary();
    const { tasks } = summary;

    // 计算每个任务的耗时和最后 checkpoint
    const now = Date.now();
    const taskDetails: AgentTaskDetail[] = tasks.map(task => {
      const startMs = this.parseTimeToMs(task.startTime);
      const endMs = task.endTime ? this.parseTimeToMs(task.endTime) : now;
      const durationMinutes = startMs > 0 ? Math.round((endMs - startMs) / 60000) : 0;
      const lastCheckpoint = this.getLastCheckpoint(task.taskFilePath);
      return { taskId: task.taskId, projectName: '', durationMinutes, lastCheckpoint };
    });

    // LLM 归类（带缓存 + in-flight 去重，避免并发 IPC 触发两次 LLM）
    const classifications = await this.getClassifications(tasks);

    // 将归类结果绑定到 taskDetails
    for (const detail of taskDetails) {
      const task = tasks.find(t => t.taskId === detail.taskId);
      const classification = task
        ? classifications.find(c => c.taskSummary === task.summary)
        : undefined;
      detail.projectName = classification?.projectName || '未分类';
    }

    // 按项目分组统计
    const projectGroups = this.buildProjectGroups(tasks, taskDetails, classifications);

    // 整体统计
    const completedTasks = tasks.filter(t => t.status === '运行成功' || t.status === '部分成功');
    const completedDurations = taskDetails
      .filter(d => completedTasks.some(t => t.taskId === d.taskId))
      .map(d => d.durationMinutes);
    const allDurations = taskDetails.map(d => d.durationMinutes).filter(d => d > 0);

    const overallStats = {
      totalTasks: tasks.length,
      successRate: tasks.length > 0
        ? Math.round((completedTasks.length / tasks.length) * 100)
        : 0,
      avgDurationMinutes: completedDurations.length > 0
        ? Math.round(completedDurations.reduce((a, b) => a + b, 0) / completedDurations.length)
        : 0,
      longestTaskMinutes: allDurations.length > 0 ? Math.max(...allDurations) : 0,
      totalWorkMinutes: allDurations.reduce((a, b) => a + b, 0),
    };

    return { summary, projectGroups, overallStats, taskDetails };
  }

  /** 按项目分组构建统计 */
  private buildProjectGroups(
    tasks: AgentTaskEntry[],
    details: AgentTaskDetail[],
    classifications: TaskClassification[]
  ): ProjectTaskGroup[] {
    const groupMap = new Map<string, { emoji: string; taskIds: string[]; durations: number[]; successCount: number; failedCount: number }>();

    for (const task of tasks) {
      const classification = classifications.find(c => c.taskSummary === task.summary);
      const projectName = classification?.projectName || '未分类';
      const projectEmoji = classification?.projectEmoji || '📦';

      if (!groupMap.has(projectName)) {
        groupMap.set(projectName, { emoji: projectEmoji, taskIds: [], durations: [], successCount: 0, failedCount: 0 });
      }

      const group = groupMap.get(projectName)!;
      group.taskIds.push(task.taskId);

      const detail = details.find(d => d.taskId === task.taskId);
      if (detail && detail.durationMinutes > 0) {
        group.durations.push(detail.durationMinutes);
      }

      if (task.status === '运行成功' || task.status === '部分成功') group.successCount++;
      if (task.status === '多次重试失败') group.failedCount++;
    }

    return Array.from(groupMap.entries())
      .map(([projectName, data]) => ({
        projectName,
        projectEmoji: data.emoji,
        taskCount: data.taskIds.length,
        successCount: data.successCount,
        failedCount: data.failedCount,
        avgDurationMinutes: data.durations.length > 0
          ? Math.round(data.durations.reduce((a, b) => a + b, 0) / data.durations.length)
          : 0,
        taskIds: data.taskIds,
      }))
      .sort((a, b) => b.taskCount - a.taskCount);
  }

  // ===== 内部方法 =====

  /** 解析 INDEX.md 表格 */
  private parseIndexTable(content: string): AgentTaskEntry[] {
    const lines = content.split('\n');
    const entries: AgentTaskEntry[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      // 跳过空行、表头、分隔线
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('|---') || trimmed.includes('Task ID')) {
        continue;
      }
      if (!trimmed.startsWith('|')) continue;

      // split('|') 会在首尾产生空元素，用 slice(1, -1) 去掉，保留中间空列
      const rawCells = trimmed.split('|');
      const cells = rawCells.slice(1, rawCells.length - 1).map(c => c.trim());
      if (cells.length < 10) continue;

      // 从 Task 文件列提取路径：[name](./path) → path
      const taskFileMatch = cells[9].match(/\[.*?\]\(\.\/(.*?)\)/);
      const taskFilePath = taskFileMatch ? taskFileMatch[1] : cells[9];

      entries.push({
        taskId: cells[0],
        summary: cells[1],
        startTime: cells[2],
        endTime: cells[3],
        status: cells[4],
        retryCount: parseInt(cells[5], 10) || 0,
        priority: cells[6],
        agent: cells[7],
        outputLink: cells[8],
        taskFilePath,
      });
    }

    return entries;
  }

  /** 解析 Task 文件中最后一条 checkpoint */
  private parseLastCheckpoint(content: string): AgentTaskCheckpoint | null {
    const startMarker = '<!-- CHECKPOINT_START -->';
    const endMarker = '<!-- CHECKPOINT_END -->';
    const startIdx = content.indexOf(startMarker);
    const endIdx = content.indexOf(endMarker);

    if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return null;

    const checkpointSection = content.slice(startIdx + startMarker.length, endIdx).trim();
    if (!checkpointSection) return null;

    // 找到最后一条 checkpoint（以 `- [` 开头的行）
    const checkpointBlocks = checkpointSection.split(/(?=^- \[)/m).filter(b => b.trim());
    if (checkpointBlocks.length === 0) return null;

    const lastBlock = checkpointBlocks[checkpointBlocks.length - 1];
    const lines = lastBlock.split('\n').map(l => l.trim());

    // 提取时间戳和描述
    const headerMatch = lines[0].match(/^- \[(.+?)\]\s*(.+)/);
    if (!headerMatch) return null;

    let nextAction = '';
    let state = '';
    for (const line of lines.slice(1)) {
      const naMatch = line.match(/next_action:\s*(.+)/);
      if (naMatch) nextAction = naMatch[1].trim();
      const stMatch = line.match(/state:\s*(.+)/);
      if (stMatch) state = stMatch[1].trim();
    }

    return {
      timestamp: headerMatch[1],
      description: headerMatch[2].replace(/^[A-Z\u9636\u6bb5].+?:\s*/, '').trim(),
      nextAction,
      state,
    };
  }

  /** 检测任务状态变更（用于通知"任务完成"） */
  private detectStatusChanges(tasks: AgentTaskEntry[]): void {
    for (const task of tasks) {
      const previousStatus = this.previousStatuses.get(task.taskId);
      if (previousStatus && previousStatus !== task.status) {
        // 状态变更时清除该任务的告警退避计数
        this.clearAlertState(task.taskId);

        if (task.status === '运行成功' || task.status === '部分成功') {
          if (this.onTaskCompleted) {
            this.onTaskCompleted(task);
          }
        }
      }
      this.previousStatuses.set(task.taskId, task.status);
    }
  }

  /** 清除某任务的告警状态（状态变更后重置退避） */
  private clearAlertState(taskId: string): void {
    for (const suffix of ['stuck', 'failed', 'waiting_decision']) {
      const key = `${taskId}:${suffix}`;
      this.lastAlerted.delete(key);
      this.alertCount.delete(key);
    }
  }

  /** 判断是否应该发出通知（指数退避 + 夜间免打扰） */
  private shouldAlert(anomaly: AgentTaskAnomaly): boolean {
    // 夜间免打扰：stuck 类型在安静时段不告警
    if (anomaly.type === 'stuck') {
      const hour = new Date().getHours();
      if (hour >= QUIET_HOURS_START || hour < QUIET_HOURS_END) {
        return false;
      }
    }

    const key = `${anomaly.taskId}:${anomaly.type}`;
    const lastTime = this.lastAlerted.get(key);
    if (!lastTime) return true;

    // 指数退避：第 N 次告警后，冷却时间 = base * 2^(N-1)，最大 8 小时
    const count = this.alertCount.get(key) || 0;
    const cooldown = Math.min(
      ALERT_COOLDOWN_BASE_MS * Math.pow(2, count),
      ALERT_COOLDOWN_MAX_MS
    );
    return Date.now() - lastTime >= cooldown;
  }

  /** 记录已通知 */
  private markAlerted(anomaly: AgentTaskAnomaly): void {
    const key = `${anomaly.taskId}:${anomaly.type}`;
    this.lastAlerted.set(key, Date.now());
    this.alertCount.set(key, (this.alertCount.get(key) || 0) + 1);
  }

  /** 解析时间字符串为毫秒时间戳 */
  private parseTimeToMs(timeStr: string): number {
    if (!timeStr || !timeStr.trim()) return 0;
    const date = new Date(timeStr.replace(' ', 'T'));
    return isNaN(date.getTime()) ? 0 : date.getTime();
  }

  /** 根据「近 N 天」推算需要读的归档月份集合（YYYYMM）。
   *  今天 - N 天 到今天，按本地时区跨到几个自然月就返回几个。
   *  跨月边界额外多包一个上月，防止 endTime 挂在上月末的漏算。 */
  private buildMonthFilter(days: number): Set<string> {
    const months = new Set<string>();
    const now = new Date();
    // 从 (now - days) 到 now，按天推进收集所属月
    for (let i = 0; i <= days; i++) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      months.add(`${y}${m}`);
    }
    return months;
  }

  // ===== 天级别（每日产能饱和度） =====

  /**
   * 获取天级别分析（含跨日拆分）
   * @param days 取最近 N 天，默认 14
   *
   * 会按 days 反推需要哪些 YYYYMM 的归档（当前月 + 可能跨到的历史月），
   * 只读涉及范围的归档，避免加载无关月份。
   */
  async getDailyTaskAnalysis(days: number = 14): Promise<DailyTaskAnalysis> {
    const monthFilter = this.buildMonthFilter(days);
    const tasks = this.scanAllTasks(monthFilter);

    // 复用主分析的 LLM 归类（带缓存 + in-flight 去重），保证项目名/emoji 一致
    const classifications = await this.getClassifications(tasks);

    // 任务 → 各天切片（每个切片自带 date）
    const allSlices: Array<{ date: string; contribution: DailyTaskContribution }> = [];
    for (const task of tasks) {
      allSlices.push(...this.splitTaskDurationByDay(task, classifications));
    }

    // 按天聚合
    const dailySummaries = this.aggregateDailySummaries(allSlices, days);

    // 整体统计
    const totalWorkMinutes = dailySummaries.reduce((s, d) => s + d.totalMinutes, 0);
    const saturatedDays = dailySummaries.filter(d => d.totalMinutes >= DAILY_SATURATION_MINUTES).length;
    const longestDayMinutes = dailySummaries.length > 0
      ? Math.max(...dailySummaries.map(d => d.totalMinutes))
      : 0;
    const avgDailyMinutes = dailySummaries.length > 0
      ? Math.round(totalWorkMinutes / dailySummaries.length)
      : 0;

    return {
      dailySummaries,
      overallStats: {
        totalDays: dailySummaries.length,
        totalWorkMinutes,
        avgDailyMinutes,
        saturatedDays,
        longestDayMinutes,
      },
    };
  }

  /**
   * 计算某任务在各天的时长贡献（跨日按当日 00:00 切片）
   * - 单日任务：返回单条切片
   * - 跨日任务：每日 [max(start,dayStart), min(end,dayEnd)] 计算
   * - 运作中/重试中：endTime 取当前时间
   */
  private splitTaskDurationByDay(
    task: AgentTaskEntry,
    classifications: TaskClassification[],
  ): Array<{ date: string; contribution: DailyTaskContribution }> {
    const startMs = this.parseTimeToMs(task.startTime);
    if (startMs <= 0) return [];

    const isInProgress = task.status === '运作中' || task.status === '重试中';
    const endMs = isInProgress
      ? Date.now()
      : (this.parseTimeToMs(task.endTime) || Date.now());

    if (endMs <= startMs) return [];

    const totalDurationMinutes = Math.round((endMs - startMs) / 60000);
    const classification = classifications.find(c => c.taskSummary === task.summary);
    const projectName = classification?.projectName || '未分类';
    const projectEmoji = classification?.projectEmoji || '📦';

    const slices: Array<{ date: string; contribution: DailyTaskContribution }> = [];
    const cursor = new Date(startMs);
    cursor.setHours(0, 0, 0, 0);

    while (cursor.getTime() <= endMs) {
      const dayStart = cursor.getTime();
      const dayEnd = dayStart + 24 * 60 * 60 * 1000 - 1;
      const overlapStart = Math.max(startMs, dayStart);
      const overlapEnd = Math.min(endMs, dayEnd);
      if (overlapEnd > overlapStart) {
        const minutesOnThisDay = Math.round((overlapEnd - overlapStart) / 60000);
        if (minutesOnThisDay > 0) {
          slices.push({
            date: this.dateKey(dayStart),
            contribution: {
              taskId: task.taskId,
              summary: task.summary,
              projectName,
              projectEmoji,
              minutesOnThisDay,
              status: task.status,
              agent: task.agent,
              totalDurationMinutes,
              startTime: task.startTime,
              endTime: task.endTime,
            },
          });
        }
      }
      cursor.setDate(cursor.getDate() + 1);
    }

    return slices;
  }

  /**
   * 按天聚合切片，输出按日期倒序的每日汇总
   */
  private aggregateDailySummaries(
    slices: Array<{ date: string; contribution: DailyTaskContribution }>,
    days: number,
  ): DailyTaskSummary[] {
    const byDate = new Map<string, DailyTaskContribution[]>();
    for (const { date, contribution } of slices) {
      if (!byDate.has(date)) byDate.set(date, []);
      byDate.get(date)!.push(contribution);
    }

    const sortedDates = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a)).slice(0, days);

    return sortedDates.map(date => {
      const contributions = byDate.get(date)!
        .sort((a, b) => b.minutesOnThisDay - a.minutesOnThisDay);
      const totalMinutes = contributions.reduce((s, c) => s + c.minutesOnThisDay, 0);

      // 任务计数（同一任务在同一天去重）
      const uniqueTaskIds = new Set(contributions.map(c => c.taskId));
      const taskCount = uniqueTaskIds.size;

      // 完成/失败/进行中计数：完成与失败按"结束日期"归属当天，避免跨日重复计入
      let completedCount = 0;
      let failedCount = 0;
      let inProgressCount = 0;
      const seen = new Set<string>();
      for (const c of contributions) {
        if (seen.has(c.taskId)) continue;
        seen.add(c.taskId);
        if (c.status === '运行成功' || c.status === '部分成功') {
          if (c.endTime && c.endTime.startsWith(date)) completedCount++;
        } else if (c.status === '多次重试失败') {
          if (c.endTime && c.endTime.startsWith(date)) failedCount++;
        } else if (c.status === '运作中' || c.status === '重试中') {
          inProgressCount++;
        }
      }

      return {
        date,
        totalMinutes,
        taskCount,
        completedCount,
        failedCount,
        inProgressCount,
        saturationRatio: totalMinutes / DAILY_SATURATION_MINUTES,
        taskContributions: contributions,
      };
    });
  }

  /** 毫秒时间戳 → 本地时区 "YYYY-MM-DD" */
  private dateKey(ms: number): string {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
}
