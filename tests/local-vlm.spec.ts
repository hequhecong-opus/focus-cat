import { test, expect, describe, afterAll, afterEach } from 'bun:test';
import {
  analyzeScreenshot,
  parseInsightResponse,
  buildMessages,
  _setClientFactoryForTest,
  _setApiKeyProviderForTest,
  VLM_SYSTEM_PROMPT,
  DEFAULT_VLM_MODEL,
  type ClientFactory,
  type OpenAILike,
  type VlmAnalyzeRequest,
} from '../src/main/local-vlm';

/**
 * R2 单元测试：mock DashScope 客户端 + apiKey provider，验证 analyzeScreenshot 的
 * 请求/响应 shape 与 friday `POST /api/inference/vlm-analyze` 完全等价，
 * 并覆盖成功/失败/超时/无 key/parse 失败等分支。
 */

// ─────────────────────────────────────────────────────────────────────────
// 通用 mock helpers
// ─────────────────────────────────────────────────────────────────────────

function makeStubClient(handler: (payload: any) => any): OpenAILike {
  return {
    chat: {
      completions: {
        create: async (payload: any) => handler(payload),
      },
    },
  } as any;
}

function stubOkClient(insightJson: object, usage?: object): { factory: ClientFactory; captured: any[] } {
  const captured: any[] = [];
  const factory: ClientFactory = (_apiKey: string) =>
    makeStubClient((payload) => {
      captured.push(payload);
      return {
        choices: [{ message: { content: JSON.stringify(insightJson) } }],
        usage,
      };
    });
  return { factory, captured };
}

function validInsightPayload() {
  return {
    primaryActivity: 'coding',
    activityDetail: '正在编写 local-vlm.ts',
    projectName: 'focus-cat',
    contentCategory: 'deep_work',
    browserContent: null,
    hasErrors: false,
    errorContext: null,
    isProductive: true,
    engagementLevel: 'high',
    multitaskingLevel: 'single',
    contentDrilldown: {
      codingContext: {
        fileName: 'local-vlm.ts',
        language: 'TypeScript',
        taskDescription: '接入 DashScope VLM',
      },
    },
    narrative: '开发者正在专注编写 local-vlm.ts，屏幕上是 VS Code 编辑器界面。',
    highlights: ['编写 R2 模块', '专注 IDE'],
  };
}

