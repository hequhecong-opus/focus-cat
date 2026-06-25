import OpenAI from 'openai';
import * as keytar from 'keytar';
import {
  DailyReport, WorkModeStats, FlowEvalContext, FlowEvalResult,
  PeriodPreAnalysis, ScreenshotInsight, DimensionScore,
} from '../shared/types';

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

/**
 * 给 Promise 加超时保护：超时返回 null（不抛错），由调用方走 fallback。
 * 防止 LLM 调用在 API 慢/挂起时无限期阻塞 IPC，拖死前端"刷新"按钮。
 */
function withTimeout<T>(p: Promise<T>, ms: number, label = 'LLM'): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[AIService] ${label} timed out after ${ms}ms, using fallback`);
      resolve(null);
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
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
  /** 语义打断分析（D2 注意力健康，替代裸 App 切换次数） */
  semanticInterruption?: {
    semanticInterruptions: number;
    avgRecoveryMinutes: number;
    fragmentationIndex: number;
    normalToolSwitches: number;
    interruptionDetails: Array<{
      timestamp: number;
      fromApp: string;
      toApp: string;
      recoveryMinutes: number;
      reason: string;
    }>;
  };
  /** 沟通协作质量（D5，仅基于截屏结构化字段，不读消息内容） */
  communicationQuality?: {
    communicationMinutes: number;
    communicationEfficiency: number;
    meetingMinutes: number;
    meetingProductivity: number;
    contextSwitchToComm: number;
    collaborationFocus: number;
    topChatTargets: Array<{ target: string; minutes: number }>;
  };
  /** 结构化历史趋势（已格式化为可直接拼入 Prompt 的字符串） */
  trendLines?: Array<{ label: string; series: string; todayTrend: '↑' | '↓' | '→' }>;
  /** Stage 1 时段预分析结果（4 段） */
  periodAnalyses?: PeriodPreAnalysis[];
  /** 当天截屏洞察（用于 Stage 1 分时段切片，已切片传入则可省略） */
  screenshotInsights?: ScreenshotInsight[];
  /** 当天 0:00 时间戳（用于 Stage 1 切分时段） */
  dayStartTs?: number;
}

/** 生成 AI 日报（两阶段：Stage 1 flash 分时段预分析 + Stage 2 plus 全局整合） */
export async function generateDailyReport(input: DayAnalysisInput): Promise<DailyReport> {
  // getApiKey 内部调用 keytar.getPassword，锁定的 Keychain 会抛错；
  // 放在 try 外会导致整个函数 reject 且调用方无 catch。此处防御性捕获，失败走降级。
  let apiKey: string | null = null;
  try {
    apiKey = await getApiKey();
  } catch (e) {
    console.warn('[AIService] getApiKey failed, using fallback report:', e);
    apiKey = null;
  }
  if (!apiKey) {
    return generateFallbackReport(input);
  }

  // Stage 1: 分时段预分析（如未由调用方提供则就地计算）
  let periodAnalyses: PeriodPreAnalysis[] | undefined = input.periodAnalyses;
  if (!periodAnalyses && input.screenshotInsights && input.dayStartTs !== undefined) {
    const insights = input.screenshotInsights;
    // 数据不足直接降级为单次分析
    if (insights.length > 60) {
      try {
        periodAnalyses = await runStage1PreAnalysis(apiKey, insights, input.dayStartTs);
      } catch (e) {
        console.warn('[AIService] Stage1 pre-analysis failed, falling back to single-stage:', e);
        periodAnalyses = undefined;
      }
    }
  }

  try {
    const client = createClient(apiKey);
    const prompt = buildDailyReportPrompt({ ...input, periodAnalyses });

    const response = await withTimeout(
      client.chat.completions.create({
        model: 'qwen3.7-plus',
        messages: [
          { role: 'system', content: DAILY_REPORT_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
        max_tokens: 2500,
        temperature: 0.7,
        extra_body: { enable_thinking: false },
      } as any),
      45000,
      'generateDailyReport',
    );
    if (!response) {
      return generateFallbackReport(input);
    }

    const content = response.choices[0]?.message?.content || '';
    const report = parseAiReportResponse(content, input);
    if (periodAnalyses && periodAnalyses.length > 0) {
      report.periodAnalyses = periodAnalyses;
    }
    return report;
  } catch (error) {
    console.error('[AIService] Failed to generate AI report:', error);
    return generateFallbackReport(input);
  }
}

/** 5 维度日报系统 Prompt */
const DAILY_REPORT_SYSTEM_PROMPT = `你是一个工作效率分析助手。根据用户一天的电脑使用数据，从 5 个维度进行系统性、科学性、公允的分析。

