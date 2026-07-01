/**
 * local-vlm.ts — DashScope 直连的截屏 VLM 客户端（focus-cat R2 落地）
 *
 * ## 接口等价性说明
 *
 * 本模块的 `analyzeScreenshot(request)` 与 friday 项目
 *   POST :8090/api/inference/vlm-analyze
 * 的 HTTP 契约 **完全等价**（入参 schema、出参 schema、失败语义）。
 *
 * - 请求 shape 对齐 `VlmAnalyzeRequestSchema`
 *   （friday `packages/friday/src/handlers/inference-shared.ts:111-128`）
 * - 响应 shape 对齐 `VlmAnalyzeResponseSchema`
 *   （friday `packages/friday/src/handlers/inference-shared.ts:130-135`）
 * - 失败语义对齐 friday：**始终 resolve**，用 `{ ok:false, error }` 表达失败，
 *   不抛 HTTP 错误；调用方按 `body.ok` 分支即可，无需 try/catch。
 *
 * 与 friday 端唯一有意的差异是模型 id：friday 侧硬编码 `qwen3.7-plus`，本地
 * 直连则默认使用 `qwen-vl-max-latest`（RFC §决策：准确度优先，日报 5 维度评价
 * 对 VLM 输出结构化程度要求高），并暴露 env `FOCUSCAT_VLM_MODEL` 允许运维
 * 切到 `qwen-vl-plus` / `qwen3-vl-flash` 省成本。
 *
 * ## System prompt 来源
 *
 * `VLM_SYSTEM_PROMPT` 常量 1:1 复制自 friday 项目：
 *   `/Users/hecong/IdeaProjects/opencode-friday/packages/friday/src/handlers/inference.ts:46-51`
 * 抓取时间 2026-07-01（详见
 *   ~/agentTask/runs/20260701_161720_r1r2_local_vlm_pr/artifacts/friday_vlm_prompt_source.md）。
 * 修改时须同步修改 friday 侧或在本文件补充差异说明。
 *
 * ## 交付边界（本任务 R2）
 *
 * 只交付模块 + 单元测试，**不接线**到 `screenshot-service.ts`（R3 是另一个任务）。
 * 因此本模块不订阅 `FOCUSCAT_LOCAL_VLM_ENABLED` env——那是 R3 灰度切换的责任。
 */

import OpenAI from 'openai';
import { getApiKey } from './ai-service';
import type { ScreenshotInsight } from '../shared/types';

// ─────────────────────────────────────────────────────────────────────────
// 请求 / 响应 schema（与 friday `inference-shared.ts` 1:1 对齐）
// ─────────────────────────────────────────────────────────────────────────

/**
 * `recentInsights` 单条摘要，与 friday `VlmAnalyzeRequestSchema.recentInsights`
 * 完全等价。调用方一般传 `screenshot-service.recentInsights.slice(-5)` 的映射结果。
 */
export interface RecentInsight {
  time: string;
  activity: string;
  detail: string;
  project?: string | null;
  narrativePreview?: string;
  highlights?: string[];
}

/**
 * `analyzeScreenshot` 入参，等价 friday `VlmAnalyzeRequestSchema`。
 * `image.mediaType` 恒为 `'image/jpeg'`（focus-cat sharp 压缩后统一为 jpeg）。
 * `image.data` 为 **不含 `data:` 前缀** 的裸 base64 字符串。
 */
export interface VlmAnalyzeRequest {
  image: {
    mediaType: 'image/jpeg';
    data: string;
  };
  recentInsights?: RecentInsight[];
}

/** 与 friday `UsageSchema` 对齐 */
export interface VlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/**
 * `analyzeScreenshot` 出参，等价 friday `VlmAnalyzeResponseSchema`。
 * 失败时 `ok=false` + `error` 描述；成功时 `ok=true` + `insight`（可选 `usage`）。
 */
export interface VlmAnalyzeResponse {
  ok: boolean;
  insight?: ScreenshotInsight;
  usage?: VlmUsage;
  error?: string;
}

// ─────────────────────────────────────────────────────────────────────────
// 常量（system prompt / 生成参数 / 端点）
// ─────────────────────────────────────────────────────────────────────────

/** friday `packages/friday/src/handlers/inference.ts:46-51` 原文 */
export const VLM_SYSTEM_PROMPT = `你是一个屏幕内容理解伙伴。看到截图后，请像一个细致、好奇、有共情的观察者那样自由描述你看到的一切，并结合用户近期的工作上下文做合理推理。不必拘谨，写得像观察日记或采访速记都可以。

背景：用户使用 AI Coding 工具（Aone Copilot Agent、Qoder、Qoder Work）进行开发，IDE 已通过插件升级为 AI Coding 工具。用户在 IDE 中的活动通常是与 AI Agent 协作（审查代码、编写 prompt、验证结果），属于深度工作。用户作息：默认工作到 20:00；12:00-14:00 午休，18:00-19:00 晚餐。

输出要求：严格按 generate_object 工具的 schema 输出结构化结果（primaryActivity 枚举、contentDrilldown 按场景填、narrative 200-600 字自由叙事、highlights 自由短语）。
隐私边界：沟通协作分析仅基于结构化字段（chatContext.topic 等），禁止揣测消息正文内容。`;

