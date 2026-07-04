/** 窗口焦点事件 */
export interface WindowFocusEvent {
  timestamp: number;
  appName: string;
  windowTitle: string;
  bundleId: string;
}

/** 键盘节奏事件 */
export interface KeyboardRhythmEvent {
  timestamp: number;
  keyCount: number;
  intervalMs: number;
}

/** App 切换事件 */
export interface AppSwitchEvent {
  timestamp: number;
  fromApp: string;
  toApp: string;
  fromBundleId: string;
  toBundleId: string;
}

/** 鼠标行为事件（10 秒汇总） */
export interface MouseActivityEvent {
  timestamp: number;
  movePixels: number;
  moveCount: number;
  clickCount: number;
  scrollDeltaY: number;
}

/** 浏览器 URL 事件 */
export interface BrowserUrlEvent {
  timestamp: number;
  url: string;
  domain: string;
  browserApp: string;
  browserBundleId: string;
}

/** 系统状态事件（30 秒采集） */
export interface SystemStateEvent {
  timestamp: number;
  idleSeconds: number;
  screenCount: number;
  batteryLevel: number;
  isCharging: boolean;
  micInUse: boolean;
}

/** 锁屏/解锁事件 */
export interface ScreenLockEvent {
  timestamp: number;
  isLocked: boolean;
}

/** 剪贴板流向事件 */
export interface ClipboardFlowEvent {
  timestamp: number;
  sourceApp: string;
  sourceBundleId: string;
  contentType: 'text' | 'image' | 'file' | 'other';
  contentLength: number;
}

/** 截屏 VLM 理解结果 */
export interface ScreenshotInsight {
  timestamp: number;
  primaryActivity: 'coding' | 'ai_collab' | 'reading_docs' | 'browsing' | 'chatting' | 'meeting' | 'designing' | 'debugging' | 'idle' | 'entertainment' | 'unknown';
  activityDetail: string;
  projectName: string | null;
  contentCategory: WorkMode | 'entertainment' | 'unknown';
  browserContent: string | null;
  hasErrors: boolean;
  errorContext: string | null;
  isProductive: boolean;
  engagementLevel: 'high' | 'medium' | 'low';
  multitaskingLevel: 'single' | 'dual' | 'heavy';
  /** 下钻内容：根据活动类型提供的细粒度信息 */
  contentDrilldown: ContentDrilldown | null;
  /** v3 自由叙事：LLM 像写观察日记一样自由描述画面所见+推理+前因后果，不限字数（可能 200~600 字） */
  narrative?: string | null;
  /** v3 自由短语数组：LLM 自由抽取的关键信息，无 category 枚举、无字数限制，0~多条 */
  highlights?: string[];
}

/** 截屏内容下钻信息 */
export interface ContentDrilldown {
  /** 编码类：正在编辑的文件名、语言、正在实现的功能描述 */
  codingContext?: {
    fileName: string;
    language: string;
    taskDescription: string;
  };
  /** 聊天类：v3 自由叙述，字段全部 optional，LLM 能填多少填多少，不再限定取值集合 */
  chatContext?: {
    chatTarget: string;                    // 旧字段保留：对话对象/群名
    topic: string;                         // 旧字段保留：讨论主题
    // ↓↓↓ v3 新增（全部 optional，自由文本，无枚举约束）
    chatPlatform?: string;                 // 钉钉/微信/企微/Slack/飞书/Teams 等，自由填写
    chatType?: string;                     // 单聊/群聊/频道/未知，自由填写
    mentionedMe?: boolean | null;          // 是否 @我
    unreadHint?: string | null;            // 未读提示，自由文本
    latestMessageDigest?: string | null;   // 最新消息摘要，自由文本
    extra?: string | null;                 // LLM 想补的其他自由信息
  };
  /** 浏览类：页面标题、主要内容摘要 */
  browsingContext?: {
    pageTitle: string;
    contentSummary: string;
    isWorkRelated: boolean;
  };
  /** 会议类：会议主题、参会方 */
  meetingContext?: {
    meetingTitle: string;
    participants: string;
  };
  /** 文档类：文档标题、正在阅读/编写的内容 */
  docsContext?: {
    docTitle: string;
    contentSummary: string;
  };
  /** 调试类：错误类型、错误信息摘要 */
  debugContext?: {
    errorType: string;
    errorSummary: string;
  };
}

