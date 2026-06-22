import OpenAI from 'openai';
import * as keytar from 'keytar';
import { DailyReport, WorkModeStats, FlowEvalContext, FlowEvalResult } from '../shared/types';

const KEYCHAIN_SERVICE = 'focus-cat';
const KEYCHAIN_ACCOUNT = 'qwen-api-key';

/**
 * 获取 DashScope API Key（P1-T3 退役 keytar）。
 *
 * 优先读环境变量 DASHSCOPE_API_KEY（迁移后 friday 侧也用同一 env，单一可信源）；
 * 未设则回退到 keytar（KEYCHAIN_SERVICE/ACCOUNT），保持向后兼容。
 *
 * 迁移完成后：在 friday 进程配 DASHSCOPE_API_KEY，focus-cat 侧可经同一 env 注入
 * （或完全依赖 friday，本地 getApiKey 仅未迁移路径兜底用），keytar 不再是必需依赖。
 */
export async function getApiKey(): Promise<string | null> {
  const envKey = process.env.DASHSCOPE_API_KEY;
  if (envKey && envKey.trim().length > 0) {
    return envKey.trim();
  }
  return keytar.getPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
}

/** 保存 API Key 到 Keychain */
export async function saveApiKey(apiKey: string): Promise<void> {
  await keytar.setPassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, apiKey);
}

