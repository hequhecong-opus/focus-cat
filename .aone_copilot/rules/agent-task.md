---
alwaysApply: true
---

# Agent Task 执行规则

## Checkpoint 规则
1. 执行 agentTask 任务时，每完成一个 todo 项，必须在同一轮工具调用中，同时用 file_replace 追加 checkpoint 到对应的任务 md 文件（CHECKPOINT_START 和 CHECKPOINT_END 之间）
2. checkpoint 和 todo_write 状态更新必须绑定在一起执行，禁止攒到最后一次性补录
3. checkpoint 的时间戳必须使用 `date "+%Y-%m-%d %H:%M:%S"` 获取的真实时间，禁止估算

## ~/agentTask/ 目录文件操作规则
`~/agentTask/` 在项目目录外，IDE 的 file_replace 对该目录下文件的写入**可能不持久化**。必须遵守：
1. **INDEX.md 的所有修改**（追加行、更新终态）必须使用 shell 命令（`sed`/`echo >>`），禁止使用 file_replace
2. **任务 md 文件**由 create_file 创建后，file_replace 可正常工作（IDE 已跟踪），允许使用
3. 每次用 shell 修改 INDEX.md 后，用 `cat ~/agentTask/INDEX.md` 验证修改已生效
