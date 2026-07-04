import path from 'path';
import fs from 'fs';
import os from 'os';
import sharp from 'sharp';
import { EventEmitter } from 'events';
import { ScreenshotInsight } from '../shared/types';
import { insertScreenshotInsight } from './database';
import { execFile } from 'child_process';
import { promisify } from 'util';

/** promisified execFile —— captureAndAnalyze 用 screencapture CLI 立即取一帧 */
const execFileAsync = promisify(execFile);

/** 截屏保存到用户目录下的 cat_screenshot（Swift Helper 负责截屏，Node.js 负责压缩+分析） */
const SCREENSHOT_DIR = path.join(os.homedir(), 'cat_screenshot');
const RETENTION_DAYS = 2;

/**
 * 截屏理解服务
 * Swift Helper 负责截屏（CGWindowListCreateImage），通过 Socket 发送 screenshot_ready 事件
 * Node.js 端负责压缩 + VLM 分析 + 存储
 */
/** 历史分析记录保留条数 */
const INSIGHT_HISTORY_SIZE = 30;
/** VLM 并发上限（避免触发 DashScope 账号级 QPS） */
const MAX_VLM_CONCURRENCY = 3;
/** 待分析队列最大长度，超限丢弃最旧 */
const MAX_QUEUE_LENGTH = 10;

interface PendingAnalysisItem {
  compressedPath: string;
  timestamp: number;
}

export class ScreenshotService extends EventEmitter {
  private enabled: boolean = true;
  private consecutiveErrorScreenshots: number = 0;
  private consecutiveEntertainmentScreenshots: number = 0;
  private latestInsight: ScreenshotInsight | null = null;
  /** 最近 N 次截屏分析结果，用于给 VLM 提供上下文 */
  private recentInsights: ScreenshotInsight[] = [];
  /** 待分析 FIFO 队列（压缩后图片路径 + 时间戳） */
  private analysisQueue: PendingAnalysisItem[] = [];
  /** 正在执行的 VLM 调用数（用于限流） */
  private inFlightCount: number = 0;
  /** in-order release barrier chain：每个分析等待前序 release 完成后才 emit */
  private prevReleasePromise: Promise<void> = Promise.resolve();
  /** stop() 后置位，analyzeScreenshot 据此提前 bail，避免 shutdown 时 VLM 继续跑 */
  private stopped: boolean = false;
  /** 队列溢出累计丢弃数（仅用于可观测性，不改变 drop 语义） */
  private droppedQueueCount: number = 0;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  setIdleSeconds(_seconds: number): void {
    // 空闲检测已由 Swift Helper 侧处理
  }

  getLatestInsight(): ScreenshotInsight | null {
    return this.latestInsight;
  }