/** 删除 API Key */
export async function deleteApiKey(): Promise<boolean> {
  return keytar.deletePassword(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
}

/** 验证 API Key 是否有效 */
export async function validateApiKey(apiKey: string): Promise<boolean> {
  try {
    const client = createClient(apiKey);
    await client.chat.completions.create({
      model: 'qwen3.7-plus',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 10,
    });
    return true;
  } catch {
    return false;
  }
}

function createClient(apiKey: string): OpenAI {
  return new OpenAI({
    apiKey,
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  });
}

/** 分析数据结构 */
interface DayAnalysisInput {
  date: string;
  windowEvents: Array<{
    timestamp: number; app_name: string; window_title: string; bundle_id: string;
  }>;
  appSwitchEvents: Array<{
    timestamp: number; from_app: string; to_app: string;
  }>;
  keyboardEvents: Array<{
    timestamp: number; key_count: number;
  }>;
  modeStats: WorkModeStats[];
  totalWorkMinutes: number;
  deepWorkMinutes: number;
  longestFlowMinutes: number;
  flowInterruptions: number;
  /** 项目时间分布（基于截屏理解） */
  projectTimeMap?: Record<string, number>;
  /** 活动类型分布（基于截屏理解） */
  activityDistribution?: Record<string, number>;
  /** Git 产出统计 */
  gitSummary?: {
    totalCommits: number; totalInsertions: number; totalDeletions: number; projects: string[];
  };
  /** 浏览行为汇总 */
  browsingSummary?: {
    topDomains: Array<{ domain: string; visits: number }>;
    entertainmentMinutes: number;
    workMinutes: number;
  };
  /** 近 7 天日报（供 AI 纵向对比参考，按日期倒序） */
  recentReports?: DailyReport[];
  /** AgentTask 任务汇总 */
  agentTaskSummary?: {
    totalTasks: number;
    completedToday: number;
    failedToday: number;
    inProgress: number;
    waitingDecision: number;
    tasks: Array<{ taskId: string; summary: string; status: string; startTime: string; endTime: string }>;
  };
}

/** 生成 AI 日报 */
export async function generateDailyReport(input: DayAnalysisInput): Promise<DailyReport> {
  const apiKey = await getApiKey();
  if (!apiKey) {
    return generateFallbackReport(input);
  }

  try {
    const client = createClient(apiKey);
    const prompt = buildDailyReportPrompt(input);

    const response = await client.chat.completions.create({
      model: 'qwen3.7-plus',
      messages: [
        {
          role: 'system',
          content: `你是一个工作效率分析助手。根据用户一天的电脑使用数据，分析工作模式、发现效率问题、给出可执行的改进建议。语气简洁专业，用数据说话。请用中文回答。

重要背景：当前已进入 AI Agent 时代，99% 的代码由 AI Agent 生成（用户使用的 AI Coding 工具包括 Qoder、Qoder Work、Aone Copilot 等），人类工程师的核心价值不再是"写代码"本身，而是：
- 需求理解与拆解能力
- 架构决策与技术判断
- 与 AI 协作的 prompt 质量和迭代效率
- 代码审查与质量把控
- 跨团队沟通与对齐

用户作息规律：
- 默认工作到晚上 20:00
- 12:00-14:00 为午休/午餐时间
- 18:00-19:00 为晚餐时间
- 这些时段出现锁屏（loginwindow）或无活动属于正常休息，不应算作低效或分心
- 其他时段出现长时间锁屏才需要关注

因此你在分析效率时：
- 不要把"编码时长"等同于"有效产出"，用户在 IDE 中可能是在与 AI Agent 协作（审查代码、调整 prompt、验证结果）
- 关注用户是否在做高杠杆的事（架构思考、需求对齐、方案评审、AI 协作）vs 低杠杆的事（手动重复操作、无效浏览）
- 关注注意力碎片化程度、上下文切换成本
- 关注深度思考时间是否充足
- 午休和晚餐时段的空闲不计入低效时间`
        },
        { role: 'user', content: prompt }
      ],
      max_tokens: 2000,
      temperature: 0.7,
      extra_body: { enable_thinking: false },
    } as any);

    const content = response.choices[0]?.message?.content || '';
    return parseAiReportResponse(content, input);
  } catch (error) {
    console.error('[AIService] Failed to generate AI report:', error);
    return generateFallbackReport(input);
  }
}

function buildDailyReportPrompt(input: DayAnalysisInput): string {
  const topApps = getTopApps(input.windowEvents);
  const switchCount = input.appSwitchEvents.length;
  const firstEvent = input.windowEvents[0];
  const lastEvent = input.windowEvents[input.windowEvents.length - 1];
  const startTime = firstEvent ? formatTime(firstEvent.timestamp) : '未知';
  const endTime = lastEvent ? formatTime(lastEvent.timestamp) : '未知';

  const modeStatsText = input.modeStats
    .map(s => `- ${s.label}: ${s.durationMinutes} 分钟`)
    .join('\n');

  let prompt = `请根据以下工作数据，生成工作日报。

## 基础数据
- 日期：${input.date}
- 工作时间：${startTime} ~ ${endTime}
- 总工作时长：${input.totalWorkMinutes} 分钟
- 深度工作时长：${input.deepWorkMinutes} 分钟
- 最长心流时段：${input.longestFlowMinutes} 分钟
- 心流被打断次数：${input.flowInterruptions} 次
- App 切换总次数：${switchCount} 次

## 效率模式分布
${modeStatsText}

## Top 使用应用
${topApps.map(a => `- ${a.name}: ${a.minutes} 分钟`).join('\n')}`;

  // 截屏理解：项目时间分布
  if (input.projectTimeMap && Object.keys(input.projectTimeMap).length > 0) {
    prompt += `\n\n## 项目时间分布（基于截屏 AI 理解）\n`;
    prompt += Object.entries(input.projectTimeMap)
      .sort(([, a], [, b]) => b - a)
      .map(([project, minutes]) => `- ${project}: ${minutes} 分钟`)
      .join('\n');
  }

  // 截屏理解：活动类型分布
  if (input.activityDistribution && Object.keys(input.activityDistribution).length > 0) {
    prompt += `\n\n## 活动类型分布（基于截屏 AI 理解）\n`;
    prompt += Object.entries(input.activityDistribution)
      .sort(([, a], [, b]) => b - a)
      .map(([activity, minutes]) => `- ${activity}: ${minutes} 分钟`)
      .join('\n');
  }

  // Git 产出
  if (input.gitSummary && input.gitSummary.totalCommits > 0) {
    const git = input.gitSummary;
    prompt += `\n\n## Git 产出\n`;
    prompt += `- 提交数：${git.totalCommits} 次\n`;
    prompt += `- 新增代码：+${git.totalInsertions} 行\n`;
    prompt += `- 删除代码：-${git.totalDeletions} 行\n`;
    prompt += `- 活跃项目：${git.projects.join('、')}`;
  }

  // 浏览行为
  if (input.browsingSummary) {
    const browsing = input.browsingSummary;
    if (browsing.topDomains.length > 0) {
      prompt += `\n\n## 浏览行为\n`;
      prompt += `- 工作相关浏览：约 ${browsing.workMinutes} 分钟\n`;
      prompt += `- 娱乐浏览：约 ${browsing.entertainmentMinutes} 分钟\n`;
      prompt += `- 常访问网站：${browsing.topDomains.slice(0, 5).map(d => d.domain).join('、')}`;
    }
  }

  // AgentTask 任务概况
  if (input.agentTaskSummary && input.agentTaskSummary.totalTasks > 0) {
    const ats = input.agentTaskSummary;
    prompt += `\n\n## Agent Task 任务概况\n`;
    prompt += `- 总任务数：${ats.totalTasks}\n`;
    prompt += `- 今日完成：${ats.completedToday}\n`;
    prompt += `- 进行中：${ats.inProgress}\n`;
    if (ats.failedToday > 0) prompt += `- 今日失败：${ats.failedToday}\n`;
    if (ats.waitingDecision > 0) prompt += `- 等待决策：${ats.waitingDecision}\n`;
    if (ats.tasks.length > 0) {
      prompt += `- 任务列表：\n`;
      for (const task of ats.tasks.slice(0, 10)) {
        prompt += `  - [${task.status}] ${task.summary}（${task.startTime}${task.endTime ? ' ~ ' + task.endTime : ''}）\n`;
      }
    }
  }

  // 注入近 7 天日报供纵向对比
  if (input.recentReports && input.recentReports.length > 0) {
    prompt += `\n\n## 过去 ${input.recentReports.length} 天的日报（供纵向对比参考，从近到远）\n`;
    for (const report of input.recentReports) {
      prompt += `\n### ${report.date}\n`;
      prompt += `- 总工作：${report.totalWorkMinutes}分钟 | 深度工作：${report.deepWorkMinutes}分钟 | 最长心流：${report.longestFlowMinutes}分钟 | 心流被打断：${report.flowInterruptions}次\n`;
      prompt += `- 总结：${report.narrative}\n`;
      if (report.diagnosis && report.diagnosis.length > 0) {
        prompt += `- 问题：${report.diagnosis.map(d => d.problem).join('；')}\n`;
      }
      if (report.structuredSuggestions && report.structuredSuggestions.length > 0) {
        prompt += `- 建议：${report.structuredSuggestions.map(s => s.action).join('；')}\n`;
      }
    }
    prompt += `\n请对比近几天的数据趋势和建议落实情况，分析今天是否有改善，并在 diagnosis 或 suggestions 中体现。`;
  }

  prompt += `\n\n---\n\n请输出 JSON 格式：
{
  "narrative": "今日总结（150字以内，一段话概括今天做了什么、效率如何）",
  "workTimeline": [
    {"timeRange": "09:00-10:30", "activity": "在 focus-cat 项目编写截屏分析逻辑", "category": "deep_work"},
    {"timeRange": "10:30-11:00", "activity": "钉钉讨论需求方案", "category": "communication"},
    ...
  ],
  "diagnosis": [
    {
      "problem": "上午心流被 IM 打断 3 次",
      "evidence": "10:15、10:42、11:05 分别从 IDE 切到钉钉，每次中断后平均 8 分钟才恢复编码",
      "impact": "估计损失约 25 分钟有效编码时间"
    }
  ],
  "structuredSuggestions": [
    {
      "action": "明天 9:00-11:00 设为免打扰时段，钉钉设静默",
      "reason": "上午是你编码效率最高的时段，但今天被打断了 3 次",
      "expectedEffect": "预计可多获得 30 分钟连续心流时间"
    }
  ]
}

要求：
1. workTimeline：按时间顺序列出主要工作段（合并相近的活动，不超过 8 条），category 取值：deep_work/communication/browsing/break/other
2. diagnosis：分析今天效率方面的 2-3 个核心问题，必须有数据证据和影响量化，没有明显问题可以少写
3. structuredSuggestions：给出 2-3 条明天可立即执行的具体建议，每条必须包含原因和预期效果
4. narrative：简洁概括即可，不要重复 diagnosis 的内容
5. 所有内容基于数据说话，不要空泛`;

  return prompt;
}

function parseAiReportResponse(content: string, input: DayAnalysisInput): DailyReport {
  try {
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/) || content.match(/\{[\s\S]*\}/);
    const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : content;
    const parsed = JSON.parse(jsonStr.trim());

    // 兼容旧格式：如果 LLM 返回了 suggestions 但没返回 structuredSuggestions
    const suggestions = parsed.suggestions || parsed.structuredSuggestions?.map((s: any) => s.action) || [];

    return {
      date: input.date,
      narrative: parsed.narrative || '今日数据已收集，AI 分析暂时不可用。',
      modeStats: input.modeStats,
      suggestions,
      totalWorkMinutes: input.totalWorkMinutes,
      deepWorkMinutes: input.deepWorkMinutes,
      longestFlowMinutes: input.longestFlowMinutes,
      flowInterruptions: input.flowInterruptions,
      workTimeline: parsed.workTimeline || undefined,
      diagnosis: parsed.diagnosis || undefined,
      structuredSuggestions: parsed.structuredSuggestions || undefined,
    };
  } catch {
    return generateFallbackReport(input);
  }
}