/** friday 侧使用 media+text 两段式，本地直连改为 chat completions 多模态消息 */
const VLM_USER_TEXT = '请分析这张截图，按 schema 输出结构化结果。';

/** 输出 schema 提示（附加在 user text 后，帮助非 tool-calling 模型稳定 JSON 化） */
const VLM_OUTPUT_HINT = `\n\n请只返回 JSON，字段如下：\n` +
  `- primaryActivity: 枚举 coding|ai_collab|reading_docs|browsing|chatting|meeting|designing|debugging|idle|entertainment|unknown\n` +
  `- activityDetail: string\n` +
  `- projectName: string | null\n` +
  `- contentCategory: 枚举 deep_work|shallow_work|communication|entertainment|unknown\n` +
  `- browserContent: string | null\n` +
  `- hasErrors: boolean\n` +
  `- errorContext: string | null\n` +
  `- isProductive: boolean\n` +
  `- engagementLevel: 枚举 high|medium|low\n` +
  `- multitaskingLevel: 枚举 single|dual|heavy\n` +
  `- contentDrilldown: 对象或 null（含 codingContext / chatContext / browsingContext / meetingContext / docsContext / debugContext 等 optional 子字段）\n` +
  `- narrative: string | null（200-600 字自由叙事）\n` +
  `- highlights: string[]（自由短语，可为空数组）`;

const DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/** 默认模型 id；可用 env `FOCUSCAT_VLM_MODEL` 覆盖 */
export const DEFAULT_VLM_MODEL = 'qwen-vl-max-latest';

/** 单次 VLM 调用超时（ms）——对齐 friday `analyzeWithFriday` 的 20s */
const VLM_TIMEOUT_MS = 20_000;
/** 最大重试次数（含首次），对齐 friday 客户端的 attempt=2 */
const VLM_MAX_ATTEMPTS = 2;
/** 生成参数——对齐 friday `LLM.generateObject` 的 maxTokens=1500 / temperature=0.5 */
const VLM_MAX_TOKENS = 1500;
const VLM_TEMPERATURE = 0.5;

// ─────────────────────────────────────────────────────────────────────────
// 客户端注入（生产走 OpenAI SDK；测试用 `_setClientFactoryForTest` 注入 mock）
// ─────────────────────────────────────────────────────────────────────────

export type OpenAILike = Pick<OpenAI, 'chat'>;
export type ClientFactory = (apiKey: string) => OpenAILike;

const defaultClientFactory: ClientFactory = (apiKey) =>
  new OpenAI({ apiKey, baseURL: DASHSCOPE_BASE_URL });

let _clientFactory: ClientFactory = defaultClientFactory;

/** 仅测试用：注入 mock client factory；传 `null` 恢复默认 */
export function _setClientFactoryForTest(factory: ClientFactory | null): void {
  _clientFactory = factory ?? defaultClientFactory;
}

/** 仅测试用：注入 apiKey 提供者（避开 keytar / env） */
type ApiKeyProvider = () => Promise<string | null>;
let _apiKeyProvider: ApiKeyProvider = getApiKey;
export function _setApiKeyProviderForTest(provider: ApiKeyProvider | null): void {
  _apiKeyProvider = provider ?? getApiKey;
}

// ─────────────────────────────────────────────────────────────────────────
// 主接口
// ─────────────────────────────────────────────────────────────────────────

/**
 * 通过 DashScope OpenAI-compat 端点调用 VLM 模型分析截图。
 *
 * **契约**：与 friday `/api/inference/vlm-analyze` 完全等价的 request/response
 * 形状（see file header）。始终 resolve，不抛错。
 *
 * @param request 见 `VlmAnalyzeRequest`
 * @returns `{ ok, insight?, usage?, error? }`
 */