/** Git 活动快照 */
export interface GitSnapshot {
  timestamp: number;
  projectPath: string;
  projectName: string;
  currentBranch: string;
  recentCommits: Array<{
    hash: string;
    message: string;
    timestamp: number;
    insertions: number;
    deletions: number;
  }>;
  uncommittedChanges: {
    changedFiles: number;
    insertions: number;
    deletions: number;
  };
}

/** Helper 发送的统一消息格式 */
export interface HelperMessage {
  type: 'window_focus' | 'keyboard_rhythm' | 'app_switch' | 'mouse_activity' | 'browser_url' | 'system_state' | 'screen_lock' | 'clipboard_flow' | 'screenshot_ready' | 'screenshot_skipped';
  payload: WindowFocusEvent | KeyboardRhythmEvent | AppSwitchEvent | MouseActivityEvent | BrowserUrlEvent | SystemStateEvent | ScreenLockEvent | ClipboardFlowEvent | { timestamp: number; filePath: string; error?: string } | { timestamp: number; reason: string };
}

/** 工作模式分类 */
export type WorkMode =
  | 'deep_work'
  | 'shallow_work'
  | 'communication'
  | 'context_switch_tax'
  | 'low_efficiency';

/** 效率模式统计 */
export interface WorkModeStats {
  mode: WorkMode;
  durationMinutes: number;
  label: string;
}

/** 心流状态 */
export type FlowState = 'idle' | 'warming_up' | 'in_flow' | 'distracted' | 'recovering';

/** 心流状态变更事件 */
export interface FlowStateChange {
  previousState: FlowState;
  currentState: FlowState;
  timestamp: number;
  triggerReason: string;
  /** LLM 生成的心流描述，如"agent-dispatcher 项目的 LLM 心流判断功能开发" */
  flowDescription?: string;
}

/** LLM 心流评估的输入上下文 */
export interface FlowEvalContext {
  currentState: FlowState;
  stateDurationMinutes: number;
  /** 最近的应用切换序列 */
  recentSwitches: Array<{ timestamp: number; fromApp: string; toApp: string }>;
  /** 最新截屏分析结果 */
  latestInsight: ScreenshotInsight | null;
  /** 最近 N 次截屏分析摘要 */
  recentInsightSummaries: Array<{ time: string; activity: string; detail: string; project: string | null }>;
  /** 触发评估的原因（entering_flow / exiting_flow） */
  evaluationTrigger: 'entering_flow' | 'exiting_flow';
}

/** LLM 心流评估结果 */
export interface FlowEvalResult {
  isInFlow: boolean;
  confidence: 'high' | 'medium' | 'low';
  /** 心流描述，如"agent-dispatcher 前端开发" */
  flowDescription: string;
  /** LLM 判断理由 */
  reasoning: string;
}

/** 心流评估器接口 */
export interface FlowEvaluator {
  evaluate(context: FlowEvalContext): Promise<FlowEvalResult>;
}

// ===== AgentTask 监控 =====

/** AgentTask 索引表中的一条任务记录 */
export interface AgentTaskEntry {
  taskId: string;
  summary: string;
  startTime: string;
  endTime: string;
  status: string;
  retryCount: number;
  priority: string;
  agent: string;
  outputLink: string;
  taskFilePath: string;
}

/** AgentTask 最后一条 checkpoint */
export interface AgentTaskCheckpoint {
  timestamp: string;
  description: string;
  nextAction: string;
  state: string;
}