/** 当 AI 不可用时的降级日报 */
export function generateFallbackReport(input: DayAnalysisInput): DailyReport {
  const topApps = getTopApps(input.windowEvents);
  const topAppsText = topApps.slice(0, 3).map(a => `${a.name}(${a.minutes}分钟)`).join('、');

  let narrative = `今天你共工作了 ${input.totalWorkMinutes} 分钟，其中深度工作 ${input.deepWorkMinutes} 分钟。主要使用了 ${topAppsText}。最长心流时段持续了 ${input.longestFlowMinutes} 分钟，心流被打断了 ${input.flowInterruptions} 次。`;

  if (input.gitSummary && input.gitSummary.totalCommits > 0) {
    narrative += ` 代码产出：${input.gitSummary.totalCommits} 次提交，+${input.gitSummary.totalInsertions}/-${input.gitSummary.totalDeletions} 行。`;
  }

  if (input.projectTimeMap) {
    const topProject = Object.entries(input.projectTimeMap).sort(([, a], [, b]) => b - a)[0];
    if (topProject) {
      narrative += ` 主要在 ${topProject[0]} 项目上工作了 ${topProject[1]} 分钟。`;
    }
  }

  const suggestions: string[] = [];
  const diagnosis: import('../shared/types').DiagnosisItem[] = [];
  const structuredSuggestions: import('../shared/types').SuggestionItem[] = [];

  if (input.flowInterruptions > 3) {
    suggestions.push(`今天心流被打断了 ${input.flowInterruptions} 次，建议在深度工作时段开启 IM 静默模式。`);
    diagnosis.push({
      problem: '心流频繁被打断',
      evidence: `今日心流被 IM/沟通打断 ${input.flowInterruptions} 次`,
      impact: `估计损失 ${input.flowInterruptions * 8} 分钟恢复时间`,
    });
    structuredSuggestions.push({
      action: '深度工作时段开启 IM 静默模式',
      reason: `心流被打断 ${input.flowInterruptions} 次，每次恢复约需 8 分钟`,
      expectedEffect: `预计减少 ${Math.round(input.flowInterruptions * 0.6)} 次中断`,
    });
  }
  if (input.deepWorkMinutes < input.totalWorkMinutes * 0.4) {
    suggestions.push('深度工作占比偏低，建议每天安排固定的 2 小时无干扰工作时段。');
    diagnosis.push({
      problem: '深度工作占比偏低',
      evidence: `深度工作 ${input.deepWorkMinutes} 分钟，仅占总工作时长的 ${Math.round(input.deepWorkMinutes / input.totalWorkMinutes * 100)}%`,
      impact: '浅层工作消耗大量时间但产出有限',
    });
    structuredSuggestions.push({
      action: '安排每日固定 2 小时无干扰深度工作时段',
      reason: `当前深度工作占比仅 ${Math.round(input.deepWorkMinutes / input.totalWorkMinutes * 100)}%，低于 40% 的健康线`,
      expectedEffect: '预计深度工作占比提升至 50% 以上',
    });
  }
  if (input.browsingSummary && input.browsingSummary.entertainmentMinutes > 30) {
    suggestions.push(`今天娱乐浏览约 ${input.browsingSummary.entertainmentMinutes} 分钟，建议控制在 20 分钟以内。`);
    structuredSuggestions.push({
      action: `将娱乐浏览控制在 20 分钟以内`,
      reason: `今天娱乐浏览 ${input.browsingSummary.entertainmentMinutes} 分钟，超出合理范围`,
      expectedEffect: `预计回收 ${input.browsingSummary.entertainmentMinutes - 20} 分钟有效工作时间`,
    });
  }

  // 基于 top apps 生成简易工作流水线
  const workTimeline = buildFallbackTimeline(input);

  return {
    date: input.date,
    narrative,
    modeStats: input.modeStats,
    suggestions,
    totalWorkMinutes: input.totalWorkMinutes,
    deepWorkMinutes: input.deepWorkMinutes,
    longestFlowMinutes: input.longestFlowMinutes,
    flowInterruptions: input.flowInterruptions,
    workTimeline,
    diagnosis: diagnosis.length > 0 ? diagnosis : undefined,
    structuredSuggestions: structuredSuggestions.length > 0 ? structuredSuggestions : undefined,
  };
}