export async function analyzeScreenshot(
  request: VlmAnalyzeRequest,
): Promise<VlmAnalyzeResponse> {
  // 入参兜底：`image.data` 必须非空
  if (!request?.image?.data || typeof request.image.data !== 'string') {
    return { ok: false, error: 'invalid request: image.data missing or not a string' };
  }

  let apiKey: string | null = null;
  try {
    apiKey = await _apiKeyProvider();
  } catch (e) {
    return {
      ok: false,
      error: `getApiKey failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!apiKey) {
    return { ok: false, error: 'DASHSCOPE_API_KEY not configured' };
  }

  const client = _clientFactory(apiKey);
  const modelId = process.env.FOCUSCAT_VLM_MODEL || DEFAULT_VLM_MODEL;

  const messages = buildMessages(request);

  let lastError: unknown = null;
  for (let attempt = 0; attempt < VLM_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await withTimeout(
        client.chat.completions.create({
          model: modelId,
          messages: messages as any,
          max_tokens: VLM_MAX_TOKENS,
          temperature: VLM_TEMPERATURE,
        } as any),
        VLM_TIMEOUT_MS,
      );

      const content: string = response?.choices?.[0]?.message?.content ?? '';
      const insight = parseInsightResponse(content);
      if (!insight) {
        lastError = new Error(
          `VLM response parse failed: ${content.slice(0, 200) || '(empty)'}`,
        );
        continue;
      }

      const usage = response?.usage
        ? {
            inputTokens: response.usage.prompt_tokens,
            outputTokens: response.usage.completion_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined;

      return { ok: true, insight, usage };
    } catch (e) {
      lastError = e;
    }
  }

  return {
    ok: false,
    error: `VLM inference failed after ${VLM_MAX_ATTEMPTS} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 辅助函数
// ─────────────────────────────────────────────────────────────────────────

/** 构造 OpenAI Chat Completions 多模态消息 */
export function buildMessages(request: VlmAnalyzeRequest): unknown[] {
  const dataUrl = `data:${request.image.mediaType};base64,${request.image.data}`;

  const recentBlock =
    request.recentInsights && request.recentInsights.length > 0
      ? `\n\n最近截屏上下文（供参考，避免与最新截屏冲突理解）：\n${JSON.stringify(request.recentInsights)}`
      : '';

  return [
    { role: 'system', content: VLM_SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: dataUrl } },
        { type: 'text', text: VLM_USER_TEXT + VLM_OUTPUT_HINT + recentBlock },
      ],
    },
  ];
}

/**
 * 解析 VLM 响应文本为 `ScreenshotInsight`。容忍：
 *   - `<think>...</think>` 前缀（qwen3 系列）
 *   - ```json ...``` / ``` ... ``` 代码围栏
 *   - 裸 JSON
 *
 * 参考 `cat-advisor.ts:697-716` / `ai-service.ts:335-364` 的解析写法。
 * 校验主枚举字段命中；缺字段用 friday 侧一致的默认值兜底。
 */
export function parseInsightResponse(content: string): ScreenshotInsight | null {
  if (!content || typeof content !== 'string') return null;

  try {
    const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
    const braced = cleaned.match(/\{[\s\S]*\}/);
    const jsonStr = fenced ? fenced[1] : braced ? braced[0] : cleaned;
    const parsed: any = JSON.parse(jsonStr.trim());

    const activityEnum = new Set([
      'coding', 'ai_collab', 'reading_docs', 'browsing', 'chatting',
      'meeting', 'designing', 'debugging', 'idle', 'entertainment', 'unknown',
    ]);
    const categoryEnum = new Set([
      'deep_work', 'shallow_work', 'communication', 'entertainment', 'unknown',
    ]);
    const engagementEnum = new Set(['high', 'medium', 'low']);
    const multitaskEnum = new Set(['single', 'dual', 'heavy']);

    const insight: ScreenshotInsight = {
      timestamp: Date.now(),
      primaryActivity: activityEnum.has(parsed.primaryActivity)
        ? parsed.primaryActivity
        : 'unknown',
      activityDetail:
        typeof parsed.activityDetail === 'string' ? parsed.activityDetail : '',
      projectName:
        typeof parsed.projectName === 'string' ? parsed.projectName : null,
      contentCategory: categoryEnum.has(parsed.contentCategory)
        ? parsed.contentCategory
        : 'unknown',
      browserContent:
        typeof parsed.browserContent === 'string' ? parsed.browserContent : null,
      hasErrors: Boolean(parsed.hasErrors),
      errorContext:
        typeof parsed.errorContext === 'string' ? parsed.errorContext : null,
      isProductive: Boolean(parsed.isProductive),
      engagementLevel: engagementEnum.has(parsed.engagementLevel)
        ? parsed.engagementLevel
        : 'medium',
      multitaskingLevel: multitaskEnum.has(parsed.multitaskingLevel)
        ? parsed.multitaskingLevel
        : 'single',
      contentDrilldown:
        parsed.contentDrilldown && typeof parsed.contentDrilldown === 'object'
          ? parsed.contentDrilldown
          : null,
      narrative:
        typeof parsed.narrative === 'string' ? parsed.narrative : null,
      highlights: Array.isArray(parsed.highlights)
        ? parsed.highlights.filter((s: unknown) => typeof s === 'string')
        : [],
    };
    return insight;
  } catch {
    return null;
  }
}

/** Promise 超时保护：超时抛错（由 analyzeScreenshot 的重试循环 catch） */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`VLM call timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}