/** AgentTask 异常信息 */
export interface AgentTaskAnomaly {
  taskId: string;
  summary: string;
  type: 'stuck' | 'failed' | 'waiting_decision';
  detail: string;
  durationMinutes: number;
}

/** AgentTask 汇总（供日报和前端使用） */
export interface AgentTaskSummary {
  totalTasks: number;
  completedToday: number;
  failedToday: number;
  inProgress: number;
  waitingDecision: number;
  tasks: AgentTaskEntry[];
  anomalies: AgentTaskAnomaly[];
}

/** 项目维度的任务分组（LLM 智能归类） */
export interface ProjectTaskGroup {
  projectName: string;
  projectEmoji: string;
  taskCount: number;
  successCount: number;
  failedCount: number;
  avgDurationMinutes: number;
  taskIds: string[];
}

/** 单个任务的扩展详情 */
export interface AgentTaskDetail {
  taskId: string;
  projectName: string;
  durationMinutes: number;
  lastCheckpoint: AgentTaskCheckpoint | null;
}

/** AgentTask 分析结果（含 LLM 归类 + 统计） */
export interface AgentTaskAnalysis {
  summary: AgentTaskSummary;
  projectGroups: ProjectTaskGroup[];
  overallStats: {
    totalTasks: number;
    successRate: number;
    avgDurationMinutes: number;
    longestTaskMinutes: number;
    totalWorkMinutes: number;
  };
  taskDetails: AgentTaskDetail[];
}

/** LLM 任务归类结果（单条） */
export interface TaskClassification {
  taskSummary: string;
  projectName: string;
  projectEmoji: string;
}

/** 时间线分布 - 单个分布项（活动类型/项目/工作模式通用） */
export interface DistributionItem {
  /** 桶原始键（如 coding / agent-dispatcher / deep_work） */
  key: string;
  /** 中文展示标签 */
  label: string;
  /** 分钟数（= insight 条数，每条截屏≈1分钟） */
  minutes: number;
}

/** 时间线看板聚合数据（单次范围查询） */
export interface TimelineDistribution {
  /** 活动类型分布（primary_activity） */
  activityDistribution: DistributionItem[];
  /** 项目分布（project_name，空 → '其他'） */
  projectDistribution: DistributionItem[];
  /** 工作模式分布（content_category） */
  workModeDistribution: DistributionItem[];
  /** 小时直方图：长度 24，下标=小时，值=该小时 insight 条数≈分钟 */
  hourlyHistogram: number[];
  /** 每日直方图：范围内每个有数据的日子 */
  dailyHistogram: Array<{ date: string; minutes: number }>;
  /** 汇总 */
  totals: { insightCount: number; minutes: number };
}

// ===== 天级别（每日产能饱和度） =====

/** 每日饱和线（分钟）：8 小时 */
export const DAILY_SATURATION_MINUTES = 480;

/** 单个任务在某天的时长贡献（跨日任务拆分后的切片） */
export interface DailyTaskContribution {
  taskId: string;
  summary: string;
  /** 归属项目（来自 LLM 归类） */
  projectName: string;
  /** 项目 emoji */
  projectEmoji: string;
  /** 该任务在此天贡献的分钟数 */
  minutesOnThisDay: number;
  /** 任务最终状态 */
  status: string;
  /** 执行 Agent */
  agent: string;
  /** 该任务的整体时长（不含拆分） */
  totalDurationMinutes: number;
  /** 任务整体起止（用于排序/展示） */
  startTime: string;
  endTime: string;
}

