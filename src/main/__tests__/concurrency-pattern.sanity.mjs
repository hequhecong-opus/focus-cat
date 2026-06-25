// @ts-nocheck
/**
 * ScreenshotService 并发模式 sanity 验证脚本
 *
 * 项目无 jest/vitest，且任务边界禁止引入新依赖。
 * 此脚本用 Node 内置 assert 复刻 ScreenshotService 改造后用到的并发原语：
 *   - FIFO 队列 + MAX_QUEUE_LENGTH 上限（丢最旧）
 *   - 有界并发 + tryDispatch
 *   - in-order release barrier chain（按入队 timestamp 顺序 emit）
 *   - 单点 reduce 的 counter（无跨 await 读改写）
 *
 * 验证三条核心断言：
 *   T1 顺序正确性：让 ts2 的 VLM 先 resolve，断言 emit 顺序仍为 ts1 → ts2
 *   T2 counter 原子性：两次并发命中同 key，断言累加 = 2 而非 1
 *   T3 队列上限：灌 12 张，断言保留最新 10、丢最旧 2、产生 warn
 *
 * 跑法：node src/main/__tests__/concurrency-pattern.sanity.mjs
 * 任一断言失败进程 exit code != 0。
 */
import assert from 'node:assert/strict';

const MAX_VLM_CONCURRENCY = 3;
const MAX_QUEUE_LENGTH = 10;

/**
 * 复刻 ScreenshotService 改造后的并发控制器（仅核心字段与方法，剥离压缩/落库/VLM 真调用）。
 * 与 screenshot-service.ts 中 analysisQueue / inFlightCount / prevReleasePromise / tryDispatch
 * 命名一一对应，方便代码审查交叉验证。
 */
class ConcurrencyHarness {
  constructor({ analyzeWithVlm, onEmit, onWarn }) {
    this.analysisQueue = [];
    this.inFlightCount = 0;
    this.prevReleasePromise = Promise.resolve();
    this.consecutiveErrorScreenshots = 0;
    this.recentInsights = [];
    this.analyzeWithVlm = analyzeWithVlm;
    this.onEmit = onEmit;
    this.onWarn = onWarn || (() => {});
    this.allDoneResolvers = [];
  }

  enqueueForAnalysis(item) {
    this.analysisQueue.push(item);
    while (this.analysisQueue.length > MAX_QUEUE_LENGTH) {
      const dropped = this.analysisQueue.shift();
      this.onWarn(`dropped oldest ts=${dropped.timestamp}`);
    }
  }

  tryDispatch() {
    while (this.inFlightCount < MAX_VLM_CONCURRENCY && this.analysisQueue.length > 0) {
      const next = this.analysisQueue.shift();
      this.inFlightCount++;
      this.analyzeScreenshot(next).catch(err => console.error('dispatch err', err));
    }
  }

  async analyzeScreenshot(item) {
    const myPrev = this.prevReleasePromise;
    let releaseSelf;
    this.prevReleasePromise = new Promise(r => { releaseSelf = r; });

    let insight = null;
    try {
      insight = await this.analyzeWithVlm(item);
    } catch (e) {
      // VLM 失败也要 release，不能让 chain 卡死
    }

    await myPrev;

    try {
      if (insight) {
        // 单点 reduce：counter 累加在 release 段同步执行，无跨 await 读改写
        if (insight.hasErrors) this.consecutiveErrorScreenshots++;
        else this.consecutiveErrorScreenshots = 0;
        this.recentInsights.push(insight);
        this.onEmit(insight);
      }
    } finally {
      releaseSelf();
      this.inFlightCount--;
      this.tryDispatch();
      if (this.inFlightCount === 0 && this.analysisQueue.length === 0) {
        this.allDoneResolvers.splice(0).forEach(r => r());
      }
    }
  }

  drained() {
    if (this.inFlightCount === 0 && this.analysisQueue.length === 0) return Promise.resolve();
    return new Promise(r => this.allDoneResolvers.push(r));
  }
}