const VALID_REQUEST: VlmAnalyzeRequest = {
  image: { mediaType: 'image/jpeg', data: 'aGVsbG8gd29ybGQ=' /* "hello world" */ },
  recentInsights: [
    { time: '10:00', activity: 'coding', detail: '刚开始写 R2', project: 'focus-cat' },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// teardown：无论多少 test 都要恢复默认注入
// ─────────────────────────────────────────────────────────────────────────

afterEach(() => {
  _setClientFactoryForTest(null);
  _setApiKeyProviderForTest(null);
});

afterAll(() => {
  _setClientFactoryForTest(null);
  _setApiKeyProviderForTest(null);
});

// ─────────────────────────────────────────────────────────────────────────
// 1. parseInsightResponse：容忍 <think> / 代码围栏 / 裸 JSON / 非法 JSON
// ─────────────────────────────────────────────────────────────────────────

describe('parseInsightResponse', () => {
  test('接受纯 JSON', () => {
    const insight = parseInsightResponse(JSON.stringify(validInsightPayload()));
    expect(insight).not.toBeNull();
    expect(insight!.primaryActivity).toBe('coding');
    expect(insight!.projectName).toBe('focus-cat');
    expect(typeof insight!.timestamp).toBe('number');
  });

  test('接受 ```json ... ``` 代码围栏', () => {
    const raw = '```json\n' + JSON.stringify(validInsightPayload()) + '\n```';
    const insight = parseInsightResponse(raw);
    expect(insight).not.toBeNull();
    expect(insight!.primaryActivity).toBe('coding');
  });

  test('剥离 <think>...</think> 段', () => {
    const raw =
      '<think>先想想...</think>' + JSON.stringify(validInsightPayload());
    const insight = parseInsightResponse(raw);
    expect(insight).not.toBeNull();
    expect(insight!.activityDetail).toBe('正在编写 local-vlm.ts');
  });

  test('非法 JSON → null', () => {
    expect(parseInsightResponse('not json at all')).toBeNull();
    expect(parseInsightResponse('')).toBeNull();
  });

  test('缺字段用默认值兜底 + 非法枚举退化为 unknown/medium/single', () => {
    const insight = parseInsightResponse(
      JSON.stringify({
        primaryActivity: 'not_a_valid_enum',
        engagementLevel: 'wtf',
        multitaskingLevel: 'bogus',
        contentCategory: 'invalid',
      }),
    );
    expect(insight).not.toBeNull();
    expect(insight!.primaryActivity).toBe('unknown');
    expect(insight!.engagementLevel).toBe('medium');
    expect(insight!.multitaskingLevel).toBe('single');
    expect(insight!.contentCategory).toBe('unknown');
    expect(insight!.hasErrors).toBe(false);
    expect(insight!.isProductive).toBe(false);
    expect(insight!.projectName).toBeNull();
    expect(Array.isArray(insight!.highlights)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 2. buildMessages：确认与 friday 的 media+text 结构等价（image_url + text 两段）
// ─────────────────────────────────────────────────────────────────────────

describe('buildMessages', () => {
  test('包含 system prompt + 用户 image_url data URL + text 段', () => {
    const messages = buildMessages(VALID_REQUEST) as any[];
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toBe(VLM_SYSTEM_PROMPT);
    expect(messages[1].role).toBe('user');
    expect(Array.isArray(messages[1].content)).toBe(true);

    const parts = messages[1].content;
    expect(parts[0].type).toBe('image_url');
    expect(parts[0].image_url.url).toBe(
      `data:image/jpeg;base64,${VALID_REQUEST.image.data}`,
    );
    expect(parts[1].type).toBe('text');
    expect(typeof parts[1].text).toBe('string');
    // 附加了 recentInsights JSON 上下文
    expect(parts[1].text).toContain('最近截屏上下文');
    expect(parts[1].text).toContain('coding');
  });

  test('无 recentInsights 时不附加最近上下文段', () => {
    const messages = buildMessages({
      image: { mediaType: 'image/jpeg', data: 'AAAA' },
    }) as any[];
    const userText = messages[1].content[1].text as string;
    expect(userText).not.toContain('最近截屏上下文');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 3. analyzeScreenshot 主流程：mock DashScope，验证 request/response shape
// ─────────────────────────────────────────────────────────────────────────

describe('analyzeScreenshot（friday /vlm-analyze 契约等价）', () => {
  test('成功：ok=true + insight + usage，且请求 payload 使用默认模型', async () => {
    _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
    const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
    const { factory, captured } = stubOkClient(validInsightPayload(), usage);
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot(VALID_REQUEST);
    expect(res.ok).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.insight?.primaryActivity).toBe('coding');
    expect(res.insight?.projectName).toBe('focus-cat');
    expect(res.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    // 验证请求 payload 结构
    expect(captured).toHaveLength(1);
    expect(captured[0].model).toBe(DEFAULT_VLM_MODEL);
    expect(captured[0].max_tokens).toBe(1500);
    expect(captured[0].temperature).toBe(0.5);
    expect(captured[0].messages[0].role).toBe('system');
    expect(captured[0].messages[1].role).toBe('user');
  });

  test('FOCUSCAT_VLM_MODEL 环境变量覆盖模型', async () => {
    const savedModel = process.env.FOCUSCAT_VLM_MODEL;
    process.env.FOCUSCAT_VLM_MODEL = 'qwen3-vl-flash';
    try {
      _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
      const { factory, captured } = stubOkClient(validInsightPayload());
      _setClientFactoryForTest(factory);

      const res = await analyzeScreenshot(VALID_REQUEST);
      expect(res.ok).toBe(true);
      expect(captured[0].model).toBe('qwen3-vl-flash');
    } finally {
      if (savedModel !== undefined) {
        process.env.FOCUSCAT_VLM_MODEL = savedModel;
      } else {
        delete process.env.FOCUSCAT_VLM_MODEL;
      }
    }
  });

  test('无 apiKey → ok=false + 明确 error（对齐 friday 200+errEnv）', async () => {
    _setApiKeyProviderForTest(async () => null);
    const { factory, captured } = stubOkClient(validInsightPayload());
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot(VALID_REQUEST);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('DASHSCOPE_API_KEY');
    expect(res.insight).toBeUndefined();
    expect(captured).toHaveLength(0); // 未创建过 client
  });

  test('parse 失败：模型返回非 JSON → 重试后 ok=false', async () => {
    _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
    const captured: any[] = [];
    const factory: ClientFactory = () =>
      makeStubClient((p) => {
        captured.push(p);
        return { choices: [{ message: { content: 'sorry, no idea' } }] };
      });
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot(VALID_REQUEST);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/parse failed/);
    // 单次重试：应总共 attempt 2 次
    expect(captured).toHaveLength(2);
  });

  test('client 抛错 → 重试后 ok=false + 保留最后错误', async () => {
    _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
    let calls = 0;
    const factory: ClientFactory = () =>
      makeStubClient(async () => {
        calls++;
        throw new Error('network kaboom');
      });
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot(VALID_REQUEST);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('network kaboom');
    expect(calls).toBe(2);
  });

  test('第一次抛错，第二次成功 → 单次重试 ok=true', async () => {
    _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
    let call = 0;
    const factory: ClientFactory = () =>
      makeStubClient(async () => {
        call++;
        if (call === 1) throw new Error('transient');
        return {
          choices: [{ message: { content: JSON.stringify(validInsightPayload()) } }],
        };
      });
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot(VALID_REQUEST);
    expect(res.ok).toBe(true);
    expect(res.insight?.primaryActivity).toBe('coding');
    expect(call).toBe(2);
  });

  test('无效入参（image.data 空）→ ok=false，无 client 调用', async () => {
    _setApiKeyProviderForTest(async () => 'sk-test-fake-key');
    const { factory, captured } = stubOkClient(validInsightPayload());
    _setClientFactoryForTest(factory);

    const res = await analyzeScreenshot({
      image: { mediaType: 'image/jpeg', data: '' },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/image\.data/);
    expect(captured).toHaveLength(0);
  });
});
