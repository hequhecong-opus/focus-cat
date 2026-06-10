import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import {
  AgentTaskEntry, AgentTaskCheckpoint, AgentTaskAnomaly, AgentTaskSummary,
} from '../shared/types';

/** 任务卡死阈值（毫秒）：运作中超过 2 小时视为异常 */
const STUCK_THRESHOLD_MS = 2 * 60 * 60 * 1000;
/** 同一异常最小通知间隔（毫秒） */
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * AgentTask 监控器
 * 定期扫描 ~/agentTask/INDEX.md，检测异常任务并向 CatAdvisor 推送事件
 */
export class AgentTaskMonitor {
  private indexPath: string;
  private taskDir: string;
  /** 上次通知记录：taskId+type → timestamp */
  private lastAlerted: Map<string, number> = new Map();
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

  /** 执行一轮巡检：扫描 → 检测异常 → 检测状态变更 → 通知 */
  patrol(): void {
    const tasks = this.scanTasks();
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

  /** 扫描 INDEX.md，返回所有任务 */
  scanTasks(): AgentTaskEntry[] {
    if (!fs.existsSync(this.indexPath)) return [];

    try {
      const content = fs.readFileSync(this.indexPath, 'utf-8');
      return this.parseIndexTable(content);
    } catch (error) {
      console.warn('[AgentTaskMonitor] Failed to read INDEX.md:', error);
      return [];
    }
  }

  /** 检测异常任务 */
  detectAnomalies(tasks: AgentTaskEntry[]): AgentTaskAnomaly[] {
    const now = Date.now();
    const anomalies: AgentTaskAnomaly[] = [];

    for (const task of tasks) {
      if (task.status === '运作中') {
        const startMs = this.parseTimeToMs(task.startTime);
        if (startMs > 0 && now - startMs > STUCK_THRESHOLD_MS) {
          const checkpoint = this.getLastCheckpoint(task.taskFilePath);
          const durationMinutes = Math.round((now - startMs) / 60000);
          anomalies.push({
            taskId: task.taskId,
            summary: task.summary,
            type: 'stuck',
            detail: checkpoint
              ? `最后checkpoint: "${checkpoint.description}", next: "${checkpoint.nextAction}"`
              : '无checkpoint记录',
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

  /** 获取今日任务汇总（供日报和前端使用） */
  getTaskSummary(): AgentTaskSummary {
    const tasks = this.scanTasks();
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
    const anomalies = this.detectAnomalies(tasks);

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
        if (task.status === '运行成功' || task.status === '部分成功') {
          if (this.onTaskCompleted) {
            this.onTaskCompleted(task);
          }
        }
      }
      this.previousStatuses.set(task.taskId, task.status);
    }
  }

  /** 判断是否应该发出通知（去重） */
  private shouldAlert(anomaly: AgentTaskAnomaly): boolean {
    const key = `${anomaly.taskId}:${anomaly.type}`;
    const lastTime = this.lastAlerted.get(key);
    if (!lastTime) return true;
    return Date.now() - lastTime >= ALERT_COOLDOWN_MS;
  }

  /** 记录已通知 */
  private markAlerted(anomaly: AgentTaskAnomaly): void {
    const key = `${anomaly.taskId}:${anomaly.type}`;
    this.lastAlerted.set(key, Date.now());
  }

  /** 解析时间字符串为毫秒时间戳 */
  private parseTimeToMs(timeStr: string): number {
    if (!timeStr || !timeStr.trim()) return 0;
    const date = new Date(timeStr.replace(' ', 'T'));
    return isNaN(date.getTime()) ? 0 : date.getTime();
  }
}