  /** 获取最近截屏分析摘要，供心流状态机 LLM 评估使用 */
  getRecentInsightSummaries(): Array<{ time: string; activity: string; detail: string; project: string | null }> {
    return this.recentInsights.map(insight => {
      const date = new Date(insight.timestamp);
      const timeStr = `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
      return {
        time: timeStr,
        activity: insight.primaryActivity,
        detail: insight.activityDetail,
        project: insight.projectName,
      };
    });
  }

  start(): void {
    if (!fs.existsSync(SCREENSHOT_DIR)) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }
    this.cleanupOldScreenshots();
    console.log(`[ScreenshotService] Ready (waiting for Swift Helper screenshots in ${SCREENSHOT_DIR})`);
  }

  stop(): void {
    // 截屏定时器在 Swift Helper 侧，这里只需让在飞的 VLM 分析尽快 bail
    this.stopped = true;
  }

  /**
   * 立即截屏 + VLM 分析（friday 人工审批通过后调用）。
   *
   * 与 30s 定时调度独立：用 `screencapture` CLI 立即取一帧（不走 Swift Helper 定时通道），
   * sharp 压缩后复用 analyzeWithFriday 走 friday :8090 /api/inference/vlm-analyze。
   * 不入定时调度队列、中间文件用完即删；成功时同样更新 latestInsight / recentInsights / emit('insight')。
   * 返回 { insight, screenshotPath }；VLM 失败时 insight=null（gate 侧据此返 500）。
   */
  async captureAndAnalyze(opts: { trigger?: string; hint?: string; reason?: string } = {}): Promise<{ insight: ScreenshotInsight | null; screenshotPath: string }> {
    if (this.stopped) return { insight: null, screenshotPath: '' };
    const ts = Date.now();
    const rawPath = path.join(SCREENSHOT_DIR, `manual_${ts}.png`);
    const compressedPath = path.join(SCREENSHOT_DIR, `compressed_manual_${ts}.jpg`);

    // 阶段 1：screencapture CLI 立即取一帧（agent-dispatcher 已有屏幕录制 TCC 权限，子进程继承）
    try {
      await execFileAsync('screencapture', ['-x', rawPath]);
      if (!fs.existsSync(rawPath)) {
        return { insight: null, screenshotPath: rawPath };
      }
    } catch (e) {
      console.error('[ScreenshotService] manual screencapture failed:', e instanceof Error ? e.message : String(e));
      return { insight: null, screenshotPath: rawPath };
    }

    // 阶段 2：压缩（与定时调度同参数：1280x720 jpeg 80）
    try {
      await sharp(rawPath)
        .resize(1280, 720, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toFile(compressedPath);
    } catch (e) {
      console.error('[ScreenshotService] manual compress failed:', e instanceof Error ? e.message : String(e));
      this.deleteFile(rawPath);
      return { insight: null, screenshotPath: compressedPath };
    }
    this.deleteFile(rawPath);

    // 阶段 3：VLM 分析（friday-manual 单次不重试 + 15s 超时；失败返 insight=null 不抛——gate 侧返 500。
    //   压缩文件保留以履行 screenshotPath 契约字段，由 cleanupOldScreenshots 按 RETENTION_DAYS 清理）
    try {
      const base64Image = fs.readFileSync(compressedPath).toString('base64');
      const insight = await this.analyzeWithFriday(base64Image, opts.hint, { maxAttempts: 1, timeoutMs: 15_000 });
      if (insight) {
        insertScreenshotInsight(insight);
        this.latestInsight = insight;
        this.recentInsights.push(insight);
        if (this.recentInsights.length > INSIGHT_HISTORY_SIZE) this.recentInsights.shift();
        this.updateConsecutiveCounters(insight);
        this.emit('insight', insight);
        console.log(`[ScreenshotService] manual ${insight.primaryActivity}: ${insight.activityDetail}`);
      }
      return { insight, screenshotPath: compressedPath };
    } catch (e) {
      console.error('[ScreenshotService] manual VLM failed:', e instanceof Error ? e.message : String(e));
      this.deleteFile(compressedPath);
      return { insight: null, screenshotPath: compressedPath };
    }
  }

  /** 当 Swift Helper 发来 screenshot_ready 事件时调用 */
  async onScreenshotReady(payload: { timestamp: number; filePath: string; error?: string }): Promise<void> {
    if (!this.enabled) return;

    if (payload.error || !payload.filePath) {
      console.log('[ScreenshotService] Swift Helper capture failed');
      return;
    }

    const screenshotPath = payload.filePath;
    if (!fs.existsSync(screenshotPath)) return;

    // 阶段 1：压缩（< 1s，始终执行，不被 VLM 分析阻塞）
    const compressedPath = path.join(SCREENSHOT_DIR, `compressed_${payload.timestamp}.jpg`);
    try {
      await sharp(screenshotPath)
        .resize(1280, 720, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toFile(compressedPath);
      this.deleteFile(screenshotPath);
    } catch (error) {
      console.error('[ScreenshotService] Compress error:', error);
      this.deleteFile(screenshotPath);
      return;
    }

    // 阶段 2：入队，由 tryDispatch 调度有界并发的 VLM 分析
    this.enqueueForAnalysis({ compressedPath, timestamp: payload.timestamp });
    this.tryDispatch();
  }

  /** 入队，超出 MAX_QUEUE_LENGTH 时丢弃最旧那张（不是丢最新） */
  private enqueueForAnalysis(item: PendingAnalysisItem): void {
    this.analysisQueue.push(item);
    while (this.analysisQueue.length > MAX_QUEUE_LENGTH) {
      const dropped = this.analysisQueue.shift()!;
      this.deleteFile(dropped.compressedPath);
      this.droppedQueueCount++;
      console.warn(
        `[ScreenshotService] Queue overflow (>${MAX_QUEUE_LENGTH}) — dropped oldest ts=${dropped.timestamp} (cumulative dropped=${this.droppedQueueCount})`
      );
    }
  }

  /** 在并发额度内尽量启动新分析；fire-and-forget，结果通过 in-order release 串行 emit */
  private tryDispatch(): void {
    while (this.inFlightCount < MAX_VLM_CONCURRENCY && this.analysisQueue.length > 0) {
      const next = this.analysisQueue.shift()!;
      this.inFlightCount++;
      this.analyzeScreenshot(next).catch(err => {
        console.error('[ScreenshotService] analyzeScreenshot dispatch error:', err);
      });
    }
  }

  /** 执行 VLM 分析，结果按 timestamp 入队顺序 in-order release（emit / 写库 / 更新 counter） */
  private async analyzeScreenshot(item: PendingAnalysisItem): Promise<void> {
    const { compressedPath, timestamp } = item;
    // 抢占 release 槽位：当前的 prevReleasePromise 是我的前序，新建 myRelease 让后续等我
    const myPrev = this.prevReleasePromise;
    let releaseSelf!: () => void;
    this.prevReleasePromise = new Promise<void>(resolve => { releaseSelf = resolve; });

    // 外层 try/finally 覆盖整个函数体：保证无论 sync throw / 任何 reject，
    // releaseSelf / inFlightCount-- / tryDispatch 都会执行，release 链不会卡死。
    try {
      // stop() 已调用：直接丢弃压缩文件，不再发起 VLM 调用
      if (this.stopped) {
        this.deleteFile(compressedPath);
        return;
      }

      // 截屏 VLM 走 friday C3 /api/inference/vlm-analyze（老的 DashScope 直连已下线）。
      console.log(`[ScreenshotService] Analyzing (friday): ${compressedPath} ts=${timestamp} inFlight=${this.inFlightCount}`);

      let insight: ScreenshotInsight | null = null;
      try {
        const imageBuffer = fs.readFileSync(compressedPath);
        const base64Image = imageBuffer.toString('base64');

        insight = await this.analyzeWithFriday(base64Image);
      } catch (error) {
        console.error('[ScreenshotService] VLM error:', error);
      }

      // VLM 返回后再次检查 stopped：避免 shutdown 期间继续 emit / 写库
      if (this.stopped) {
        return;
      }

      // 等待前序 release 完成，保证 emit 顺序与入队顺序一致
      await myPrev;

      // ↓↓↓ release 段：同步执行，无 await，单点 reduce 保证 counter 原子性
      if (insight) {
        insertScreenshotInsight(insight);
        this.latestInsight = insight;
        this.recentInsights.push(insight);
        if (this.recentInsights.length > INSIGHT_HISTORY_SIZE) {
          this.recentInsights.shift();
        }
        this.updateConsecutiveCounters(insight);
        this.emit('insight', insight);
        console.log(`[ScreenshotService] ${insight.primaryActivity}: ${insight.activityDetail}`);
      }
      this.cleanupOldScreenshots();
    } finally {
      releaseSelf();
      this.inFlightCount--;
      this.tryDispatch();
    }
  }

  /** 迁移路径（P1-T1）：截屏 VLM 走 friday C3 /api/inference/vlm-analyze。失败抛错由 analyzeScreenshot catch 吞（与本地 VLM 一致）。 */
  private async analyzeWithFriday(
    base64Image: string,
    hint?: string,
    opts?: { maxAttempts?: number; timeoutMs?: number },
  ): Promise<ScreenshotInsight> {
    // 重试次数 / 单次超时：定时调度默认 2 次 × 20s；friday-manual 单次 × 15s（用户审批后不再久等）
    const maxAttempts = opts?.maxAttempts ?? 2;
    const timeoutMs = opts?.timeoutMs ?? 20_000;
    // URL 优先取环境变量，默认 localhost:8090（内联读取，避免从 ai-service 导入造成循环依赖）
    const url = process.env.FRIDAY_INFERENCE_URL || 'http://localhost:8090';
    const recentInsights = this.recentInsights.slice(-5).map((i) => ({
      time: new Date(i.timestamp).toLocaleTimeString('zh-CN', { hour12: false }),
      activity: i.primaryActivity,
      detail: i.activityDetail,
      project: i.projectName,
    }));
    const payload = JSON.stringify({
      image: { mediaType: 'image/jpeg', data: base64Image },
      recentInsights,
      ...(hint ? { hint } : {}),
    });

    // 重试：friday 短暂抖动时给机会（定时调度默认 2 次；friday-manual 单次不重试）；同样的超时，不做指数退避
    let lastError: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetch(`${url}/api/inference/vlm-analyze`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`friday vlm HTTP ${res.status}`);
        const body = (await res.json()) as {
          ok: boolean;
          insight?: ScreenshotInsight;
          error?: string;
        };
        if (!body.ok || !body.insight) throw new Error(`friday vlm failed: ${body.error ?? 'unknown'}`);
        return { ...body.insight!, timestamp: Date.now() };
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('friday vlm failed after retry');
  }

  private updateConsecutiveCounters(insight: ScreenshotInsight): void {
    if (insight.hasErrors) {
      this.consecutiveErrorScreenshots++;
    } else {
      this.consecutiveErrorScreenshots = 0;
    }

    if (insight.primaryActivity === 'entertainment' || insight.contentCategory === 'entertainment') {
      this.consecutiveEntertainmentScreenshots++;
    } else {
      this.consecutiveEntertainmentScreenshots = 0;
    }
  }

  getConsecutiveErrorCount(): number {
    return this.consecutiveErrorScreenshots;
  }

  getConsecutiveEntertainmentCount(): number {
    return this.consecutiveEntertainmentScreenshots;
  }

  /** 清理超过 7 天的截屏文件 */
  private cleanupOldScreenshots(): void {
    try {
      const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const files = fs.readdirSync(SCREENSHOT_DIR);
      let cleaned = 0;

      for (const file of files) {
        if (!file.endsWith('.jpg')) continue;
        const filePath = path.join(SCREENSHOT_DIR, file);
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(filePath);
          cleaned++;
        }
      }

      if (cleaned > 0) {
        console.log(`[ScreenshotService] Cleaned ${cleaned} screenshots older than ${RETENTION_DAYS} days`);
      }
    } catch { /* ignore */ }
  }

  private deleteFile(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { /* ignore */ }
  }
}