5 个评价维度：
- D1 深度产出：高杠杆时间的占比与质量（深度工作占比、最长心流、Git 产出密度、项目专注度）
- D2 注意力健康：注意力碎片化程度，用"语义打断"而非"App 切换次数"衡量
- D3 AI 协作效能：与 AI Agent 的协作质量（任务完成率、等待决策时长、协作时长占比、任务饱和度）
- D4 工作节奏：作息规律性与劳逸结合（最长连续工作、午休/晚餐合规、工作起止）
- D5 沟通协作质量：IM/会议的效率与产出关联（沟通效率、会议产出关联率、沟通对象集中度）

重要原则：
1. 权重自主判断：不要机械地平均分配关注度，根据今天的数据特征，自主决定哪些维度最值得重点分析
2. 语义打断优先：永远不要用"App 切换总次数"作为诊断依据，只用"语义打断次数"和"碎片指数"
3. 数据说话：每个诊断必须有具体数值证据和影响量化
4. 公允评价：既指出问题，也肯定做得好的地方，避免一味批评
5. 建议可执行：每条建议必须是明天可以立即执行的具体动作，包含原因和预期效果
6. 隐私边界：沟通协作质量分析仅基于截屏洞察的结构化字段（如 chatContext.topic），禁止揣测消息内容

背景：当前已进入 AI Agent 时代，99% 的代码由 AI Agent 生成。人类工程师的核心价值是需求理解、架构判断、prompt 质量、代码审查、跨团队对齐——而不是写代码本身。

用户作息：默认工作到 20:00；12:00-14:00 午休；18:00-19:00 晚餐。这些时段的锁屏属正常休息，不计入低效。`;

/** Stage 1：调用 flash 模型对 4 个时段并行预分析 */
async function runStage1PreAnalysis(
  apiKey: string,
  insights: ScreenshotInsight[],
  dayStartTs: number,
): Promise<PeriodPreAnalysis[]> {
  // 注意：此处不直接 import report-scheduler 避免循环；切片就地实现
  const HOUR = 60 * 60 * 1000;
  const slices: Array<{ label: string; insights: ScreenshotInsight[] }> = [
    { label: '上午前半 (09:00-11:00)', insights: insights.filter(i => i.timestamp >= dayStartTs + 9 * HOUR && i.timestamp < dayStartTs + 11 * HOUR) },
    { label: '上午后半 (11:00-13:00)', insights: insights.filter(i => i.timestamp >= dayStartTs + 11 * HOUR && i.timestamp < dayStartTs + 13 * HOUR) },
    { label: '下午前半 (13:00-15:00)', insights: insights.filter(i => i.timestamp >= dayStartTs + 13 * HOUR && i.timestamp < dayStartTs + 15 * HOUR) },
    { label: '下午后半 (15:00-17:00)', insights: insights.filter(i => i.timestamp >= dayStartTs + 15 * HOUR && i.timestamp < dayStartTs + 17 * HOUR) },
  ];

  const results = await Promise.all(slices.map(async s => {
    if (s.insights.length === 0) {
      return null;
    }
    try {
      return await generatePeriodPreAnalysis(apiKey, s.label, s.insights);
    } catch (e) {
      console.warn(`[AIService] Period ${s.label} flash pre-analysis failed:`, e);
      return {
        periodLabel: s.label,
        periodSummary: '该时段数据不足或调用失败',
        keyActivities: [],
        flowQuality: 'medium',
        interruptionDetail: [],
        projectFocus: '未知',
        communicationQuality: 'idle',
        productivityScore: 5,
      } as PeriodPreAnalysis;
    }
  }));
  return results.filter((r): r is PeriodPreAnalysis => r !== null);
}

/** Stage 1 单时段 flash 预分析 */
export async function generatePeriodPreAnalysis(
  apiKey: string,
  periodLabel: string,
  insights: ScreenshotInsight[],
): Promise<PeriodPreAnalysis> {
  const client = createClient(apiKey);

  // 简明喂入：每条截屏 = 一行
  const insightLines = insights.slice(0, 80).map(ins => {
    const t = formatTime(ins.timestamp);
    const project = ins.projectName ? ` [${ins.projectName}]` : '';
    return `- ${t} | ${ins.primaryActivity}${project} | ${ins.activityDetail}`;
  }).join('\n');

  const prompt = `请对以下时段（${periodLabel}）的截屏洞察进行预分析，输出严格 JSON。

