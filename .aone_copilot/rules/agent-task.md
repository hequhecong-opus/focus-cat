---
alwaysApply: true
---

# Agent Task 执行规则

## Checkpoint 规则
1. 执行 agentTask 任务时，每完成一个 todo 项，必须在同一轮工具调用中，同时用 file_replace 追加 checkpoint 到对应的任务 md 文件（CHECKPOINT_START 和 CHECKPOINT_END 之间）
2. checkpoint 和 todo_write 状态更新必须绑定在一起执行，禁止攒到最后一次性补录
3. checkpoint 的时间戳必须使用 `date "+%Y-%m-%d %H:%M:%S"` 获取的真实时间，禁止估算
