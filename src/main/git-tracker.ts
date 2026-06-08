import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { GitSnapshot } from '../shared/types';
import { insertGitSnapshot } from './database';

const execFileAsync = promisify(execFile);
const SCAN_INTERVAL_MS = 60 * 1000; // 每 1 分钟扫描

/**
 * Git 活动追踪器
 * 定期扫描用户常用项目目录的 Git 状态
 */
export class GitTracker extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private trackedProjects: Set<string> = new Set();
  private lastCommitHashes: Map<string, string> = new Map();

  start(): void {
    this.discoverProjectsInCommonDirs();
    this.timer = setInterval(() => this.scanAll(), SCAN_INTERVAL_MS);
    console.log(`[GitTracker] Started, tracking ${this.trackedProjects.size} projects`);
  }

  /** 启动时主动扫描常见开发目录，自动发现 Git 项目 */
  private discoverProjectsInCommonDirs(): void {
    const homeDir = os.homedir();
    const commonDirs = [
      path.join(homeDir, 'IdeaProjects'),
      path.join(homeDir, 'Projects'),
      path.join(homeDir, 'Developer'),
      path.join(homeDir, 'workspace'),
      path.join(homeDir, 'code'),
    ];

    for (const parentDir of commonDirs) {
      if (!fs.existsSync(parentDir)) continue;
      try {
        const entries = fs.readdirSync(parentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const projectPath = path.join(parentDir, entry.name);
          const gitRoot = this.findGitRoot(projectPath);
          if (gitRoot && !this.trackedProjects.has(gitRoot)) {
            this.trackedProjects.add(gitRoot);
            console.log(`[GitTracker] Auto-discovered: ${gitRoot}`);
          }
        }
      } catch { /* 目录不可读则跳过 */ }
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * 当检测到窗口标题包含路径信息时调用（由 Collector 注入）
   * 从标题中提取可能的项目路径，找到其 Git 根目录后加入追踪
   */
  addFromWindowTitle(windowTitle: string, bundleId: string): void {
    const candidatePaths = this.extractPathsFromTitle(windowTitle, bundleId);
    for (const candidatePath of candidatePaths) {
      const gitRoot = this.findGitRoot(candidatePath);
      if (gitRoot && !this.trackedProjects.has(gitRoot)) {
        this.trackedProjects.add(gitRoot);
        console.log(`[GitTracker] Discovered from window title: ${gitRoot}`);
      }
    }
  }

  /** 从窗口标题中提取可能的文件/目录路径 */
  private extractPathsFromTitle(title: string, bundleId: string): string[] {
    const paths: string[] = [];
    const homeDir = os.homedir();

    // IDE 标题格式：
    // IntelliJ: "ClassName.java – module-name [project-path]"
    // VS Code: "filename — project-name"
    // Xcode: "project.xcodeproj — ..."
    // Terminal: "user@host: /path/to/dir"

    // 匹配 绝对路径 如 /Users/xxx/...
    const absolutePathMatches = title.match(/\/[\w./\-@]+/g) || [];
    for (const match of absolutePathMatches) {
      if (match.length > 5 && fs.existsSync(match)) {
        paths.push(match);
      }
    }

    // 匹配 ~/path 格式
    const tildeMatches = title.match(/~\/[\w./\-@]+/g) || [];
    for (const match of tildeMatches) {
      const resolved = match.replace('~', homeDir);
      if (fs.existsSync(resolved)) {
        paths.push(resolved);
      }
    }

    // IntelliJ 格式：标题中 [xxx] 里的路径
    const bracketMatch = title.match(/\[([^\]]+)\]/);
    if (bracketMatch) {
      const candidate = bracketMatch[1];
      if (candidate.startsWith('/') && fs.existsSync(candidate)) {
        paths.push(candidate);
      } else if (candidate.startsWith('~')) {
        const resolved = candidate.replace('~', homeDir);
        if (fs.existsSync(resolved)) {
          paths.push(resolved);
        }
      }
    }

    // VS Code 格式："filename — project-name"，尝试在常见位置找这个项目
    if (bundleId === 'com.microsoft.VSCode') {
      const dashMatch = title.match(/—\s*(.+?)(?:\s*\[|$)/);
      if (dashMatch) {
        const projectName = dashMatch[1].trim();
        for (const parentDir of [homeDir + '/IdeaProjects', homeDir + '/Projects', homeDir + '/Developer', homeDir + '/workspace', homeDir + '/code']) {
          const fullPath = path.join(parentDir, projectName);
          if (fs.existsSync(fullPath)) {
            paths.push(fullPath);
            break;
          }
        }
      }
    }

    return paths;
  }

  /** 从文件路径向上查找 Git 根目录 */
  private findGitRoot(filePath: string): string | null {
    let current = fs.statSync(filePath).isDirectory() ? filePath : path.dirname(filePath);
    const root = path.parse(current).root;

    while (current !== root) {
      if (fs.existsSync(path.join(current, '.git'))) {
        return current;
      }
      current = path.dirname(current);
    }
    return null;
  }

  private async scanAll(): Promise<void> {
    for (const projectPath of this.trackedProjects) {
      try {
        await this.scanProject(projectPath);
      } catch { /* 单个项目失败不影响其他项目 */ }
    }
  }

  private async scanProject(projectPath: string): Promise<void> {
    const projectName = path.basename(projectPath);

    // 获取当前分支
    const currentBranch = await this.execGit(projectPath, ['branch', '--show-current']);
    if (!currentBranch) return;

    // 获取最近的 commit hash，如果没变化就跳过
    const latestHash = await this.execGit(projectPath, ['rev-parse', 'HEAD']);
    const lastKnownHash = this.lastCommitHashes.get(projectPath);

    // 获取未提交改动
    const diffStat = await this.execGit(projectPath, ['diff', '--stat', '--numstat']);
    const uncommittedChanges = this.parseDiffStat(diffStat);

    // 只在有新 commit 或有未提交改动时才记录
    const hasNewCommit = latestHash !== lastKnownHash;
    const hasUncommittedWork = uncommittedChanges.changedFiles > 0;

    if (!hasNewCommit && !hasUncommittedWork) return;

    if (hasNewCommit) {
      this.lastCommitHashes.set(projectPath, latestHash);
    }

    // 获取最近 5 条 commit
    const logOutput = await this.execGit(projectPath, [
      'log', '--oneline', '--numstat', '-5', '--format=%H|%s|%at',
    ]);
    const recentCommits = this.parseGitLog(logOutput);

    const snapshot: GitSnapshot = {
      timestamp: Date.now(),
      projectPath,
      projectName,
      currentBranch: currentBranch.trim(),
      recentCommits,
      uncommittedChanges,
    };

    insertGitSnapshot(snapshot);

    if (hasNewCommit && lastKnownHash) {
      this.emit('new_commit', snapshot);
    }

    if (uncommittedChanges.insertions + uncommittedChanges.deletions > 200) {
      this.emit('large_uncommitted', snapshot);
    }
  }

  private parseGitLog(output: string): GitSnapshot['recentCommits'] {
    if (!output.trim()) return [];

    const commits: GitSnapshot['recentCommits'] = [];
    let currentCommit: { hash: string; message: string; timestamp: number; insertions: number; deletions: number } | null = null;

    for (const line of output.split('\n')) {
      if (line.includes('|') && line.split('|').length >= 3) {
        if (currentCommit) commits.push(currentCommit);
        const parts = line.split('|');
        currentCommit = {
          hash: parts[0].substring(0, 8),
          message: parts[1],
          timestamp: parseInt(parts[2]) * 1000,
          insertions: 0,
          deletions: 0,
        };
      } else if (currentCommit && line.trim()) {
        const numStatMatch = line.match(/^(\d+)\s+(\d+)\s+/);
        if (numStatMatch) {
          currentCommit.insertions += parseInt(numStatMatch[1]);
          currentCommit.deletions += parseInt(numStatMatch[2]);
        }
      }
    }
    if (currentCommit) commits.push(currentCommit);
    return commits;
  }

  private parseDiffStat(output: string): GitSnapshot['uncommittedChanges'] {
    let changedFiles = 0;
    let insertions = 0;
    let deletions = 0;

    for (const line of output.split('\n')) {
      const match = line.match(/^(\d+)\s+(\d+)\s+/);
      if (match) {
        changedFiles++;
        insertions += parseInt(match[1]);
        deletions += parseInt(match[2]);
      }
    }

    return { changedFiles, insertions, deletions };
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