## 该时段截屏数据（共 ${insights.length} 条）
${insightLines}

输出 JSON 严格格式：
{
  "periodLabel": "${periodLabel}",
  "periodSummary": "该时段 2-3 句话概括（用户视角，关注做了什么事）",
  "keyActivities": ["主要活动1", "主要活动2"],
  "flowQuality": "high | medium | low",
  "interruptionDetail": [
    { "from": "IDE", "to": "钉钉", "recoveryMinutes": 8, "reason": "需求讨论" }
  ],
  "projectFocus": "主要项目名（如 focus-cat）",
  "communicationQuality": "focused | scattered | idle",
  "productivityScore": 7
}

要求：基于数据说话；productivityScore 1-10；interruptionDetail 仅记录有恢复成本的语义打断。`;

  const response = await withTimeout(
    client.chat.completions.create({
      model: 'qwen3.6-flash',
      messages: [
        { role: 'system', content: '你是工作时段预分析助手。只输出严格 JSON，不要任何额外文本。' },
        { role: 'user', content: prompt },
      ],
      max_tokens: 600,
      temperature: 0.4,
      extra_body: { enable_thinking: false },
    } as any),
    45000,
    'generatePeriodPreAnalysis',
  );
  if (!response) {
    return parsePeriodPreAnalysis('', periodLabel);
  }

  const content = response.choices[0]?.message?.content || '';
  return parsePeriodPreAnalysis(content, periodLabel);
}

function parsePeriodPreAnalysis(content: string, periodLabel: string): PeriodPreAnalysis {
  try {
    const cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const m = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/) || cleaned.match(/\{[\s\S]*\}/);
    const jsonStr = m ? (m[1] || m[0]) : cleaned;
    const parsed = JSON.parse(jsonStr.trim());
    return {
      periodLabel: parsed.periodLabel || periodLabel,
      periodSummary: parsed.periodSummary || '',
      keyActivities: Array.isArray(parsed.keyActivities) ? parsed.keyActivities : [],
      flowQuality: ['high', 'medium', 'low'].includes(parsed.flowQuality) ? parsed.flowQuality : 'medium',
      interruptionDetail: Array.isArray(parsed.interruptionDetail) ? parsed.interruptionDetail : [],
      projectFocus: parsed.projectFocus || '未知',
      communicationQuality: ['focused', 'scattered', 'idle'].includes(parsed.communicationQuality)
        ? parsed.communicationQuality : 'idle',
      productivityScore: typeof parsed.productivityScore === 'number' ? parsed.productivityScore : 5,
    };
  } catch {
    return {
      periodLabel,
      periodSummary: '解析失败，使用占位摘要',
      keyActivities: [],
      flowQuality: 'medium',
      interruptionDetail: [],
      projectFocus: '未知',
      communicationQuality: 'idle',
      productivityScore: 5,
    };
  }
}

function buildDailyReportPrompt(input: DayAnalysisInput): string {
  const topApps = getTopApps(input.windowEvents);
  const firstEvent = input.windowEvents[0];
  const lastEvent = input.windowEvents[input.windowEvents.length - 1];
  const startTime = firstEvent ? formatTime(firstEvent.timestamp) : '未知';
  const endTime = lastEvent ? formatTime(lastEvent.timestamp) : '未知';

  const deepRatio = input.totalWorkMinutes > 0
    ? Math.round(input.deepWorkMinutes / input.totalWorkMinutes * 100)
    : 0;
  const deepRatioFlag = deepRatio >= 40 ? '✅' : '⚠️';
  const longestFlowFlag = input.longestFlowMinutes >= 60 ? '✅' : '⚠️';

  const semInter = input.semanticInterruption;
  const commQ = input.communicationQuality;
  const ats = input.agentTaskSummary;

  let prompt = `请根据以下工作数据，生成系统性工作日报。

