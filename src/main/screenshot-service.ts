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

      // 灰度开关（P1-T1）：FRIDAY_VLM_MIGRATED=true 时截屏 VLM 走 friday C3 /api/inference/vlm-analyze。
      const vlmMigrated = process.env.FRIDAY_VLM_MIGRATED !== 'false';
      const apiKey = vlmMigrated ? 'friday' : await getApiKey();
      if (!apiKey) {
        this.deleteFile(compressedPath);
        return;
      }

      console.log(`[ScreenshotService] Analyzing (${vlmMigrated ? 'friday' : 'llm'}): ${compressedPath} ts=${timestamp} inFlight=${this.inFlightCount}`);

      let insight: ScreenshotInsight | null = null;
      try {
        const imageBuffer = fs.readFileSync(compressedPath);
        const base64Image = imageBuffer.toString('base64');

        insight = vlmMigrated
          ? await this.analyzeWithFriday(base64Image)
          : await this.analyzeWithVlm(apiKey, base64Image);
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
  private async analyzeWithFriday(base64Image: string): Promise<ScreenshotInsight> {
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
    });

    // 单次重试：friday 短暂抖动时给一次机会；同样的 20s 超时，不做指数退避
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`${url}/api/inference/vlm-analyze`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(20000),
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
          content: `你是一个屏幕内容理解伙伴。看到截图后，请像一个细致、好奇、有共情的观察者那样自由描述你看到的一切，并结合用户近期的工作上下文做合理推理。不必拘谨，写得像观察日记或采访速记都可以。

【背景】
用户使用 AI Coding 工具（Aone Copilot Agent、Qoder、Qoder Work）进行开发，IDE（如 IntelliJ IDEA）已通过插件升级为 AI Coding 工具。用户在 IDE 中的活动通常是与 AI Agent 协作（审查代码、编写 prompt、验证结果），而非传统的手动编码。
用户作息：默认工作到 20:00；12:00-14:00 午休，18:00-19:00 晚餐。这些时段出现锁屏（loginwindow）或无活动属于正常休息。

【自由发挥的原则】
- 不必拘泥字数，narrative 字段想写多长写多长（推荐 200~600 字）
- 看到什么就写什么，看不清就写"看不清"，不必硬猜，但合理推理欢迎
- 钉钉/微信/Slack 等聊天场景，能识别多少细节就写多少：跟谁、群名/单聊、平台、是否@我、最新一条消息说了什么、未读多少、当前正在讨论什么、对方关注什么——一股脑都装进 chatContext 和 narrative
- highlights 用自然短语，想写几条写几条，不限格式（"周五18:00 OKR 截止"、"@我提到 P0 bug"、"切到 Qoder Work 调试 prompt" 都行）
- activityDetail 也不再限制 50 字，可以更具体一些

${historyContext}
请严格输出 JSON（外层结构必填，内层字段尽量填，不知道就 null 或省略）：
{
  "primaryActivity": "coding|ai_collab|reading_docs|browsing|chatting|meeting|designing|debugging|idle|entertainment|unknown",
  "activityDetail": "结合上下文具体描述用户当下在做什么",
  "projectName": "项目名或null",
  "contentCategory": "deep_work|shallow_work|communication|entertainment|unknown",
  "browserContent": "浏览器页面内容摘要或null",
  "hasErrors": false,
  "errorContext": "错误描述或null",
  "isProductive": true,
  "engagementLevel": "high|medium|low",
  "multitaskingLevel": "single|dual|heavy",
  "contentDrilldown": {
    /* 仅填写与 primaryActivity 对应的那一个字段 */

    /* coding/debugging */
    "codingContext": {"fileName":"...", "language":"...", "taskDescription":"..."},

    /* ai_collab */
    "aiCollabContext": {"tool":"...", "taskDescription":"..."},

    /* chatting — v3 自由发挥 */
    "chatContext": {
      "chatTarget":"对话对象或群名",
      "topic":"当前讨论的话题，自由叙述",
      "chatPlatform":"钉钉|微信|企微|Slack|飞书|Teams|其他，自由填",
      "chatType":"单聊|群聊|频道|未知",
      "mentionedMe": true,
      "unreadHint":"如 未读12 或 null",
      "latestMessageDigest":"最新一条消息的描述，自由叙述",
      "extra":"想补充的其他自由信息或 null"
    },

    /* browsing/entertainment */
    "browsingContext": {"pageTitle":"...","contentSummary":"...","isWorkRelated":true},

    /* meeting */
    "meetingContext": {"meetingTitle":"...","participants":"..."},

    /* reading_docs */
    "docsContext": {"docTitle":"...","contentSummary":"..."}
  },
  "narrative": "用一段话（推荐 200~600 字，可长可短）自由描述：你看到什么、用户在做什么、和前几次截屏的关联、你觉得用户接下来可能要做什么。像写观察日记。",
  "highlights": ["自由短语1","自由短语2","..."]
}
`,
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
              text: '结合上述近期 5 次截屏短期记忆，自由描述当前截图：识别画面中的具体内容（文件名、对话对象+平台+群聊/单聊、最新消息、网页标题、待办/数字/时间点等），推断前因后果，按 JSON 输出。narrative 字段不必拘谨，想写多长写多长。',
            },
          ],
        },
      ],
      max_tokens: 1500,
      temperature: 0.5,
    } as any);

    const content = response.choices[0]?.message?.content || '';
    return this.parseVlmResponse(content);
  }

  /** 将最近 5 次的分析历史构建为细颗粒度文本上下文，注入 system prompt（v3 自由叙事版） */
  private buildHistoryContext(): string {
    const window = this.recentInsights.slice(-5);
    if (window.length === 0) return '';

    const lines = window.map(insight => {
      const time = new Date(insight.timestamp);
      const timeStr = `${time.getHours().toString().padStart(2, '0')}:${time.getMinutes().toString().padStart(2, '0')}`;

      // 头部 bracket：chatting 时把平台+对象+类型+@我都拼进来；其他用 projectName
      let bracket = '';
      const cd = insight.contentDrilldown;
      if (insight.primaryActivity === 'chatting' && cd?.chatContext) {
        const c = cd.chatContext;
        const platform = c.chatPlatform || '';
        const target = c.chatTarget || '';
        const type = c.chatType || '';
        const mention = c.mentionedMe ? ',@我' : '';
        bracket = ` [${[platform, `${target}(${type}${mention})`].filter(Boolean).join(':')}]`;
      } else if (insight.projectName) {
        bracket = ` [${insight.projectName}]`;
      }

      // 主体：chatting 优先 topic + latestMessageDigest；其他用 activityDetail
      let detail = '';
      if (insight.primaryActivity === 'chatting' && cd?.chatContext) {
        const parts: string[] = [];
        if (cd.chatContext.topic) parts.push(`topic="${cd.chatContext.topic}"`);
        if (cd.chatContext.latestMessageDigest) parts.push(`latest="${cd.chatContext.latestMessageDigest}"`);
        if (parts.length > 0) detail = ` | ${parts.join(' ')}`;
      } else if (insight.activityDetail) {
        detail = ` | ${insight.activityDetail}`;
      }

      // narrative 摘要：取前 80 字（节流上下文体量），后面追加 …
      let narrativePart = '';
      if (insight.narrative) {
        const trimmed = insight.narrative.length > 80
          ? insight.narrative.slice(0, 80) + '…'
          : insight.narrative;
        narrativePart = ` | 叙事: ${trimmed}`;
      }

      // highlights 透传 Top 3（自由短语，无 confidence 排序）
      let hlPart = '';
      if (insight.highlights && insight.highlights.length > 0) {
        const top3 = insight.highlights.slice(0, 3).map(h => `"${h}"`).join(' ');
        hlPart = ` | 关键: ${top3}`;
      }

      return `- ${timeStr} | ${insight.primaryActivity}${bracket}${detail}${narrativePart}${hlPart}`;
    });

    return `## 用户近期 5 次截屏理解（旧→新）
${lines.join('\n')}

请结合以上 5 条短期记忆推断当前截图的前因后果。例如：上一帧用户在@我的群里讨论灰度排期，本帧切到钉钉单聊，可优先判断 topic 是否仍为同一主题或已切换。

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
        // v3 新增：自由叙事 + 自由短语数组
        narrative: typeof parsed.narrative === 'string' && parsed.narrative.length > 0
          ? parsed.narrative
          : null,
        highlights: Array.isArray(parsed.highlights)
          ? parsed.highlights.filter((h: any) => typeof h === 'string' && h.length > 0)
          : [],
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
        narrative: null,
        highlights: [],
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
