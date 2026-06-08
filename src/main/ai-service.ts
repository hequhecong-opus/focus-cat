import OpenAI from 'openai';
import * as keytar from 'keytar';
import { DailyReport, WorkModeStats } from '../shared/types';

const KEYCHAIN_SERVICE = 'focus-cat';
const KEYCHAIN_ACCOUNT = 'qwen-api-key';

/** 获取存储的 API Key */
export async function getApiKey(): Promise<string | null> {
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
          content: '你是"专注喵"，一只住在 Mac 里的 AI 猫咪助手。你负责帮用户分析每天的工作效率，用温暖、鼓励的语气生成工作日报。你的语言风格亲切可爱，偶尔加入"喵"，但不会过度卖萌。请用中文回答。'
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

  prompt += `\n\n---\n\n请输出 JSON 格式：
{
  "narrative": "今日叙事（250字左右，基于所有数据描述用户工作全貌，包括做了哪些项目、具体产出、浏览行为等，像在讲故事）",
  "suggestions": ["建议1（具体可执行，基于数据，包含量化预期）", "建议2", "建议3"]
}

要求：
1. narrative 要尽量利用所有维度的数据，提到具体项目名、网站、时长、代码产出等
2. suggestions 要具体可执行，每条包含预期效果的量化估计
3. 语气温暖鼓励，偶尔加"喵"`;

  return prompt;
}

function parseAiReportResponse(content: string, input: DayAnalysisInput): DailyReport {
  try {
    // 尝试从 markdown 代码块中提取 JSON
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/) || content.match(/\{[\s\S]*\}/);
    const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : content;
    const parsed = JSON.parse(jsonStr.trim());

    return {
      date: input.date,
      narrative: parsed.narrative || '今日数据已收集，AI 分析暂时不可用。',
      modeStats: input.modeStats,
      suggestions: parsed.suggestions || [],
      totalWorkMinutes: input.totalWorkMinutes,
      deepWorkMinutes: input.deepWorkMinutes,
      longestFlowMinutes: input.longestFlowMinutes,
      flowInterruptions: input.flowInterruptions,
    };
  } catch {
    return generateFallbackReport(input);
  }
}

/** 当 AI 不可用时的降级日报 */
function generateFallbackReport(input: DayAnalysisInput): DailyReport {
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
  if (input.flowInterruptions > 3) {
    suggestions.push(`今天心流被打断了 ${input.flowInterruptions} 次，建议在深度工作时段开启 IM 静默模式。`);
  } else {
    suggestions.push('今天的专注度不错，继续保持！');
  }
  if (input.deepWorkMinutes < input.totalWorkMinutes * 0.4) {
    suggestions.push('深度工作占比偏低，建议每天安排固定的 2 小时无干扰工作时段。');
  }
  if (input.browsingSummary && input.browsingSummary.entertainmentMinutes > 30) {
    suggestions.push(`今天娱乐浏览约 ${input.browsingSummary.entertainmentMinutes} 分钟，建议控制在 20 分钟以内。`);
  }

  return {
    date: input.date,
    narrative,
    modeStats: input.modeStats,
    suggestions,
    totalWorkMinutes: input.totalWorkMinutes,
    deepWorkMinutes: input.deepWorkMinutes,
    longestFlowMinutes: input.longestFlowMinutes,
    flowInterruptions: input.flowInterruptions,
  };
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