## D1 深度产出分析
- 深度工作占比：${deepRatio}%（健康线 ≥ 40%）${deepRatioFlag}
- 最长心流时段：${input.longestFlowMinutes} 分钟（健康线 ≥ 60 分钟）${longestFlowFlag}
- 总工作时长：${input.totalWorkMinutes} 分钟（${startTime} ~ ${endTime}）
- 深度工作时长：${input.deepWorkMinutes} 分钟`;

  if (input.gitSummary && input.gitSummary.totalCommits > 0) {
    const git = input.gitSummary;
    const density = input.deepWorkMinutes > 0
      ? Number(((git.totalCommits * 20 + git.totalInsertions / 50) / input.deepWorkMinutes).toFixed(2))
      : 0;
    prompt += `
- Git 产出：${git.totalCommits} 次提交，+${git.totalInsertions}/-${git.totalDeletions} 行
- 产出密度（commit×20+ins/50 / 深度分钟）：${density}
- 活跃项目：${git.projects.join('、')}`;
  }

  if (input.projectTimeMap && Object.keys(input.projectTimeMap).length > 0) {
    const sorted = Object.entries(input.projectTimeMap).sort(([, a], [, b]) => b - a);
    const total = sorted.reduce((s, [, m]) => s + m, 0);
    const top1 = sorted[0];
    const focusPct = total > 0 ? Math.round(top1[1] / total * 100) : 0;
    prompt += `
- 项目专注度：Top1 项目 ${top1[0]} 占 ${focusPct}%（基于截屏理解）`;
    prompt += `
