#!/usr/bin/env node
/**
 * 启动专注喵前确保 friday (opencode-friday) HTTP 服务已在 :8090 监听。
 * 已监听 → 跳过；未监听 → 在后台拉起 `bun run packages/opencode/src/friday/start.ts`，
 * 等待 ≤ 15s 出现 LISTEN 后返回。所有 friday 日志落到 /tmp/friday.log。
 *
 * 设计权衡：
 * - 不阻塞 Electron 启动太久，超时即继续（friday 内部还会重试连接）。
 * - 用 detached + unref，让 friday 进程独立于 npm，关掉专注喵后 friday 还在跑，
 *   下次启动直接复用。如需停 friday：lsof -iTCP:8090 -sTCP:LISTEN -t | xargs kill。
 * - FRIDAY_REPO 可由环境变量覆盖；默认 ~/IdeaProjects/opencode-friday。
 * - FRIDAY_PORT 与下游 FRIDAY_INFERENCE_URL 通过环境变量保持一致，未设置时都用 8090。
 */
const { spawn, execSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');

const PORT = parseInt(process.env.FRIDAY_PORT || '8090', 10);
const REPO = process.env.FRIDAY_REPO || path.join(os.homedir(), 'IdeaProjects/opencode-friday');
const LOG_PATH = '/tmp/friday.log';
const WAIT_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 500;

function isPortListening(port) {
  return new Promise(resolve => {
    const sock = net.createConnection({ port, host: '127.0.0.1' });
    const done = result => {
      sock.destroy();
      resolve(result);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    setTimeout(() => done(false), 800);
  });
}

async function waitForListening(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortListening(port)) return true;
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  return false;
}

async function main() {
  if (await isPortListening(PORT)) {
    console.log(`[ensure-friday] :${PORT} already listening, skip`);
    return;
  }

  if (!fs.existsSync(REPO)) {
    console.warn(`[ensure-friday] WARN: friday repo not found at ${REPO}; skip auto-start.`);
    console.warn(`[ensure-friday]       set FRIDAY_REPO env to override or start it manually.`);
    return;
  }

  let bunPath;
  try {
    bunPath = execSync('command -v bun', { encoding: 'utf8' }).trim();
  } catch {
    console.warn('[ensure-friday] WARN: bun not in PATH; cannot auto-start friday.');
    return;
  }

  console.log(`[ensure-friday] starting friday via ${bunPath} (logs → ${LOG_PATH})...`);
  const out = fs.openSync(LOG_PATH, 'a');
  const child = spawn(bunPath, ['run', 'packages/opencode/src/friday/start.ts'], {
    cwd: REPO,
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, FRIDAY_PORT: String(PORT) },
  });
  child.unref();
  console.log(`[ensure-friday] friday pid=${child.pid}, waiting up to ${WAIT_TIMEOUT_MS}ms for :${PORT}...`);

  const ok = await waitForListening(PORT, WAIT_TIMEOUT_MS);
  if (ok) {
    console.log(`[ensure-friday] friday is up on :${PORT}`);
  } else {
    console.warn(`[ensure-friday] WARN: friday did not start within ${WAIT_TIMEOUT_MS}ms`);
    console.warn(`[ensure-friday]       tail ${LOG_PATH} for details; focus-cat 会继续启动，VLM 失败时降级为规则。`);
  }
}

main().catch(err => {
  console.error('[ensure-friday] unexpected error:', err);
  // 故意不退出非零：friday 起不来不应该阻塞专注喵自身。
});
