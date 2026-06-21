/**
 * 专注节奏分析器
 * 聚合一段时间内的专注会话记录，输出心流峰值时段、碎片化程度与节奏建议。
 * 纯计算模块（无副作用、无 IO），便于单测与在日报/周报中复用。
 */

/** 单次专注会话的归一化记录 */
export interface FocusSessionRecord {
  /** 会话开始时间戳（毫秒） */
  startedAt: number;
  /** 会话结束时间戳（毫秒）；进行中的会话取当前时间 */
  endedAt: number;
  /** 是否进入过心流状态 */
  flowReached: boolean;
  /** 心流持续时长（分钟） */
  flowMinutes: number;
  /** 会话内中断次数 */
  interruptions: number;
  /** 当日目标（可选，用于亮点归因） */
  goal?: string;
}

/** 按小时聚合的节奏桶 */
export interface RhythmBucket {
  hour: number;
  sessionCount: number;
  totalMinutes: number;
  flowMinutes: number;
  interruptions: number;
}

/** 节奏分析结果 */
export interface RhythmAnalysis {
  /** 心流时长最长的小时（0-23） */
  peakHour: number;
  peakFlowMinutes: number;
  totalSessions: number;
  totalMinutes: number;
  totalFlowMinutes: number;
  totalInterruptions: number;
  /** 平均每会话中断次数（保留一位小数） */
  avgInterruptionsPerSession: number;
  /** 心流占比 = 心流时长 / 总专注时长，钳到 [0,1] */
  flowRatio: number;
  buckets: RhythmBucket[];
  suggestion: string;
}

/** 将时间戳归一化到所在小时（0-23） */
function hourOf(ts: number): number {
  return new Date(ts).getHours();
}

/** 单会话时长（分钟），钳到非负 */
function sessionMinutes(r: FocusSessionRecord): number {
  return Math.max(0, Math.round((r.endedAt - r.startedAt) / 60000));
}

/** 按开始小时分桶聚合会话 */
export function bucketByHour(records: FocusSessionRecord[]): RhythmBucket[] {
  const map = new Map<number, RhythmBucket>();
  for (const r of records) {
    const h = hourOf(r.startedAt);
    const minutes = sessionMinutes(r);
    const bucket = map.get(h);
    if (bucket) {
      bucket.sessionCount += 1;
      bucket.totalMinutes += minutes;
      bucket.flowMinutes += r.flowMinutes;
      bucket.interruptions += r.interruptions;
    } else {
      map.set(h, {
        hour: h,
        sessionCount: 1,
        totalMinutes: minutes,
        flowMinutes: r.flowMinutes,
        interruptions: r.interruptions,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.hour - b.hour);
}

/** 心流占比，钳到 [0,1]，总时长为 0 时返回 0 */
function flowRatioOf(totalFlow: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(1, totalFlow / total);
}

/** 根据节奏特征生成一句可读建议 */
function suggest(peakHour: number, flowRatio: number, avgInterrupt: number): string {
  const peakLabel = `${peakHour.toString().padStart(2, '0')}:00`;
  if (flowRatio >= 0.6) {
    return `心流占比 ${(flowRatio * 100).toFixed(0)}%，节奏优秀，建议在 ${peakLabel} 前后安排核心任务`;
  }
  if (avgInterrupt > 2) {
    return `平均每会话中断 ${avgInterrupt.toFixed(1)} 次，建议关闭通知、延长单次专注时长`;
  }
  if (flowRatio < 0.3) {
    return `心流占比偏低（${(flowRatio * 100).toFixed(0)}%），先用 25 分钟番茄钟热身再进入长会话`;
  }
  return `节奏平稳，峰值时段 ${peakLabel}，据此排期高认知任务`;
}

/** 主分析入口：聚合会话记录，输出节奏画像 */
export function analyzeRhythm(records: FocusSessionRecord[]): RhythmAnalysis {
  const buckets = bucketByHour(records);
  let totalMinutes = 0;
  let totalFlowMinutes = 0;
  let totalInterruptions = 0;
  let peakHour = 0;
  let peakFlowMinutes = 0;

  for (const b of buckets) {
    totalMinutes += b.totalMinutes;
    totalFlowMinutes += b.flowMinutes;
    totalInterruptions += b.interruptions;
    if (b.flowMinutes > peakFlowMinutes) {
      peakFlowMinutes = b.flowMinutes;
      peakHour = b.hour;
    }
  }

  const flowRatio = flowRatioOf(totalFlowMinutes, totalMinutes);
  const avgInterruptions = records.length > 0 ? totalInterruptions / records.length : 0;

  return {
    peakHour,
    peakFlowMinutes,
    totalSessions: records.length,
    totalMinutes,
    totalFlowMinutes,
    totalInterruptions,
    avgInterruptionsPerSession: Math.round(avgInterruptions * 10) / 10,
    flowRatio,
    buckets,
    suggestion: suggest(peakHour, flowRatio, avgInterruptions),
  };
}

/** 找出心流最深的单次会话（用于日报亮点） */
export function bestFlowSession(records: FocusSessionRecord[]): FocusSessionRecord | null {
  let best: FocusSessionRecord | null = null;
  for (const r of records) {
    if (best === null || r.flowMinutes > best.flowMinutes) {
      best = r;
    }
  }
  return best;
}

/** 碎片化率：短于阈值（默认 10 分钟）的会话占比，衡量专注连续性 */
export function fragmentationRate(records: FocusSessionRecord[], thresholdMinutes = 10): number {
  if (records.length === 0) return 0;
  const fragmented = records.filter((r) => sessionMinutes(r) < thresholdMinutes).length;
  return fragmented / records.length;
}