- 项目时间分布：` + sorted.slice(0, 5).map(([p, m]) => `${p} ${m}min`).join('、');
  }

  // ===== D2 注意力健康 =====
  prompt += `\n\n## D2 注意力健康分析`;
  if (semInter) {
    const fragFlag = semInter.fragmentationIndex < 0.05 ? '✅' : '⚠️';
    prompt += `
- 语义打断：${semInter.semanticInterruptions} 次（从深度工作切到 IM/娱乐后未在短时间内恢复）
- 平均恢复时长：${semInter.avgRecoveryMinutes} 分钟
- 注意力碎片指数：${semInter.fragmentationIndex.toFixed(3)}（${semInter.semanticInterruptions}×${semInter.avgRecoveryMinutes}min/${input.totalWorkMinutes}min，健康线 < 0.05）${fragFlag}
- 正常工具联动：约 ${semInter.normalToolSwitches} 次（IDE ↔ 浏览器 ↔ Terminal，不算打断）`;
    if (semInter.interruptionDetails.length > 0) {
      prompt += `\n- 打断明细（最多展示 5 条）：`;
      for (const d of semInter.interruptionDetails.slice(0, 5)) {
        prompt += `\n  - ${formatTime(d.timestamp)} ${d.fromApp}→${d.toApp}，恢复 ${d.recoveryMinutes}min，原因：${d.reason}`;
      }
    }
  } else {
    prompt += `
- 注意力健康：数据不足`;
  }

  // ===== D3 AI 协作效能 =====
  prompt += `\n\n## D3 AI 协作效能分析`;
  if (ats && ats.totalTasks > 0) {
    const completionRate = (ats.completedToday + ats.failedToday) > 0
      ? Math.round(ats.completedToday / (ats.completedToday + ats.failedToday) * 100)
      : 0;
    const saturation = Number((ats.totalTasks / 8).toFixed(2));
    prompt += `
- 今日 Agent 任务：${ats.totalTasks} 个，完成 ${ats.completedToday} 个，失败 ${ats.failedToday} 个，完成率 ${completionRate}%
- 进行中：${ats.inProgress} | 等待人工决策：${ats.waitingDecision}
- 任务饱和度：${saturation}（totalTasks/8）`;
    let aiCollabMinutes = 0;
    if (input.activityDistribution) {
      aiCollabMinutes = input.activityDistribution['AI 协作'] || input.activityDistribution['ai_collab'] || 0;
    }
    if (input.totalWorkMinutes > 0) {
      const ratio = Math.round(aiCollabMinutes / input.totalWorkMinutes * 100);
      prompt += `\n- AI 协作时长占比：${ratio}%`;
    }
  } else {
    prompt += `
- 今日无 AgentTask 活动`;
  }

  // ===== D4 工作节奏 =====
  prompt += `\n\n## D4 工作节奏分析
- 工作起止：${startTime} ~ ${endTime}
- 总工作时长：${input.totalWorkMinutes} 分钟${input.totalWorkMinutes > 600 ? '（>10h ⚠️ 超时）' : ''}
- 最长心流时段：${input.longestFlowMinutes} 分钟（参考连续工作健康线 ≤ 120 分钟）
- 备注：12:00-14:00 / 18:00-19:00 的锁屏属正常休息`;

  // ===== D5 沟通协作质量 =====
  prompt += `\n\n## D5 沟通协作质量分析`;
  if (commQ && (commQ.communicationMinutes > 0 || commQ.meetingMinutes > 0)) {
    prompt += `
- 沟通总时长：${commQ.communicationMinutes} 分钟
- 有明确主题的沟通占比：${Math.round(commQ.communicationEfficiency * 100)}%（基于截屏 chatContext.topic 结构化字段，未读消息内容）
- 会议时长：${commQ.meetingMinutes} 分钟，会后 30min 内有代码/文档产出关联率：${Math.round(commQ.meetingProductivity * 100)}%
- 从深度工作切到沟通的频率：${commQ.contextSwitchToComm} 次
- 沟通对象集中度：Top1 占 ${Math.round(commQ.collaborationFocus * 100)}%`;
    if (commQ.topChatTargets.length > 0) {
      prompt += `\n- Top 沟通对象：` + commQ.topChatTargets.slice(0, 3).map(t => `${t.target}(${t.minutes}min)`).join('、');
    }
  } else {
    prompt += `
- 今日基本无沟通活动`;
  }

  // ===== Top 应用（参考，非诊断依据） =====
  if (topApps.length > 0) {
    prompt += `\n\n## Top 使用应用（参考）\n`;
    prompt += topApps.slice(0, 5).map(a => `- ${a.name}: ${a.minutes} 分钟`).join('\n');
  }

  // ===== 浏览行为（D5/D2 辅助） =====
  if (input.browsingSummary && input.browsingSummary.topDomains.length > 0) {
    const browsing = input.browsingSummary;
    prompt += `\n\n## 浏览行为
- 工作相关浏览：约 ${browsing.workMinutes} 分钟
- 娱乐浏览：约 ${browsing.entertainmentMinutes} 分钟
- 常访问网站：${browsing.topDomains.slice(0, 5).map(d => d.domain).join('、')}`;
  }

  // ===== Agent 任务详情 =====
  if (ats && ats.tasks.length > 0) {
    prompt += `\n\n## Agent Task 任务详情\n`;
    for (const task of ats.tasks.slice(0, 10)) {
      prompt += `- [${task.status}] ${task.summary}（${task.startTime}${task.endTime ? ' ~ ' + task.endTime : ''}）\n`;
    }
  }

  // ===== 近 7 天结构化趋势 =====
  if (input.trendLines && input.trendLines.length > 0) {
    prompt += `\n\n## 近 7 天趋势（结构化）`;
    for (const line of input.trendLines) {
      prompt += `\n- ${line.label}：${line.series}`;
    }
  }

  // ===== 历史日报建议追踪 =====
  if (input.recentReports && input.recentReports.length > 0) {
    prompt += `\n\n## 近 ${input.recentReports.length} 天日报与建议追踪（从近到远）`;
    for (const report of input.recentReports.slice(0, 5)) {
      prompt += `\n### ${report.date}\n`;
      prompt += `- 摘要：${report.narrative}\n`;
      if (report.structuredSuggestions && report.structuredSuggestions.length > 0) {
        prompt += `- 历史建议：\n`;
        for (const s of report.structuredSuggestions) {
          const vc = s.verificationCondition ? ` [验证条件: ${s.verificationCondition}]` : '';
          prompt += `  - ${s.action}${vc}\n`;
        }
      }
    }
    prompt += `\n请在 diagnosis 中说明历史建议是否已落实、今日是否改善。对有 verificationCondition 的建议，用今日数据自动校验是否达标。`;
  }

  // ===== 分时段预分析摘要 =====
  if (input.periodAnalyses && input.periodAnalyses.length > 0) {
    prompt += `\n\n## 分时段预分析摘要（Stage 1 输出）`;
    for (const p of input.periodAnalyses) {
      prompt += `\n### ${p.periodLabel}
- 摘要：${p.periodSummary}
- 关键活动：${p.keyActivities.join('、') || '无'}
- 心流质量：${p.flowQuality}
- 沟通质量：${p.communicationQuality}
- 主项目：${p.projectFocus}
- 产出评分：${p.productivityScore}/10`;
      if (p.interruptionDetail.length > 0) {
        prompt += `\n- 打断：` + p.interruptionDetail.map(d => `${d.from}→${d.to}(${d.recoveryMinutes}min:${d.reason})`).join('；');
      }
    }
  }

  // ===== 输出格式 =====
  prompt += `\n\n---\n\n请输出严格 JSON：
{
  "narrative": "今日总结（150字以内，含 5 维度一句话评价）",
  "dimensionScores": {
    "deepProductivity": { "score": 7, "trend": "↑", "detail": "一句话说明" },
    "attentionHealth": { "score": 5, "trend": "↓", "detail": "一句话说明" },
    "aiCollabEfficiency": { "score": 6, "trend": "→", "detail": "一句话说明" },
    "workPace": { "score": 8, "trend": "↑", "detail": "一句话说明" },
    "communicationQuality": { "score": 7, "trend": "→", "detail": "一句话说明" }
  },
  "workTimeline": [
    {"timeRange": "09:00-10:30", "activity": "在 focus-cat 项目编写截屏分析逻辑", "category": "deep_work"}
  ],
  "diagnosis": [
    { "problem": "...", "evidence": "...", "impact": "..." }
  ],
  "structuredSuggestions": [
    { "action": "...", "reason": "...", "expectedEffect": "...", "verificationCondition": "可量化验证条件（如碎片指数<0.05）" }
  ]
}

要求：
1. dimensionScores：5 个维度都要给，score 1-10，trend ∈ ↑↓→，detail 简洁
2. 权重自主判断：根据今天的数据特征，在 diagnosis 中说明你最关注哪些维度及原因
3. 禁止使用"App 切换总次数"作为诊断依据
4. workTimeline ≤ 8 条；diagnosis 2-3 条；structuredSuggestions 2-3 条
5. 所有内容基于数据说话，不要空泛
6. 沟通协作分析仅基于结构化字段，不要揣测消息内容
7. 每条 structuredSuggestions 必须附带 verificationCondition（可量化的次日验证条件）`;

  return prompt;
}