/** 某一天的 AgentTask 运行汇总 */
export interface DailyTaskSummary {
  /** YYYY-MM-DD */
  date: string;
  /** 当天所有任务运行总时长（含跨日拆分） */
  totalMinutes: number;
  /** 当天涉及的任务数 */
  taskCount: number;
  /** 当天完成的任务数（运行成功+部分成功，按结束日期归属） */
  completedCount: number;
  /** 当天失败的任务数 */
  failedCount: number;
  /** 当天仍在运行的任务数 */
  inProgressCount: number;
  /** totalMinutes / 480，0~N，可 > 1 表示超出饱和线 */
  saturationRatio: number;
  /** 当天各任务的时长明细 */
  taskContributions: DailyTaskContribution[];
}

/** 天级别分析结果 */
export interface DailyTaskAnalysis {
  /** 日期范围内的每日汇总，按日期倒序 */
  dailySummaries: DailyTaskSummary[];
  /** 整体统计 */
  overallStats: {
    totalDays: number;
    totalWorkMinutes: number;
    avgDailyMinutes: number;
    /** 达到 8h 饱和线的天数 */
    saturatedDays: number;
    longestDayMinutes: number;
  };
}

/** 日报 - 工作流水线条目 */
export interface WorkTimelineEntry {
  timeRange: string;
  activity: string;
  category: 'deep_work' | 'communication' | 'browsing' | 'break' | 'other';
}

/** 日报 - 问题诊断 */
export interface DiagnosisItem {
  problem: string;
  evidence: string;
  impact: string;
}

/** 日报 - 提效建议 */
export interface SuggestionItem {
  action: string;
  reason: string;
  expectedEffect: string;
  /** 可量化验证条件，次日日报自动校验落实情况（如"碎片指数<0.05"、"深度工作占比>40%"） */
  verificationCondition?: string;
}

/** 维度评分（5 维度评价体系，每个维度独立打分） */
export interface DimensionScore {
  /** 1-10 分 */
  score: number;
  /** 趋势箭头 */
  trend: '↑' | '↓' | '→';
  /** 一句话说明该维度的评分依据 */
  detail: string;
}

/** 时段预分析结果（Stage 1 flash 输出，每 2 小时一段） */
export interface PeriodPreAnalysis {
  /** 时段标签，如 "上午前半 (09:00-11:00)" */
  periodLabel: string;
  /** 该时段 2-3 句话概括 */
  periodSummary: string;
  /** 主要活动列表 */
  keyActivities: string[];
  /** 心流质量 */
  flowQuality: 'high' | 'medium' | 'low';
  /** 打断详情（语义打断的细粒度记录） */
  interruptionDetail: Array<{
    from: string;
    to: string;
    recoveryMinutes: number;
    reason: string;
  }>;
  /** 该时段主要项目 */
  projectFocus: string;
  /** 沟通质量 */
  communicationQuality: 'focused' | 'scattered' | 'idle';
  /** 该时段产出评分 1-10 */
  productivityScore: number;
}

/** 日报数据 */
export interface DailyReport {
  date: string;
  narrative: string;
  modeStats: WorkModeStats[];
  /** @deprecated 使用 structuredSuggestions 替代 */
  suggestions: string[];
  totalWorkMinutes: number;
  deepWorkMinutes: number;
  longestFlowMinutes: number;
  flowInterruptions: number;
  /** 结构化工作流水线 */
  workTimeline?: WorkTimelineEntry[];
  /** 问题诊断 */
  diagnosis?: DiagnosisItem[];
  /** 结构化提效建议 */
  structuredSuggestions?: SuggestionItem[];
  /** 5 维度评分（D1-D5，新增） */
  dimensionScores?: {
    deepProductivity: DimensionScore;
    attentionHealth: DimensionScore;
    aiCollabEfficiency: DimensionScore;
    workPace: DimensionScore;
    communicationQuality: DimensionScore;
  };
  /** 分时段预分析摘要（Stage 1 输出，新增） */
  periodAnalyses?: PeriodPreAnalysis[];
}