// ───────────── T1：顺序正确性（ts2 先 resolve，emit 仍 ts1→ts2） ─────────────
async function testT1OrderingUnderOutOfOrderResolve() {
  const emitted = [];
  // 让 ts1 慢 50ms 才 resolve、ts2 立刻 resolve（VLM 后到先回）
  const harness = new ConcurrencyHarness({
    analyzeWithVlm: async (item) => {
      const delay = item.timestamp === 1000 ? 50 : 0;
      await new Promise(r => setTimeout(r, delay));
      return { timestamp: item.timestamp, hasErrors: false, primaryActivity: 'coding' };
    },
    onEmit: (i) => emitted.push(i.timestamp),
  });

  harness.enqueueForAnalysis({ compressedPath: '/a', timestamp: 1000 });
  harness.enqueueForAnalysis({ compressedPath: '/b', timestamp: 2000 });
  harness.tryDispatch();

  await harness.drained();
  assert.deepStrictEqual(emitted, [1000, 2000], `emit 顺序错乱：实际=${JSON.stringify(emitted)}`);
  console.log('  ✓ T1 顺序正确性：ts2 先 resolve，emit 仍按 ts1→ts2');
}

// ───────────── T2：counter 原子性（两次并发命中 hasErrors=true，累加=2） ─────────────
async function testT2CounterAtomicity() {
  const emitted = [];
  const harness = new ConcurrencyHarness({
    analyzeWithVlm: async (item) => {
      // 两个并发分析"同时"返回 hasErrors=true，模拟 cross-await 竞态
      await new Promise(r => setTimeout(r, 10));
      return { timestamp: item.timestamp, hasErrors: true, primaryActivity: 'debugging' };
    },
    onEmit: (i) => emitted.push(i.timestamp),
  });

  harness.enqueueForAnalysis({ compressedPath: '/a', timestamp: 1000 });
  harness.enqueueForAnalysis({ compressedPath: '/b', timestamp: 2000 });
  harness.tryDispatch();

  await harness.drained();
  assert.strictEqual(
    harness.consecutiveErrorScreenshots, 2,
    `counter 累加错误：实际=${harness.consecutiveErrorScreenshots} 期望=2（旧实现 cross-await 会丢一次累加）`
  );
  assert.deepStrictEqual(emitted, [1000, 2000]);
  console.log('  ✓ T2 counter 原子性：两次并发命中同 key，累加=2 不丢');
}

// ───────────── T3：队列上限（灌 12 张，保留最新 10、丢最旧 2、产生 warn） ─────────────
async function testT3QueueCap() {
  const emitted = [];
  const warns = [];
  // 故意让 VLM 慢 1s，让队列在 dispatch 前堆积到 12
  // 同时把 MAX_VLM_CONCURRENCY 模拟为 0 → 测试纯队列截断（用一个 paused harness）
  const harness = new ConcurrencyHarness({
    analyzeWithVlm: async (item) => {
      return { timestamp: item.timestamp, hasErrors: false };
    },
    onEmit: (i) => emitted.push(i.timestamp),
    onWarn: (msg) => warns.push(msg),
  });

  // 仅入队不 dispatch，验证 enqueueForAnalysis 自身的截断逻辑
  for (let i = 1; i <= 12; i++) {
    harness.enqueueForAnalysis({ compressedPath: `/p${i}`, timestamp: i });
  }

  assert.strictEqual(harness.analysisQueue.length, 10, `队列长度应为 10，实际=${harness.analysisQueue.length}`);
  assert.deepStrictEqual(
    harness.analysisQueue.map(x => x.timestamp), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    `应保留 ts=3..12（最新 10 张），丢 ts=1,2`
  );
  assert.strictEqual(warns.length, 2, `应产生 2 条 warn，实际=${warns.length}`);
  assert.ok(warns[0].includes('ts=1'), `首条 warn 应丢弃 ts=1，实际=${warns[0]}`);
  assert.ok(warns[1].includes('ts=2'), `第二条 warn 应丢弃 ts=2，实际=${warns[1]}`);
  console.log('  ✓ T3 队列上限：12 张入队，保留最新 10、丢最旧 2、产生 2 条 warn');

  // 收尾：把队列跑完免得未释放 promise
  harness.tryDispatch();
  await harness.drained();
}

// ───────────── 入口 ─────────────
(async () => {
  console.log('[sanity] ScreenshotService 并发模式验证');
  try {
    await testT1OrderingUnderOutOfOrderResolve();
    await testT2CounterAtomicity();
    await testT3QueueCap();
    console.log('[sanity] ALL PASS');
    process.exit(0);
  } catch (err) {
    console.error('[sanity] FAIL:', err && err.message);
    if (err && err.stack) console.error(err.stack);
    process.exit(1);
  }
})();
