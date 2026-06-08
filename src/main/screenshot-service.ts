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
export class ScreenshotService extends EventEmitter {
  private isProcessing: boolean = false;
  private enabled: boolean = true;
  private consecutiveErrorScreenshots: number = 0;
  private consecutiveEntertainmentScreenshots: number = 0;
  private latestInsight: ScreenshotInsight | null = null;

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  setIdleSeconds(_seconds: number): void {
    // 空闲检测已由 Swift Helper 侧处理
  }

  getLatestInsight(): ScreenshotInsight | null {
    return this.latestInsight;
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
    if (!this.enabled) {
      console.log('[ScreenshotService] Skipped: disabled');
      return;
    }
    if (this.isProcessing) {
      console.log('[ScreenshotService] Skipped: already processing');
      return;
    }

    if (payload.error || !payload.filePath) {
      console.log('[ScreenshotService] Swift Helper capture failed');
      return;
    }

    const screenshotPath = payload.filePath;
    if (!fs.existsSync(screenshotPath)) {
      console.log('[ScreenshotService] Screenshot file not found:', screenshotPath);
      return;
    }

    const apiKey = await getApiKey();
    if (!apiKey) {
      console.log('[ScreenshotService] Skipped: no API key');
      this.deleteFile(screenshotPath);
      return;
    }

    console.log('[ScreenshotService] Processing screenshot:', screenshotPath);

    this.isProcessing = true;
    const compressedPath = path.join(SCREENSHOT_DIR, `compressed_${payload.timestamp}.jpg`);

    try {
      // 1. 压缩到 480p JPEG
      await sharp(screenshotPath)
        .resize(1280, 720, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 60 })
        .toFile(compressedPath);

      // 2. 删除原图 PNG
      this.deleteFile(screenshotPath);

      // 3. 转 base64 送模型分析
      const imageBuffer = fs.readFileSync(compressedPath);
      const base64Image = imageBuffer.toString('base64');

      // 4. 发送多模态模型分析
      const insight = await this.analyzeWithVlm(apiKey, base64Image);

      // 5. 存储结果
      insertScreenshotInsight(insight);
      this.latestInsight = insight;

      // 6. 更新连续计数器
      this.updateConsecutiveCounters(insight);

      // 7. 发出事件供猫咪陪伴引擎消费
      this.emit('insight', insight);

      // 8. 清理过期截屏
      this.cleanupOldScreenshots();

      console.log(`[ScreenshotService] ${insight.primaryActivity}: ${insight.activityDetail}`);
    } catch (error) {
      console.error('[ScreenshotService] Error:', error);
      this.deleteFile(screenshotPath);
    } finally {
      this.isProcessing = false;
    }
  }

  private async analyzeWithVlm(apiKey: string, base64Image: string): Promise<ScreenshotInsight> {
    const client = new OpenAI({
      apiKey,
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });

    const response = await client.chat.completions.create({
      model: 'qwen3.7-plus',
      extra_body: { enable_thinking: false },
      messages: [
        {
          role: 'system',
          content: `你是一个屏幕内容分析助手。仔细观察截图中的每一个细节，输出结构化 JSON。

重点：你必须深入识别屏幕上的具体内容，而不只是笼统描述。

严格按以下 JSON 格式输出，不要输出其他内容：
{
  "primaryActivity": "coding|reading_docs|browsing|chatting|meeting|designing|debugging|idle|entertainment|unknown",
  "activityDetail": "简要描述用户在做什么（50字以内，要具体）",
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
    
    如果是 chatting：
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
              text: '仔细分析截图，识别具体内容（文件名、对话对象、网页标题等），输出 JSON。',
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
