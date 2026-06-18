import path from 'path';
import fs from 'fs';
import os from 'os';
import sharp from 'sharp';
import OpenAI from 'openai';
import { EventEmitter } from 'events';
import { ScreenshotInsight } from '../shared/types';
import { getApiKey } from './ai-service';
import { insertScreenshotInsight } from './database';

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
    // 截屏定时器在 Swift Helper 侧，这里无需清理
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
      console.warn(
        `[ScreenshotService] Queue full (>${MAX_QUEUE_LENGTH}), dropped oldest ts=${dropped.timestamp}`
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

    const apiKey = await getApiKey();
    if (!apiKey) {
      this.deleteFile(compressedPath);
      releaseSelf();
      this.inFlightCount--;
      this.tryDispatch();
      return;
    }

    console.log(`[ScreenshotService] Analyzing: ${compressedPath} ts=${timestamp} inFlight=${this.inFlightCount}`);

    let insight: ScreenshotInsight | null = null;
    try {
      const imageBuffer = fs.readFileSync(compressedPath);
      const base64Image = imageBuffer.toString('base64');
      insight = await this.analyzeWithVlm(apiKey, base64Image);
    } catch (error) {
      console.error('[ScreenshotService] VLM error:', error);
    }

    // 等待前序 release 完成，保证 emit 顺序与入队顺序一致
    await myPrev;

    // ↓↓↓ release 段：同步执行，无 await，单点 reduce 保证 counter 原子性
    try {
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

  private async analyzeWithVlm(apiKey: string, base64Image: string): Promise<ScreenshotInsight> {
    const client = new OpenAI({
      apiKey,
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });

    const historyContext = this.buildHistoryContext();

    const response = await client.chat.completions.create({
      model: 'qwen3.7-plus',
      extra_body: { enable_thinking: false },
      messages: [
        {
          role: 'system',
          content: `你是一个屏幕内容分析助手。仔细观察截图中的每一个细节，并结合用户近期的工作上下文进行推理，输出结构化 JSON。

重要背景：用户使用 AI Coding 工具（Aone Copilot Agent、Qoder、Qoder Work）进行开发，IDE（如 IntelliJ IDEA）已通过插件升级为 AI Coding 工具。用户在 IDE 中的活动通常是与 AI Agent 协作（审查代码、编写 prompt、验证结果），而非传统的手动编码。

用户作息：默认工作到 20:00。12:00-14:00 为午休，18:00-19:00 为晚餐。这些时段出现锁屏（loginwindow）或无活动属于正常休息，primaryActivity 应标记为 idle，不是异常。

重点：
1. 深入识别屏幕上的具体内容，不要笼统描述
2. 结合历史记录推断用户当前的工作意图（例如：连续在编码→查文档，可能是在查阅 API 用法）
3. activityDetail 应体现上下文关联，而非仅描述当前画面
4. 识别到 IDE 时，activityDetail 应描述为"与 AI 协作开发 xxx"而非"编写 xxx 代码"
5. 识别到 loginwindow/锁屏时，根据当前时间判断是正常休息还是工作时间离开

${historyContext}
严格按以下 JSON 格式输出，不要输出其他内容：
{
  "primaryActivity": "coding|ai_collab|reading_docs|browsing|chatting|meeting|designing|debugging|idle|entertainment|unknown",
  "activityDetail": "简要描述用户在做什么（50字以内，要具体，可结合上下文推理）",
  "projectName": "项目名或null",
  "contentCategory": "deep_work|shallow_work|communication|entertainment|unknown",
  "browserContent": "浏览器页面内容摘要或null",
  "hasErrors": false,
  "errorContext": "错误描述或null",
  "isProductive": true,
  "engagementLevel": "high|medium|low",
  "multitaskingLevel": "single|dual|heavy",
  "contentDrilldown": {
    根据 primaryActivity 填写对应的一个字段：
    
    如果是 coding/debugging：
    "codingContext": {"fileName": "当前编辑的文件名", "language": "编程语言", "taskDescription": "正在实现/修改什么功能（尽量具体）"}
    
    如果是 ai_collab（与 AI Agent 对话/协作，如 Aone Copilot Agent、Qoder、Qoder Work）：
    "aiCollabContext": {"tool": "AI工具名称", "taskDescription": "正在让AI协助做什么"}
    
    如果是 chatting（仅指与人的沟通，如钉钉/微信/Slack）：
    "chatContext": {"chatTarget": "对话对象或群名", "topic": "讨论的主题内容"}
    
    如果是 browsing/entertainment：
    "browsingContext": {"pageTitle": "页面标题", "contentSummary": "页面主要内容（50字以内）", "isWorkRelated": true/false}
    
    如果是 meeting：
    "meetingContext": {"meetingTitle": "会议主题", "participants": "可见的参会人"}
    
    如果是 reading_docs：
    "docsContext": {"docTitle": "文档标题", "contentSummary": "正在阅读的内容摘要"}
    
    如果是 idle/unknown/designing：可以不填或设为 null
  }
}

注意：contentDrilldown 中只填写与 primaryActivity 对应的那一个字段即可。`
        },
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${base64Image}` },
            },
            {
              type: 'text',
              text: '结合历史上下文，仔细分析当前截图，识别具体内容（文件名、对话对象、网页标题等），推断工作意图，输出 JSON。',
            },
          ],
        },
      ],
      max_tokens: 800,
      temperature: 0.3,
    } as any);

    const content = response.choices[0]?.message?.content || '';
    return this.parseVlmResponse(content);
  }

  /** 将最近的分析历史构建为文本上下文，注入 system prompt */
  private buildHistoryContext(): string {
    if (this.recentInsights.length === 0) return '';

    const lines = this.recentInsights.map(insight => {
      const time = new Date(insight.timestamp);
      const timeStr = `${time.getHours().toString().padStart(2, '0')}:${time.getMinutes().toString().padStart(2, '0')}`;
      const project = insight.projectName ? ` [${insight.projectName}]` : '';
      return `- ${timeStr} | ${insight.primaryActivity}${project} | ${insight.activityDetail}`;
    });

    return `## 用户近期工作记录（从旧到新，共${lines.length}条）
${lines.join('\n')}

请结合以上上下文分析当前截图。例如：用户之前在编码，现在打开了浏览器查文档，可以推断"正在查阅相关 API 文档"。

`;
  }

  private parseVlmResponse(content: string): ScreenshotInsight {
    const timestamp = Date.now();
    try {
      const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/) || content.match(/\{[\s\S]*\}/);
      const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : content;
      const parsed = JSON.parse(jsonStr.trim());

      return {
        timestamp,
        primaryActivity: parsed.primaryActivity || 'unknown',
        activityDetail: parsed.activityDetail || '无法识别',
        projectName: parsed.projectName || null,
        contentCategory: parsed.contentCategory || 'unknown',
        browserContent: parsed.browserContent || null,
        hasErrors: parsed.hasErrors === true,
        errorContext: parsed.errorContext || null,
        isProductive: parsed.isProductive !== false,
        engagementLevel: parsed.engagementLevel || 'medium',
        multitaskingLevel: parsed.multitaskingLevel || 'single',
        contentDrilldown: parsed.contentDrilldown || null,
      };
    } catch {
      return {
        timestamp,
        primaryActivity: 'unknown',
        activityDetail: '截屏分析失败',
        projectName: null,
        contentCategory: 'unknown',
        browserContent: null,
        hasErrors: false,
        errorContext: null,
        isProductive: true,
        engagementLevel: 'medium',
        multitaskingLevel: 'single',
        contentDrilldown: null,
      };
    }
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