function parseAiReportResponse(content: string, input: DayAnalysisInput): DailyReport {
  try {
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/) || content.match(/\{[\s\S]*\}/);
    const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : content;
    const parsed = JSON.parse(jsonStr.trim());

    // 兼容旧格式：如果 LLM 返回了 suggestions 但没返回 structuredSuggestions
    const suggestions = parsed.suggestions || parsed.structuredSuggestions?.map((s: any) => s.action) || [];

    // 校验维度评分（5 个维度都需要给）
    const dimensionScores = normalizeDimensionScores(parsed.dimensionScores);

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
      dimensionScores,
    };
  } catch {
    return generateFallbackReport(input);
  }
}

function normalizeDimensionScores(raw: any): DailyReport['dimensionScores'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const keys: Array<keyof NonNullable<DailyReport['dimensionScores']>> = [
    'deepProductivity', 'attentionHealth', 'aiCollabEfficiency', 'workPace', 'communicationQuality',
  ];
  const result: any = {};
  for (const k of keys) {
    const v = raw[k];
    // 数组也是 object，需排除否则 v.score 为 undefined 静默默认
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      result[k] = { score: 5, trend: '→', detail: '数据不足' } as DimensionScore;
      continue;
    }
    const score = typeof v.score === 'number' ? Math.max(1, Math.min(10, Math.round(v.score))) : 5;
    const trend: DimensionScore['trend'] = ['↑', '↓', '→'].includes(v.trend) ? v.trend : '→';
    const detail = typeof v.detail === 'string' ? v.detail : '';
    result[k] = { score, trend, detail };
  }
  return result;
}

