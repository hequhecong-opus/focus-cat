import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import os from 'os';
import sharp from 'sharp';
import OpenAI from 'openai';
import { EventEmitter } from 'events';
import { ScreenshotInsight } from '../shared/types';
import { getApiKey } from './ai-service';
import { insertScreenshotInsight } from './database';

const execFileAsync = promisify(execFile);
/** 截屏保存到用户目录下的 cat_screenshot */
const SCREENSHOT_DIR = path.join(os.homedir(), 'cat_screenshot');
const INTERVAL_MS = 1 * 60 * 1000; // 每 1 分钟
const RETENTION_DAYS = 2;

/**
 * 截屏理解服务
 * 定时截屏 → 压缩到 720p → 发送 Qwen VL → 解析结构化结果 → 存储
 */
export class ScreenshotService extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isProcessing: boolean = false;
  private enabled: boolean = true;
  private lastIdleSeconds: number = 0;
  private consecutiveErrorScreenshots: number = 0;
  private consecutiveEntertainmentScreenshots: number = 0;

  /** 设置当前系统空闲秒数（由 Collector 注入） */
  setIdleSeconds(seconds: number): void {
    this.lastIdleSeconds = seconds;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  getLatestInsight(): ScreenshotInsight | null {
    return this.latestInsight;
  }

  private latestInsight: ScreenshotInsight | null = null;

  start(): void {
    if (!fs.existsSync(SCREENSHOT_DIR)) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }

    // 启动时清理过期截屏
    this.cleanupOldScreenshots();

    this.timer = setInterval(() => this.captureAndAnalyze(), INTERVAL_MS);
    console.log(`[ScreenshotService] Started (every 1 minute, saving to ${SCREENSHOT_DIR})`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async captureAndAnalyze(): Promise<void> {
    if (!this.enabled || this.isProcessing) return;

    // 空闲超过 2 分钟不截屏
    if (this.lastIdleSeconds > 120) {
      console.log('[ScreenshotService] Skipping: user idle');
      return;
    }

    const apiKey = await getApiKey();
    if (!apiKey) {
      console.log('[ScreenshotService] Skipping: no API key');
      return;
    }

    this.isProcessing = true;
    const screenshotPath = path.join(SCREENSHOT_DIR, `capture_${Date.now()}.png`);
    const compressedPath = path.join(SCREENSHOT_DIR, `compressed_${Date.now()}.jpg`);

    try {
      // 1. 截屏（-x 静音，不加 -C/-o 以截取完整屏幕含所有窗口）
      await execFileAsync('screencapture', ['-x', screenshotPath]);

      // 2. 压缩到 480p JPEG，保存到 ~/cat_screenshot/
      await sharp(screenshotPath)
        .resize(854, 480, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 50 })
        .toFile(compressedPath);

      // 3. 删除原图（只保留压缩图）
      this.deleteFile(screenshotPath);

      // 4. 转 base64 送模型分析
      const imageBuffer = fs.readFileSync(compressedPath);
      const base64Image = imageBuffer.toString('base64');

      // 5. 发送多模态模型分析
      const insight = await this.analyzeWithVlm(apiKey, base64Image);

      // 6. 存储结果
      insertScreenshotInsight(insight);
      this.latestInsight = insight;

      // 7. 更新连续计数器
      this.updateConsecutiveCounters(insight);

      // 8. 发出事件供教练引擎消费
      this.emit('insight', insight);

      // 9. 清理 7 天前的截屏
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
      messages: [
        {
          role: 'system',
          content: `你是一个屏幕内容分析助手。分析用户的屏幕截图，输出结构化 JSON。
严格按以下 JSON 格式输出，不要输出其他内容：
{
  "primaryActivity": "coding|reading_docs|browsing|chatting|meeting|designing|debugging|idle|entertainment|unknown",
  "activityDetail": "简要描述用户在做什么（30字以内）",
  "projectName": "项目名或null",
  "contentCategory": "deep_work|shallow_work|communication|entertainment|unknown",
  "browserContent": "浏览器内容摘要或null",
  "hasErrors": false,
  "errorContext": "错误描述或null",
  "isProductive": true,
  "engagementLevel": "high|medium|low",
  "multitaskingLevel": "single|dual|heavy"
}`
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
              text: '分析这张屏幕截图中用户正在做什么，输出 JSON。',
            },
          ],
        },
      ],
      max_tokens: 500,
      temperature: 0.3,
    });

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