/** 基于窗口事件构建降级版工作流水线 */
function buildFallbackTimeline(input: DayAnalysisInput): import('../shared/types').WorkTimelineEntry[] {
  const events = input.windowEvents;
  if (events.length === 0) return [];

  const deepWorkApps = new Set([
    'com.microsoft.VSCode', 'com.apple.dt.Xcode', 'com.jetbrains.intellij',
    'com.sublimetext.4', 'com.googlecode.iterm2', 'com.apple.Terminal',
  ]);
  const commApps = new Set([
    'com.alibaba.DingTalkMac', 'com.tencent.xinWeChat', 'com.tencent.qq',
    'com.slack.Slack', 'us.zoom.xos', 'com.microsoft.teams2',
  ]);
  const browserApps = new Set(['com.apple.Safari', 'com.google.Chrome', 'org.mozilla.firefox']);

  function inferCategory(bundleId: string): 'deep_work' | 'communication' | 'browsing' | 'break' | 'other' {
    if (deepWorkApps.has(bundleId)) return 'deep_work';
    if (commApps.has(bundleId)) return 'communication';
    if (browserApps.has(bundleId)) return 'browsing';
    return 'other';
  }

  const timeline: import('../shared/types').WorkTimelineEntry[] = [];
  let segmentStart = events[0].timestamp;
  let segmentApp = events[0].app_name;
  let segmentBundleId = events[0].bundle_id;

  for (let i = 1; i < events.length; i++) {
    const gap = events[i].timestamp - events[i - 1].timestamp;
    const appChanged = events[i].app_name !== segmentApp;

    if (gap > 30 * 60 * 1000 || (appChanged && events[i].timestamp - segmentStart > 10 * 60 * 1000)) {
      const duration = events[i - 1].timestamp - segmentStart;
      if (duration >= 5 * 60 * 1000) {
        timeline.push({
          timeRange: `${formatTime(segmentStart)}-${formatTime(events[i - 1].timestamp)}`,
          activity: `使用 ${segmentApp}`,
          category: inferCategory(segmentBundleId),
        });
      }
      segmentStart = events[i].timestamp;
      segmentApp = events[i].app_name;
      segmentBundleId = events[i].bundle_id;
    }
  }

  if (events.length > 1) {
    const lastEvent = events[events.length - 1];
    const duration = lastEvent.timestamp - segmentStart;
    if (duration >= 5 * 60 * 1000) {
      timeline.push({
        timeRange: `${formatTime(segmentStart)}-${formatTime(lastEvent.timestamp)}`,
        activity: `使用 ${segmentApp}`,
        category: inferCategory(segmentBundleId),
      });
    }
  }

  return timeline.slice(0, 8);
}

