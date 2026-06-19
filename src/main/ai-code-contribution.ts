import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** AI 协作痕迹的强信号：co-author 标记 / 生成器水印 */
const AI_COAUTHOR_PATTERNS = [
  /co-authored-by:\s*claude/i,
  /co-authored-by:\s*copilot/i,
  /co-authored-by:\s*cursor/i,
  /🤖 generated with/i,
  /generated with \[claude code\]/i,
];

/** commit message 中的 AI 协作关键词（弱信号，需配合上下文） */
const AI_MESSAGE_KEYWORDS = [
  /\bai[- ]?agent\b/i,
  /claude code/i,
  /copilot/i,
  /\bprompt\b/i,
];

/** 单个提交的 AI 贡献分析结果 */
export interface AiCommitAnalysis {
  hash: string;
  message: string;
  insertions: number;
  deletions: number;
  isAiAssisted: boolean;
  evidence: 'co_author' | 'message_keyword' | 'none';
}

/** 项目的 AI 代码贡献汇总 */
export interface AiContributionSummary {
  projectPath: string;
  branch: string;
  sinceDate: string;
  totalCommits: number;
  aiAssistedCommits: number;
  totalInsertions: number;
  aiInsertions: number;
  /** AI 代码占新增代码的比例（0~1） */
  aiAdoptionRatio: number;
  commits: AiCommitAnalysis[];
}

/**
 * AI 代码贡献分析器。
 * 解析 Git 提交历史中的 AI 协作痕迹（co-author 标记、commit 关键词），
 * 估算某段时间内一个项目采纳的 AI 生成代码量，
 * 可与外部 AI 代码采纳率统计（如 r2c code adoption）互为参照。
 */
export class AiCodeContributionAnalyzer {
  /** 分析指定项目近 N 天的 AI 代码贡献 */
  async analyze(projectPath: string, days = 7): Promise<AiContributionSummary> {
    const sinceDate = this.formatDate(days);
    const branch = await this.execGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const log = await this.execGit(projectPath, [
      'log',
      `--since=${sinceDate}`,
      '--numstat',
      '--format=@@%H|%s%n%b',
      '--no-merges',
    ]);

    const commits = this.parseLog(log);
    const totalInsertions = commits.reduce((s, c) => s + c.insertions, 0);
    const aiInsertions = commits
      .filter((c) => c.isAiAssisted)
      .reduce((s, c) => s + c.insertions, 0);

    return {
      projectPath,
      branch: branch.trim(),
      sinceDate,
      totalCommits: commits.length,
      aiAssistedCommits: commits.filter((c) => c.isAiAssisted).length,
      totalInsertions,
      aiInsertions,
      aiAdoptionRatio: totalInsertions > 0 ? aiInsertions / totalInsertions : 0,
      commits,
    };
  }

  /** 解析 git log 输出，识别每个提交的 AI 痕迹 */
  private parseLog(raw: string): AiCommitAnalysis[] {
    const commits: AiCommitAnalysis[] = [];
    for (const block of raw.split(/^@@/m)) {
      if (!block.trim()) continue;
      const lines = block.split('\n');
      const parts = (lines[0] || '').split('|');
      if (parts.length < 2) continue;

      const hash = parts[0].trim().substring(0, 8);
      const message = (parts[1] || '').trim();
      const fullText = `${message}\n${lines.slice(1).join('\n')}`;

      let insertions = 0;
      let deletions = 0;
      for (const line of lines) {
        const m = line.match(/^(\d+)\s+(\d+)\s+/);
        if (m) {
          insertions += parseInt(m[1], 10);
          deletions += parseInt(m[2], 10);
        }
      }

      let evidence: AiCommitAnalysis['evidence'] = 'none';
      if (AI_COAUTHOR_PATTERNS.some((re) => re.test(fullText))) {
        evidence = 'co_author';
      } else if (AI_MESSAGE_KEYWORDS.some((re) => re.test(message))) {
        evidence = 'message_keyword';
      }

      commits.push({ hash, message, insertions, deletions, isAiAssisted: evidence !== 'none', evidence });
    }
    return commits;
  }

  /** 计算 N 天前的日期（YYYY-MM-DD） */
  private formatDate(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d.toISOString().slice(0, 10);
  }

  private async execGit(cwd: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        timeout: 5000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      return stdout;
    } catch {
      return '';
    }
  }
}

/** 便捷入口：打印某项目的 AI 代码贡献概览 */
export async function reportAiContribution(projectPath: string, days = 7): Promise<AiContributionSummary> {
  const summary = await new AiCodeContributionAnalyzer().analyze(projectPath, days);
  const pct = (summary.aiAdoptionRatio * 100).toFixed(1);
  console.log(`[AiContribution] ${summary.projectPath} (${summary.branch}, since ${summary.sinceDate})`);
  console.log(`  commits: ${summary.aiAssistedCommits}/${summary.totalCommits} AI-assisted`);
  console.log(`  AI code adoption: ${pct}% (${summary.aiInsertions}/${summary.totalInsertions} insertions)`);
  for (const c of summary.commits.filter((x) => x.isAiAssisted)) {
    console.log(`    [AI] ${c.hash} (${c.evidence}) ${c.message}`);
  }
  return summary;
}