/** 猫咪提示 */
export interface CatAlert {
  level: 1 | 2 | 3 | 4;
  message: string;
  emoji: string;
  timestamp: number;
  /**
   * 通知分类（可选）。
   * - 缺省：按 level 自动分类（见 shared/notification-spec.ts 的 classifyCatAlert）
   * - 'normal' / 'spirit'：显式 override，强制走对应通知路径
   * 引用 notification-spec 中的 NotificationCategory 类型需避免循环依赖，故此处用联合字面量。
   */
  category?: 'normal' | 'spirit';
}

/** Friday 通知历史记录（friday_notifications 表行 → TS，主进程/渲染进程共享） */
export interface NotificationRecord {
  id: number;
  ext_id: string | null;
  received_at: number;
  level: number;
  title: string | null;
  body: string;
  emoji: string;
  channel: 'normal' | 'spirit';
  source: string;
  read_at: number | null;
  ttl_ms: number | null;
  display_count: number;
}

// ===== Friday 监控面板：六大维度快照（主/渲染共享类型） =====

export interface FridaySnapshotHealth {
  ok: boolean;
  pid: number | null;
  portListening: boolean;
  uptimeSec: number | null;
  uptimeText: string | null;
  lastLogAt: number | null;
  lastLogAgoSec: number | null;
  error?: string;
}

export interface FridaySkillItem {
  name: string;
  priority: number | null;
  triggerEvents: string[];
  cooldownSec: number | null;
  todayTriggerCount: number;
}

export interface FridaySnapshotSkill {
  ok: boolean;
  count: number;
  items: FridaySkillItem[];
  error?: string;
}

export interface FridaySnapshotNotifyItem {
  id: number;
  received_at: number;
  level: number;
  title: string | null;
  bodyPreview: string;
  channel: string;
}

export interface FridaySnapshotNotify {
  ok: boolean;
  todayTotal: number;
  byLevel: Record<string, number>;
  byChannel: Record<string, number>;
  recent: FridaySnapshotNotifyItem[];
  error?: string;
}

export interface FridaySnapshotMemory {
  ok: boolean;
  totalMB: number;
  activityLogTodayLines: number;
  activityLogTodayFile: string | null;
  historicalNotesCount: number;
  contextStoreItems: number;
  error?: string;
}

export interface FridaySnapshotPerf {
  ok: boolean;
  source: 'metrics-endpoint' | 'log-grep' | 'no-data';
  samples: number;
  p50Ms: number | null;
  p90Ms: number | null;
  successRate: number | null;
  note?: string;
  error?: string;
}

export interface FridaySnapshotErrorItem {
  timestamp: string | null;
  line: string;
}

export interface FridaySnapshotError {
  ok: boolean;
  recentErrorCount: number;
  windowLines: number;
  recent: FridaySnapshotErrorItem[];
  error?: string;
}

export interface FridayMonitorSnapshot {
  generatedAt: number;
  health: FridaySnapshotHealth;
  skill: FridaySnapshotSkill;
  notify: FridaySnapshotNotify;
  memory: FridaySnapshotMemory;
  perf: FridaySnapshotPerf;
  errors: FridaySnapshotError;
}

/**
 * 主题偏好：三档
 * - 'auto'：跟随系统外观（默认）
 * - 'light' / 'dark'：手动覆盖
 * 统一通过 Electron 主进程 `nativeTheme.themeSource` 写入，渲染端收到的依旧是布尔 isDark。
 */
export type ThemePreference = 'light' | 'dark' | 'auto';

/** 主题偏好持久化文件内容（写入 userData/theme-preference.json） */
export interface ThemePreferenceFile {
  preference: ThemePreference;
  savedAt: number;
}

/** 应用设置 */
export interface AppSettings {
  apiKey: string;
  screenshotEnabled: boolean;
  screenshotIntervalMinutes: number;
  dailyTokenLimit: number;
  launchAtLogin: boolean;
  advisorEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  /** 是否使用沉浸式 Overlay 提醒（Level 2+ 时弹出透明悬浮窗而非系统通知） */
  useOverlayNotification: boolean;
}

