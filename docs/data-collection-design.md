# 专注喵 - 数据采集与信号源设计

## 采集架构总览

```
┌─────────────────────────────────────────────────────────────────┐
│                     信号采集层 (Swift Helper)                     │
│                                                                   │
│  窗口焦点(1s) · App切换(事件) · 键盘节奏(3s) · 鼠标行为(10s)     │
│  浏览器URL(3s) · 剪贴板流向(事件) · 系统状态(30s)                 │
│  锁屏/解锁(事件) · 空闲检测(10s) · 麦克风状态(10s)               │
├─────────────────────────────────────────────────────────────────┤
│                     语义理解层 (Node.js + VLM)                    │
│                                                                   │
│  截屏理解(2min) · Git活动(1min) · 文件变化(事件)                  │
├─────────────────────────────────────────────────────────────────┤
│                     分析引擎层 (Node.js)                          │
│                                                                   │
│  心流状态机 · 教练规则引擎 · 模式识别 · 日报生成                  │
└─────────────────────────────────────────────────────────────────┘
```

---

## 一、系统级信号源（Swift Helper 采集，确定性高，零成本）

### 1.1 窗口与应用层（已有）

| 信号 | API | 频率 | 数据 |
|------|-----|------|------|
| 窗口焦点 | Accessibility API | 1s | appName, windowTitle, bundleId |
| App 切换 | NSWorkspace 通知 | 事件触发 | fromApp, toApp, fromBundleId, toBundleId |
| 键盘节奏 | CGEventTap | 3s 汇总 | keyCount, intervalMs（不记录内容） |

### 1.2 鼠标行为（新增）

| 信号 | API | 频率 | 数据 | 价值 |
|------|-----|------|------|------|
| 鼠标移动密度 | CGEventTap(mouseMoved) | 10s 汇总 | movePixels, moveCount | 活跃度指标 |
| 鼠标点击 | CGEventTap(leftMouseDown/rightMouseDown) | 10s 汇总 | clickCount | 密集点击=浏览操作 |
| 滚动行为 | CGEventTap(scrollWheel) | 10s 汇总 | scrollDeltaY | 快速滚动=扫读，慢速=细读 |

### 1.3 浏览器 URL（新增）

| 信号 | API | 频率 | 数据 | 价值 |
|------|-----|------|------|------|
| 当前 URL | Accessibility API → 地址栏 AXValue | 3s | url, domain | 区分"查文档" vs "刷微博" |

> 支持的浏览器：Chrome, Safari, Arc, Edge, Firefox（通过 AXUIElement 读取地址栏）

### 1.4 系统状态（新增）

| 信号 | API | 频率 | 数据 | 价值 |
|------|-----|------|------|------|
| 系统空闲时长 | IOKit HIDIdleTime | 10s | idleSeconds | 精确判断"人在 vs 离开" |
| 锁屏/解锁 | DistributedNotification | 事件触发 | isLocked | 工作时段精确切分 |
| 睡眠/唤醒 | NSWorkspace willSleep/didWake | 事件触发 | isSleeping | 工作中断点 |
| 外接显示器 | NSScreen.screens | 30s | screenCount, totalResolution | 在工位 vs 移动办公 |
| 电池状态 | IOPowerSources | 60s | batteryLevel, isCharging | 低电量提醒 |
| 麦克风使用 | CoreAudio isInUse | 10s | micInUse | 判断通话/开会 |

### 1.5 剪贴板流向（新增）

| 信号 | API | 频率 | 数据 | 价值 |
|------|-----|------|------|------|
| 复制事件 | NSPasteboard changeCount | 事件触发 | sourceApp, contentType, contentLength | 不记录内容，只记录流向和类型 |

> 隐私：只记录 contentType（text/image/file）和 contentLength，绝不记录实际内容。

---

## 二、语义理解层（Node.js 侧，需 LLM/计算）

### 2.1 截屏理解（核心增量）