/** 当 AI 不可用时的降级日报（适配 5 维度新结构） */
export function generateFallbackReport(input: DayAnalysisInput): DailyReport {
  const topApps = getTopApps(input.windowEvents);
  const topAppsText = topApps.slice(0, 3).map(a => `${a.name}(${a.minutes}分钟)`).join('、');

  const semInter = input.semanticInterruption;
  const commQ = input.communicationQuality;
  const ats = input.agentTaskSummary;

  const semCount = semInter?.semanticInterruptions ?? input.flowInterruptions;
  const fragIndex = semInter?.fragmentationIndex ?? 0;

  let narrative = `今天你共工作了 ${input.totalWorkMinutes} 分钟，其中深度工作 ${input.deepWorkMinutes} 分钟。主要使用了 ${topAppsText}。最长心流时段 ${input.longestFlowMinutes} 分钟，语义打断 ${semCount} 次（碎片指数 ${fragIndex.toFixed(3)}）。`;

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

  // D2：碎片化诊断（基于语义打断而非裸切换）
  if (semInter && semInter.fragmentationIndex >= 0.05) {
    suggestions.push(`今天碎片指数 ${semInter.fragmentationIndex.toFixed(3)}，超出健康线 0.05，建议在深度工作时段开启 IM 静默。`);
    diagnosis.push({
      problem: '注意力碎片化超线',
      evidence: `语义打断 ${semInter.semanticInterruptions} 次，平均恢复 ${semInter.avgRecoveryMinutes} 分钟，碎片指数 ${semInter.fragmentationIndex.toFixed(3)}`,
      impact: `估计损失 ${semInter.semanticInterruptions * semInter.avgRecoveryMinutes} 分钟有效时间`,
    });
    structuredSuggestions.push({
      action: '深度工作时段开启 IM 静默模式（钉钉/微信免打扰）',
      reason: `碎片指数 ${semInter.fragmentationIndex.toFixed(3)} > 健康线 0.05`,
      expectedEffect: `预计减少约 ${Math.round(semInter.semanticInterruptions * 0.6)} 次语义打断`,
      verificationCondition: '碎片指数<0.05',
    });
  }

  // D1：深度工作占比诊断
  const deepRatio = input.totalWorkMinutes > 0 ? input.deepWorkMinutes / input.totalWorkMinutes : 0;
  if (deepRatio < 0.4 && input.totalWorkMinutes > 0) {
    suggestions.push('深度工作占比偏低，建议每天安排固定的 2 小时无干扰工作时段。');
    diagnosis.push({
      problem: '深度产出占比偏低',
      evidence: `深度工作 ${input.deepWorkMinutes} 分钟，仅占总工作时长的 ${Math.round(deepRatio * 100)}%`,
      impact: '浅层工作消耗大量时间但产出有限',
    });
    structuredSuggestions.push({
      action: '安排每日固定 2 小时无干扰深度工作时段',
      reason: `当前深度工作占比 ${Math.round(deepRatio * 100)}% < 40% 健康线`,
      expectedEffect: '预计深度工作占比提升至 50% 以上',
      verificationCondition: '深度工作占比>=40%',
    });
  }

  // D5：娱乐浏览
  if (input.browsingSummary && input.browsingSummary.entertainmentMinutes > 30) {
    suggestions.push(`今天娱乐浏览约 ${input.browsingSummary.entertainmentMinutes} 分钟，建议控制在 20 分钟以内。`);
    structuredSuggestions.push({
      action: '将娱乐浏览控制在 20 分钟以内',
      reason: `今天娱乐浏览 ${input.browsingSummary.entertainmentMinutes} 分钟，超出合理范围`,
      expectedEffect: `预计回收 ${input.browsingSummary.entertainmentMinutes - 20} 分钟有效工作时间`,
      verificationCondition: '娱乐浏览<=20分钟',
    });
  }

  const workTimeline = buildFallbackTimeline(input);
  const dimensionScores = buildFallbackDimensionScores(input);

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
    dimensionScores,
    periodAnalyses: input.periodAnalyses,
  };
}