function getTopApps(events: Array<{ app_name: string; timestamp: number }>): Array<{ name: string; minutes: number }> {
  const appDurations: Map<string, number> = new Map();
  for (let i = 0; i < events.length - 1; i++) {
    const duration = events[i + 1].timestamp - events[i].timestamp;
    const current = appDurations.get(events[i].app_name) || 0;
    appDurations.set(events[i].app_name, current + duration);
  }

  return Array.from(appDurations.entries())
    .map(([name, ms]) => ({ name, minutes: Math.round(ms / 60000) }))
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 10);
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

/**
 * LLM 智能心流评估
 * 在心流进入/退出的关键节点调用，基于截屏分析 + 切换事件上下文判断心流状态
 */
export async function evaluateFlowState(context: FlowEvalContext): Promise<FlowEvalResult> {
  // 灰度开关（P1-T2）：FRIDAY_FLOW_MIGRATED=true 时心流评估走 friday C4 /api/inference/flow-evaluate。
  if (process.env.FRIDAY_FLOW_MIGRATED === 'true') {
    const fridayResult = await callFridayFlowEval(context);
    return fridayResult ?? buildFallbackEvalResult(context); // friday 不可达/失败 → 规则降级
  }
  const apiKey = await getApiKey();
  if (!apiKey) {
    return buildFallbackEvalResult(context);
  }

  try {
    const client = createClient(apiKey);
    const prompt = buildFlowEvalPrompt(context);

    const response = await client.chat.completions.create({
      model: 'qwen3.6-flash',
      messages: [
        { role: 'system', content: FLOW_EVAL_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      max_tokens: 400,
      temperature: 0.3,
      extra_body: { enable_thinking: false },
    } as any);

    const content = response.choices[0]?.message?.content || '';
    return parseFlowEvalResponse(content, context);
  } catch (error) {
    console.error('[AIService] Flow evaluation failed:', error);
    return buildFallbackEvalResult(context);
  }
}

// ── friday 迁移路径（P1-T1/T2，灰度默认关）──
// FRIDAY_INFERENCE_URL 默认 http://localhost:8090；friday 不可达/失败 → 返回 null，调用方走规则降级。
const FRIDAY_INFERENCE_URL = process.env.FRIDAY_INFERENCE_URL || 'http://localhost:8090';

/** 心流评估 → friday C4 /api/inference/flow-evaluate（migration-plan §3） */
async function callFridayFlowEval(context: FlowEvalContext): Promise<FlowEvalResult | null> {
  try {
    const res = await fetch(`${FRIDAY_INFERENCE_URL}/api/inference/flow-evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(context),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok: boolean; result?: FlowEvalResult; error?: string };
    if (!body.ok || !body.result) return null;
    return body.result;
  } catch (error) {
    console.warn('[AIService] friday flow-eval unreachable:', error);
    return null;
  }
}

/** AgentTask 归类 → friday C6 /api/inference/classify-tasks（migration-plan §5） */
async function callFridayClassifyTasks(taskSummaries: string[]): Promise<TaskClassification[] | null> {
  try {
    const res = await fetch(`${FRIDAY_INFERENCE_URL}/api/inference/classify-tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskSummaries }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok: boolean; result?: TaskClassification[]; error?: string };
    if (!body.ok || !body.result) return null;
    // 保证输出长度 == 输入长度（对齐 parseClassificationResponse 兜底）
    const map = new Map(body.result.map((c) => [c.taskSummary, c]));
    return taskSummaries.map(
      (s) => map.get(s) ?? { taskSummary: s, projectName: '未分类', projectEmoji: '📦' },
    );
  } catch (error) {
    console.warn('[AIService] friday classify-tasks unreachable:', error);
    return null;
  }
}

const FLOW_EVAL_SYSTEM_PROMPT = `你是一个心流状态分析专家。根据用户的应用切换事件和截屏分析结果，判断用户是否处于心流状态。

心流（Flow）的心理学定义：完全沉浸在一项活动中，注意力高度集中，时间感消失。

关键判断原则：
1. **同一任务内的跨应用切换不破坏心流**：IDE→浏览器查文档→回IDE，这是围绕同一任务的正常工作流
2. **判断"做同一件事"而非"用同一个APP"**：关注用户的工作意图是否连贯
3. **AI协作是深度工作**：在 IDE 中与 AI Agent 协作（Aone Copilot、Qoder）属于深度工作
4. **短暂IM查看可容忍**：快速查看工作消息并回来不算打断
5. **多任务切换才算真正退出心流**：频繁在不相关任务间切换（如一边写代码一边回消息一边看文档）

flowDescription 核心要求：
- 必须是**用户视角正在做的事情/项目目标**，而不是工具或活动类型
- 好的示例：「升级专注喵」「升级社媒矩阵账号Agent」「排查订单超时问题」
- 坏的示例：「AI协作开发」「深度工作」「代码编写」「IDEA编程」
- 从截屏内容和项目名推断用户在做什么事，用自然语言概括

严格按以下 JSON 格式输出，不要输出其他内容：
{
  "isInFlow": true/false,
  "confidence": "high/medium/low",
  "flowDescription": "用户正在做的事（15字以内，如'升级专注喵'、'排查登录异常'）",
  "reasoning": "判断理由（50字以内）"
}`;

function buildFlowEvalPrompt(context: FlowEvalContext): string {
  const trigger = context.evaluationTrigger === 'entering_flow' ? '即将进入心流' : '可能退出心流';

  let prompt = `## 评估场景\n${trigger}\n\n`;
  prompt += `## 当前状态\n${context.currentState}，已持续 ${context.stateDurationMinutes} 分钟\n\n`;

  if (context.recentSwitches.length > 0) {
    prompt += `## 最近应用切换（从旧到新）\n`;
    for (const sw of context.recentSwitches.slice(-10)) {
      const time = formatTime(sw.timestamp);
      prompt += `- ${time} | ${sw.fromApp} → ${sw.toApp}\n`;
    }
    prompt += '\n';
  }

  if (context.recentInsightSummaries.length > 0) {
    prompt += `## 最近截屏分析（从旧到新）\n`;
    for (const insight of context.recentInsightSummaries.slice(-5)) {
      const project = insight.project ? ` [${insight.project}]` : '';
      prompt += `- ${insight.time} | ${insight.activity}${project} | ${insight.detail}\n`;
    }
    prompt += '\n';
  }

  if (context.latestInsight) {
    prompt += `## 最新截屏\n`;
    prompt += `- 活动: ${context.latestInsight.primaryActivity}\n`;
    prompt += `- 详情: ${context.latestInsight.activityDetail}\n`;
    prompt += `- 项目: ${context.latestInsight.projectName || '未知'}\n\n`;
  }

  prompt += `请判断用户${context.evaluationTrigger === 'entering_flow' ? '是否进入了心流' : '是否真的退出了心流'}。flowDescription 请描述用户正在做的具体事情（如"升级专注喵"），而不是活动类型（如"AI协作"）。`;
  return prompt;
}

function parseFlowEvalResponse(content: string, context: FlowEvalContext): FlowEvalResult {
  try {
    const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/) || cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.warn('[AIService] No JSON in flow eval response:', content.slice(0, 200));
      return buildFallbackEvalResult(context);
    }
    const jsonStr = jsonMatch[1] || jsonMatch[0];
    const parsed = JSON.parse(jsonStr.trim());

    return {
      isInFlow: parsed.isInFlow === true,
      confidence: parsed.confidence || 'medium',
      flowDescription: parsed.flowDescription || buildFallbackDescription(context),
      reasoning: parsed.reasoning || '',
    };
  } catch (error) {
    console.warn('[AIService] Failed to parse flow eval:', error);
    return buildFallbackEvalResult(context);
  }
}