/** IM 应用的 bundleId 列表 */
export const IM_BUNDLE_IDS = [
  'com.alibaba.DingTalkMac',
  'com.tencent.xinWeChat',
  'com.apple.MobileSMS',
  'com.tencent.qq',
  'com.slack.Slack',
  'us.zoom.xos',
  'com.microsoft.teams2',
];

/** 深度工作应用的 bundleId 列表 */
export const DEEP_WORK_BUNDLE_IDS = [
  // IDE & 终端（传统编码）
  'com.microsoft.VSCode',
  'com.apple.dt.Xcode',
  'com.jetbrains.intellij',
  'com.sublimetext.4',
  'com.googlecode.iterm2',
  'com.apple.Terminal',
  'com.jetbrains.WebStorm',
  'com.jetbrains.pycharm',
  // AI Agent 编排工具（原生客户端）
  'com.qoder.work',
  'com.qoder.ide',
  'com.anthropic.claude',
  'com.openai.chat',
  'com.openai.chatgpt',
  'com.todesktop.230313mzl4w4u92', // Cursor
  'dev.warp.Warp-Stable',
  // 架构与设计工具（原生客户端）
  'com.electron.drawio',
  'com.figma.Desktop',
];

/** App 分类映射 */
export const APP_CATEGORY: Record<string, WorkMode> = {
  // IDE & 终端（传统编码）
  'com.microsoft.VSCode': 'deep_work',
  'com.apple.dt.Xcode': 'deep_work',
  'com.jetbrains.intellij': 'deep_work',
  'com.sublimetext.4': 'deep_work',
  'com.googlecode.iterm2': 'deep_work',
  'com.apple.Terminal': 'deep_work',
  'com.jetbrains.WebStorm': 'deep_work',
  'com.jetbrains.pycharm': 'deep_work',
  // AI Agent 编排工具
  'com.qoder.work': 'deep_work',
  'com.qoder.ide': 'deep_work',
  'com.anthropic.claude': 'deep_work',
  'com.openai.chat': 'deep_work',
  'com.openai.chatgpt': 'deep_work',
  'com.todesktop.230313mzl4w4u92': 'deep_work', // Cursor
  'dev.warp.Warp-Stable': 'deep_work',
  // 架构与设计工具
  'com.electron.drawio': 'deep_work',
  'com.figma.Desktop': 'deep_work',
  // 沟通协作
  'com.alibaba.DingTalkMac': 'communication',
  'com.tencent.xinWeChat': 'communication',
  'com.tencent.qq': 'communication',
  'com.slack.Slack': 'communication',
  'us.zoom.xos': 'communication',
  'com.microsoft.teams2': 'communication',
};

/** 浏览器 bundleId 列表 */
export const BROWSER_BUNDLE_IDS = [
  'com.google.Chrome',
  'com.apple.Safari',
  'company.thebrowser.Browser',
  'com.microsoft.edgemac',
  'org.mozilla.firefox',
  'com.brave.Browser',
];

/** 娱乐/非工作域名关键词 */
export const ENTERTAINMENT_DOMAINS = [
  'weibo.com', 'douyin.com', 'bilibili.com', 'zhihu.com',
  'youtube.com', 'twitter.com', 'x.com', 'reddit.com',
  'instagram.com', 'facebook.com', 'tiktok.com',
  'taobao.com', 'jd.com', 'pinduoduo.com', 'tmall.com',
  'douban.com', 'xiaohongshu.com', 'v2ex.com',
  'netflix.com', 'iqiyi.com', 'youku.com',
];

/** 工作相关域名关键词 */
export const WORK_DOMAINS = [
  'github.com', 'gitlab.com', 'stackoverflow.com',
  'developer.mozilla.org', 'docs.google.com', 'notion.so',
  'figma.com', 'confluence', 'jira', 'aone.alibaba-inc.com',
  'yuque.com', 'npmjs.com', 'docker.com',
  'aws.amazon.com', 'cloud.google.com', 'azure.microsoft.com',
];