/** 降级模式下的 5 维度评分（基于规则估算） */
function buildFallbackDimensionScores(input: DayAnalysisInput): DailyReport['dimensionScores'] {
  function score(value: number): number {
    return Math.max(1, Math.min(10, Math.round(value)));
  }

  const deepRatio = input.totalWorkMinutes > 0 ? input.deepWorkMinutes / input.totalWorkMinutes : 0;
  const deepScore = deepRatio >= 0.5 ? 9 : deepRatio >= 0.4 ? 7 : deepRatio >= 0.3 ? 6 : 4;

  const semInter = input.semanticInterruption;
  const fragIndex = semInter?.fragmentationIndex ?? 0;
  const attentionScore = fragIndex <= 0.03 ? 9 : fragIndex <= 0.05 ? 7 : fragIndex <= 0.08 ? 5 : 3;

  const ats = input.agentTaskSummary;
  let aiScore = 6;
  if (ats && (ats.completedToday + ats.failedToday) > 0) {
    const rate = ats.completedToday / (ats.completedToday + ats.failedToday);
    aiScore = rate >= 0.85 ? 9 : rate >= 0.7 ? 7 : rate >= 0.5 ? 5 : 3;
  }

  const paceScore = input.totalWorkMinutes <= 600 ? 7 : 5;

  const commQ = input.communicationQuality;
  let commScore = 6;
  if (commQ && commQ.communicationMinutes > 0) {
    commScore = commQ.communicationEfficiency >= 0.7 ? 8 : commQ.communicationEfficiency >= 0.4 ? 6 : 4;
  }

  return {
    deepProductivity: { score: score(deepScore), trend: '→', detail: `深度工作占比 ${Math.round(deepRatio * 100)}%` },
    attentionHealth: { score: score(attentionScore), trend: '→', detail: `碎片指数 ${fragIndex.toFixed(3)}` },
    aiCollabEfficiency: { score: score(aiScore), trend: '→', detail: ats ? `Agent 任务 ${ats.totalTasks} 个` : 'AI 协作数据不足' },
    workPace: { score: score(paceScore), trend: '→', detail: `总工作 ${input.totalWorkMinutes} 分钟` },
    communicationQuality: { score: score(commScore), trend: '→', detail: commQ ? `沟通 ${commQ.communicationMinutes} 分钟，主题明确率 ${Math.round(commQ.communicationEfficiency * 100)}%` : '无沟通数据' },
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
  if (process.env.FRIDAY_FLOW_MIGRATED !== 'false') {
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

    const response = await withTimeout(
      client.chat.completions.create({
        model: 'qwen3.6-flash',
        messages: [
          { role: 'system', content: FLOW_EVAL_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
        max_tokens: 400,
        temperature: 0.3,
        extra_body: { enable_thinking: false },
      } as any),
      45000,
      'evaluateFlowState',
    );
    if (!response) {
      return buildFallbackEvalResult(context);
    }

    const content = response.choices[0]?.message?.content || '';
    return parseFlowEvalResponse(content, context);
  } catch (error) {
    console.error('[AIService] Flow evaluation failed:', error);
    return buildFallbackEvalResult(context);
  }
}

// ── friday 迁移路径（P1-T1/T2，灰度默认关）──
// FRIDAY_INFERENCE_URL 默认 http://localhost:8090；friday 不可达/失败 → 返回 null，调用方走规则降级。
// 每次调用时读取 env，避免模块加载时缓存（与 cat-advisor.ts / report-scheduler.ts 行为一致）。
function getFridayInferenceUrl(): string {
  return process.env.FRIDAY_INFERENCE_URL || 'http://localhost:8090';
}

/** 心流评估 → friday C4 /api/inference/flow-evaluate（migration-plan §3） */
async function callFridayFlowEval(context: FlowEvalContext): Promise<FlowEvalResult | null> {
  try {
    const res = await fetch(`${getFridayInferenceUrl()}/api/inference/flow-evaluate`, {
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
    const res = await fetch(`${getFridayInferenceUrl()}/api/inference/classify-tasks`, {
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
  if (process.env.FRIDAY_CLASSIFY_MIGRATED !== 'false') {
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

    const response = await withTimeout(
      client.chat.completions.create({
        model: 'qwen3.7-plus',
        messages: [
          { role: 'system', content: TASK_CLASSIFY_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: 800,
        temperature: 0.3,
      }),
      20000,
      'classifyAgentTasks',
    );
    if (!response) return buildFallbackClassification(taskSummaries);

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