export function buildFallbackEvalResult(context: FlowEvalContext): FlowEvalResult {
  const isEntering = context.evaluationTrigger === 'entering_flow';
  return {
    isInFlow: isEntering,
    confidence: 'low',
    flowDescription: buildFallbackDescription(context),
    reasoning: isEntering ? '规则判定进入心流（LLM不可用）' : '规则判定退出心流（LLM不可用）',
  };
}

function buildFallbackDescription(context: FlowEvalContext): string {
  if (context.latestInsight) {
    const project = context.latestInsight.projectName;
    const activity = context.latestInsight.activityDetail;
    if (project) return `${project} 开发`;
    if (activity && activity.length <= 20) return activity;
  }
  return '深度工作';
}

// ===== AgentTask LLM 智能归类 =====

import { TaskClassification } from '../shared/types';

const TASK_CLASSIFY_SYSTEM_PROMPT = `你是一个项目分类助手。根据 Agent 任务的名称/概要，将它们归类到对应的项目中。

规则：
1. 功能相关或主题相似的任务归为同一项目
2. 每个项目起一个简短中文名（2-6字），能一眼看懂是什么项目
3. 每个项目配一个最贴切的 emoji
4. 严格返回 JSON 数组，不要包含其他内容

返回格式：
[
  { "taskSummary": "原始任务概要", "projectName": "项目名", "projectEmoji": "🐱" }
]`;