/**
 * 深度工作域名列表
 * 浏览器中访问这些域名时，时间应归类为 deep_work 而非 shallow_work。
 * 覆盖场景：AI Agent 编排、Prompt 设计、代码 Review、架构决策。
 */
export const DEEP_WORK_DOMAINS = [
  // AI Agent 编排 & Prompt 设计
  'claude.ai', 'chat.openai.com', 'chatgpt.com',
  'qoder.com', 'app.qoder.com',
  'gemini.google.com', 'aistudio.google.com',
  'copilot.microsoft.com',
  'poe.com', 'perplexity.ai',
  // 代码 Review & 协作
  'github.com', 'gitlab.com',
  'code.alibaba-inc.com', 'codeup.aliyun.com',
  'bitbucket.org',
  // 架构决策 & 设计
  'figma.com', 'whimsical.com', 'miro.com',
  'excalidraw.com', 'draw.io', 'app.diagrams.net',
  'lucidchart.com', 'eraser.io',
  // 技术文档 & 知识管理
  'notion.so', 'yuque.com',
  'confluence', 'aone.alibaba-inc.com',
];

// ===== 周报/月报 =====

/** 5 维度周环比数据 */
export interface DimensionWeekComparison {
  dimension: string;
  dimensionLabel: string;
  thisWeekAvg: number;
  lastWeekAvg: number;
  /** 变化百分比（正数=提升，负数=下降） */
  changePercent: number;
  trend: 'improved' | 'declined' | 'stable';
}

/** 周报数据 */
export interface WeeklyReport {
  /** 周标识，如 "2026-W24" */
  weekId: string;
  /** 周起止日期 */
  startDate: string;
  endDate: string;
  /** 本周总工作时长（分钟） */
  totalWorkMinutes: number;
  /** 本周总深度工作（分钟） */
  totalDeepWorkMinutes: number;
  /** 5 维度周平均分（雷达图数据） */
  dimensionAverages: {
    deepProductivity: number;
    attentionHealth: number;
    aiCollabEfficiency: number;
    workPace: number;
    communicationQuality: number;
  };
  /** 5 维度周环比 */
  weekOverWeek: DimensionWeekComparison[];
  /** 本周亮点（从日报中提炼） */
  highlights: string[];
  /** 本周改进机会 */
  improvements: string[];
  /** 包含的日报日期 */
  dailyReportDates: string[];
}

/** 月报数据 */
export interface MonthlyReport {
  /** 月份标识，如 "2026-06" */
  monthId: string;
  /** 月度总工作时长 */
  totalWorkMinutes: number;
  /** 月度总深度工作 */
  totalDeepWorkMinutes: number;
  /** 5 维度月平均分 */
  dimensionAverages: {
    deepProductivity: number;
    attentionHealth: number;
    aiCollabEfficiency: number;
    workPace: number;
    communicationQuality: number;
  };
  /** 各周的 5 维度走势（供趋势图使用） */
  weeklyTrend: Array<{
    weekId: string;
    scores: {
      deepProductivity: number;
      attentionHealth: number;
      aiCollabEfficiency: number;
      workPace: number;
      communicationQuality: number;
    };
  }>;
  /** 月度里程碑 */
  milestones: string[];
  /** 包含的周数 */
  weekCount: number;
}

// ============================================================
// AgentTask 今日抽屉行（notch hover 抽屉 IPC `agentTask:listToday` 返回）
// 仅暴露 4 个核心字段，完整 10 列见 agent-task-monitor.AgentTaskEntry
// ============================================================
export interface AgentTaskTodayRow {
  taskId: string;
  summary: string;
  status: string;
  priority: string;
  /** 形如 `[name](./xxx.md)` 整段，供 UI 自行解析或外链使用 */
  taskFileLink: string;
}
