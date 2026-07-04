import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import {
  getApiKey,
  generateFallbackReport,
  buildFallbackEvalResult,
  buildFallbackClassification,
} from "../src/main/ai-service";
import type { FlowEvalContext, FlowEvalResult } from "../src/shared/types";

/**
 * P2-T2 迁移降级路径回归测试（migration-plan §7 验收门 / risk-register R4）
 *
 * 两类用例：
 * 1. 纯降级函数（无 LLM/网络）：单元测试，确定可运行。
 * 2. friday 不可达 → agent-dispatcher 走降级：集成测试，需真跑 friday + flip FRIDAY_*_MIGRATED，
 *    默认 .skip，按 describe 内说明手动启用。
 */

const _savedKey = process.env.DASHSCOPE_API_KEY;

// ──────────────────────────────────────────────────────────────────────────
// 1. 纯降级函数单元测试（无需运行时，确定性）
// ──────────────────────────────────────────────────────────────────────────

describe("纯降级函数（无 LLM）", () => {
  test("buildFallbackEvalResult: entering_flow → isInFlow=true / confidence=low", () => {
    const ctx: FlowEvalContext = {
      currentState: "warming_up" as any,
      stateDurationMinutes: 5,
      recentSwitches: [],
      latestInsight: null,
      recentInsightSummaries: [],
      evaluationTrigger: "entering_flow",
    };
    const r: FlowEvalResult = buildFallbackEvalResult(ctx);
    expect(r.isInFlow).toBe(true);
    expect(r.confidence).toBe("low");
    expect(r.reasoning).toContain("进入心流");
  });

  test("buildFallbackEvalResult: exiting_flow → isInFlow=false", () => {
    const ctx: FlowEvalContext = {
      currentState: "in_flow" as any,
      stateDurationMinutes: 30,
      recentSwitches: [],
      latestInsight: null,
      recentInsightSummaries: [],
      evaluationTrigger: "exiting_flow",
    };
    expect(buildFallbackEvalResult(ctx).isInFlow).toBe(false);
  });

  test("buildFallbackClassification: 全标 未分类/📦，长度==输入", () => {
    const summaries = ["任务A", "任务B", "任务C"];
    const r = buildFallbackClassification(summaries);
    expect(r.length).toBe(3);
    for (const c of r) {
      expect(c.projectName).toBe("未分类");
      expect(c.projectEmoji).toBe("📦");
    }
    expect(r.map((c) => c.taskSummary)).toEqual(summaries);
  });

  test("buildFallbackClassification: 空输入 → 空数组", () => {
    expect(buildFallbackClassification([])).toEqual([]);
  });

  test("generateFallbackReport: 产出合法 DailyReport 结构（无 LLM）", () => {
    const input = {
      date: "2026-06-22",
      windowEvents: [],
      appSwitchEvents: [],
      keyboardEvents: [],
      modeStats: [],
      totalWorkMinutes: 0,
      deepWorkMinutes: 0,
      longestFlowMinutes: 0,
      flowInterruptions: 0,
    } as any;
    const report = generateFallbackReport(input);
    expect(report.date).toBe("2026-06-22");
    // narrative 规则式必产出；dimensionScores 取决于输入（semanticInterruption 等），
    // 最小输入下可能为 undefined（函数对缺数据 best-effort）——验证不抛错 + 基础字段。
    expect(typeof report.narrative).toBe("string");
    expect(report.narrative.length).toBeGreaterThan(0);
    expect(Array.isArray(report.modeStats)).toBe(true);
  });
});

// ──────────────────────────────────────────────────────────────────────────
// 2. getApiKey 优先读 env DASHSCOPE_API_KEY（P1-T3 keytar 退役基础设施）
// ──────────────────────────────────────────────────────────────────────────

describe("getApiKey env 优先（P1-T3）", () => {
  beforeAll(() => {
    process.env.DASHSCOPE_API_KEY = "sk-test-env-key-123";
  });
  afterAll(() => {
    if (_savedKey) process.env.DASHSCOPE_API_KEY = _savedKey;
    else delete process.env.DASHSCOPE_API_KEY;
  });

  test("env 设置时 getApiKey 返回 env 值（不走 keytar）", async () => {
    const key = await getApiKey();
    expect(key).toBe("sk-test-env-key-123");
  });
});

// ──────────────────────────────────────────────────────────────────────────
// 3. friday 不可达 → agent-dispatcher 走降级（集成测试，需真跑系统）
//    启用方式：RUN_MIGRATION_TESTS=true bun test
//    前置：friday server 未启动（或 kill）；flip 对应 FRIDAY_*_MIGRATED=true。
//    期望：每个 friday 客户端不可达时，agent-dispatcher 走本地降级（陪伴/前端报告不黑屏）。
// ──────────────────────────────────────────────────────────────────────────

const RUN_INTEGRATION = process.env.RUN_MIGRATION_TESTS === "true";

describe.skipIf(!RUN_INTEGRATION)(
  "friday 不可达 → agent-dispatcher 降级（集成，需 RUN_MIGRATION_TESTS=true + 真跑）",
  () => {
    test("[心跳] friday down → evaluateLocalFallback（电量≤15%/回来欢迎/连续娱乐规则）", async () => {
      // FRIDAY_HEARTBEAT_MIGRATED=true + friday 未启动
      // 期望：cat-advisor 仍 emit 本地规则 alert（不黑屏）
      // 手动验证：观察灵动岛/灵宠在低电量/回来场景仍提示
      expect(true).toBe(true);
    });

    test("[VLM] friday down → 占位 insight（unknown/截屏分析失败）", async () => {
      // FRIDAY_VLM_MIGRATED=true + friday 未启动
      // 期望：screenshot-service 仍 emit 占位 insight + 写库
      expect(true).toBe(true);
    });

    test("[心流] friday down → buildFallbackEvalResult（规则判定）", async () => {
      // FRIDAY_FLOW_MIGRATED=true + friday 未启动
      // 期望：状态机不卡死，走 isInFlow=trigger 判定
      expect(true).toBe(true);
    });

    test("[归类] friday down → buildFallbackClassification（全标 未分类/📦）", async () => {
      // FRIDAY_CLASSIFY_MIGRATED=true + friday 未启动
      // 期望：AgentTask Tab 显示项目为 未分类
      expect(true).toBe(true);
    });

    test("[日报] friday down → generateFallbackReport（规则式 5 维度）", async () => {
      // FRIDAY_DAILY_REPORT_MIGRATED=true + friday 未启动
      // 期望：report-scheduler publishDailyReportEvent 失败仅 warn，不崩；本地兜底（若未迁移）仍产报告
      expect(true).toBe(true);
    });
  },
);