| 参数 | 值 |
|------|-----|
| 频率 | 每 2 分钟一次（idle 时跳过） |
| 分辨率 | 压缩至 720p |
| 模型 | Qwen VL (qwen-vl-plus) |
| 输出 | 结构化 JSON |

**VLM 输出结构**：

```json
{
  "primaryActivity": "coding | reading_docs | browsing | chatting | meeting | designing | debugging | idle | entertainment",
  "activityDetail": "在 VS Code 中编写 TypeScript 代码，文件 coach-engine.ts",
  "projectName": "focus-cat",
  "contentCategory": "deep_work | shallow_work | communication | entertainment | unknown",
  "browserContent": "Stack Overflow - TypeScript EventEmitter types",
  "hasErrors": false,
  "errorContext": null,
  "isProductive": true,
  "engagementLevel": "high | medium | low",
  "multitaskingLevel": "single | dual | heavy"
}
```

### 2.2 Git 活动追踪

| 信号 | 采集方式 | 频率 | 数据 |
|------|---------|------|------|
| 最近 Commit | `git log` 扫描用户常用项目目录 | 1min | hash, message, timestamp, insertions, deletions |
| 当前分支 | `git branch --show-current` | 1min | branchName |
| 未提交改动 | `git diff --stat` | 1min | changedFiles, insertions, deletions |

---

## 三、教练规则引擎（更频繁的回馈）

### 冷却时间调整

| 规则 | 旧冷却 | 新冷却 | 说明 |
|------|--------|--------|------|
| IM 打断心流 | 30min | 10min | 更及时地提醒 |
| 频繁切换 | 30min | 10min | 更敏感 |
| 连续工作过久 | 60min | 45min | 每 45 分钟提醒休息 |
| 进入心流正向激励 | 30min | 15min | 更频繁鼓励 |

### 新增教练规则

| 规则 | 触发条件 | 提醒消息 |
|------|---------|---------|
| 摸鱼检测 | 截屏识别为 entertainment 连续 > 5min | "喵~ 休息够了吗？回来工作吧~" |
| 卡住检测 | 截屏识别 hasErrors 连续 > 10min | "卡住了喵？试试换个思路或休息一下" |
| 低电量 | batteryLevel < 15% && !isCharging | "电量只有 {level}% 了喵，记得充电！" |
| 长时间空闲 | idleSeconds > 300 后回来 | "欢迎回来喵~ 你离开了 {min} 分钟" |
| 通话结束恢复 | micInUse 从 true→false | "会议结束了喵~ 趁热回到深度工作？" |
| Git 提醒 | 未提交代码 > 200 行持续 > 30min | "你有 {lines} 行代码还没提交喵，记得 commit" |
| URL 分心检测 | 在非工作网站停留 > 3min（心流中） | "喵~ 你从工作切到了 {domain}，要回来吗？" |
| 标签页过多 | 检测到 > 30 个浏览器标签 | "你开了好多标签页喵，要不要整理一下？" |

---

## 四、日报增强

日报现在可以包含：

1. **项目级时间分配**：基于截屏中识别的 projectName
2. **活动类型分布**：编码 vs 调研 vs 沟通 vs 设计（基于截屏 primaryActivity）
3. **产出量化**：Git commit 数、代码行数变化
4. **效率节奏图**：每 10 分钟一个数据点的效率曲线
5. **打断成本量化**：每次打断的恢复时间精确统计
6. **浏览行为分析**：访问了哪些网站、工作相关 vs 非工作相关

---

## 五、隐私红线（不可突破）

- ❌ 不记录键盘输入内容
- ❌ 不记录剪贴板实际内容（只记录类型和长度）
- ❌ 不记录选中文本内容
- ❌ 截屏原图理解后立即丢弃（不持久化存储）
- ❌ 不上传除 VLM API 调用外的任何数据
- ✅ 所有结构化数据存储在本地 ~/.flowcoach/data.db
- ✅ 用户随时可查看/删除所有数据
- ✅ 截屏理解可关闭，退化为纯系统 API 分析
