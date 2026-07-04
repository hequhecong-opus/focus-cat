import React, { useState } from 'react';

interface SetupPageProps {
  onComplete: () => void;
}

type SetupStep = 'welcome' | 'apiKey' | 'permissions' | 'done';

export function SetupPage({ onComplete }: SetupPageProps) {
  const [step, setStep] = useState<SetupStep>('welcome');
  const [apiKey, setApiKey] = useState('');
  const [validating, setValidating] = useState(false);
  const [error, setError] = useState('');

  const handleApiKeySave = async () => {
    if (!apiKey.trim()) {
      setError('请输入 API Key');
      return;
    }

    setValidating(true);
    setError('');

    try {
      const isValid = await window.agentDispatcherApi.validateApiKey(apiKey.trim());
      if (isValid) {
        await window.agentDispatcherApi.saveApiKey(apiKey.trim());
        setStep('permissions');
      } else {
        setError('API Key 无效，请检查后重试');
      }
    } catch {
      setError('验证失败，请检查网络连接');
    } finally {
      setValidating(false);
    }
  };

  const handleSkipApiKey = () => {
    // SETUP-01 fix: 明确告知跳过的代价（日报/AI 分析不可用），让用户做有意识的选择。
    const ok = window.confirm('跳过后，AI 日报与心流分析将不可用。可以稍后在「设置 → API Key」补上。\n\n确认跳过？');
    if (!ok) return;
    setStep('permissions');
  };

  return (
    <div className="setup-page">
      {step === 'welcome' && (
        <div className="setup-step">
          <div className="setup-emoji">🐱</div>
          <h2>欢迎使用agent 任务派发员</h2>
          <p className="setup-desc">
            一款帮你保持专注的桌面工具。自动记录工作节奏，
            在你走神时提醒，在你专注时安静，每天生成工作回顾。
          </p>
          <div className="setup-features">
            <div className="feature-item">
              <span className="feature-icon">📍</span>
              <span>实时追踪专注状态</span>
            </div>
            <div className="feature-item">
              <span className="feature-icon">📊</span>
              <span>自动生成 AI 工作日报</span>
            </div>
            <div className="feature-item">
              <span className="feature-icon">🔔</span>
              <span>走神时及时提醒</span>
            </div>
          </div>
          <div className="setup-privacy">
            <span className="privacy-icon">🔒</span>
            <span>所有数据仅存本地，不上传任何个人信息</span>
          </div>
          <button className="btn-primary" onClick={() => setStep('apiKey')}>
            开始设置
          </button>
        </div>
      )}

      {step === 'apiKey' && (
        <div className="setup-step">
          <div className="setup-emoji">🔑</div>
          <h2>配置 AI 能力</h2>
          <p className="setup-desc">
            agent 任务派发员使用通义千问 (Qwen) 分析工作内容并生成日报。
            请输入你的 API Key。
          </p>
          <div className="input-group">
            <label>Qwen API Key</label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="sk-..."
              className="input-field"
            />
            {error && <p className="error-text">{error}</p>}
          </div>
          <a
            className="link-text"
            href="#"
            onClick={async (e) => {
              e.preventDefault();
              // P1 修复：openExternal 是 IPC，可能 reject（如未注册 handler），加 try/catch。
              try {
                await window.agentDispatcherApi.openExternal('https://dashscope.console.aliyun.com/apiKey');
              } catch (err) {
                console.error('[Setup] openExternal failed:', err);
              }
            }}
          >
            没有 API Key？点此获取 →
          </a>
          <div className="btn-group">
            <button
              className="btn-primary"
              onClick={handleApiKeySave}
              disabled={validating}
            >
              {validating ? '验证中...' : '验证并保存'}
            </button>
            <button className="btn-secondary" onClick={handleSkipApiKey}>
              暂时跳过
            </button>
          </div>
        </div>
      )}

      {step === 'permissions' && (
        <div className="setup-step">
          <div className="setup-emoji">🛡️</div>
          <h2>系统权限</h2>
          <p className="setup-desc">
            需要以下系统权限来追踪工作状态。所有数据仅在本地处理，不会上传。
          </p>
          <div className="permission-list">
            <div className="permission-item">
              <span className="permission-icon">♿</span>
              <div className="permission-info">
                <strong>辅助功能</strong>
                <span>检测当前活跃窗口</span>
              </div>
            </div>
            <div className="permission-item">
              <span className="permission-icon">🖥️</span>
              <div className="permission-info">
                <strong>屏幕录制</strong>
                <span>截屏分析工作内容（可关闭）</span>
              </div>
            </div>
            <div className="permission-item">
              <span className="permission-icon">⌨️</span>
              <div className="permission-info">
                <strong>输入监控</strong>
                <span>仅统计键盘节奏，不记录任何内容</span>
              </div>
            </div>
          </div>
          <p className="setup-hint">
            请在弹出的系统对话框中授予权限。如果没有弹出，
            请前往 系统设置 → 隐私与安全性 手动开启。
          </p>
          <button className="btn-primary" onClick={() => setStep('done')}>
            我已授权，继续
          </button>
        </div>
      )}

      {step === 'done' && (
        <div className="setup-step">
          <div className="setup-emoji">🎉</div>
          <h2>设置完成！</h2>
          <p className="setup-desc">
            一切就绪，agent 任务派发员已经在后台运行了。
            今天结束时，你会收到第一份工作日报。
          </p>
          <div className="done-tips">
            <p>💡 点击状态栏图标可以查看日报和设置</p>
            <p>💡 右键点击可以快速开关提醒</p>
          </div>
          <button className="btn-primary" onClick={onComplete}>
            开始工作
          </button>
        </div>
      )}
    </div>
  );
}