/**
 * 调用 LLM 对 AgentTask 进行项目维度归类
 * 降级策略：LLM 不可用时所有任务归入"未分类"
 */
export async function classifyAgentTasks(
  taskSummaries: string[]
): Promise<TaskClassification[]> {
  if (taskSummaries.length === 0) return [];

  // 灰度开关（P1-T2）：FRIDAY_CLASSIFY_MIGRATED=true 时归类走 friday C6 /api/inference/classify-tasks。
  if (process.env.FRIDAY_CLASSIFY_MIGRATED === 'true') {
    const fridayResult = await callFridayClassifyTasks(taskSummaries);
    return fridayResult ?? buildFallbackClassification(taskSummaries);
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    return buildFallbackClassification(taskSummaries);
  }

  try {
    const client = createClient(apiKey);
    const userPrompt = `任务列表：\n${taskSummaries.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;

    const response = await client.chat.completions.create({
      model: 'qwen3.7-plus',
      messages: [
        { role: 'system', content: TASK_CLASSIFY_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      max_tokens: 800,
      temperature: 0.3,
    });

    const content = response.choices[0]?.message?.content;
    if (!content) return buildFallbackClassification(taskSummaries);

    return parseClassificationResponse(content, taskSummaries);
  } catch (error) {
    console.warn('[AIService] classifyAgentTasks failed:', error);
    return buildFallbackClassification(taskSummaries);
  }
}

function parseClassificationResponse(
  content: string,
  taskSummaries: string[]
): TaskClassification[] {
  try {
    const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return buildFallbackClassification(taskSummaries);

    const parsed: TaskClassification[] = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed)) return buildFallbackClassification(taskSummaries);

    // 确保每个输入任务都有对应的分类结果
    return taskSummaries.map(summary => {
      const found = parsed.find(
        p => p.taskSummary === summary || summary.includes(p.taskSummary)
      );
      return found
        ? { taskSummary: summary, projectName: found.projectName, projectEmoji: found.projectEmoji }
        : { taskSummary: summary, projectName: '未分类', projectEmoji: '📦' };
    });
  } catch {
    return buildFallbackClassification(taskSummaries);
  }
}

export function buildFallbackClassification(taskSummaries: string[]): TaskClassification[] {
  return taskSummaries.map(summary => ({
    taskSummary: summary,
    projectName: '未分类',
    projectEmoji: '📦',
  }));
}
