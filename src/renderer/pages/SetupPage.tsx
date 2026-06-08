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
      const isValid = await window.focusCatApi.validateApiKey(apiKey.trim());
      if (isValid) {
        await window.focusCatApi.saveApiKey(apiKey.trim());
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
    setStep('permissions');
  };

  return (
    <div className="setup-page">
      {step === 'welcome' && (
        <div className="setup-step">
          <div className="setup-emoji">🐱</div>
          <h2>欢迎使用专注喵</h2>
          <p className="setup-desc">
            一只住在你 Mac 里的 AI 猫咪，白天静静陪你工作，
            晚上告诉你哪里可以更好，第二天你一摸鱼它就喵你。
          </p>
          <div className="setup-features">
            <div className="feature-item">
              <span className="feature-icon">👁️</span>
              <span>无感采集你的工作模式</span>
            </div>
            <div className="feature-item">
              <span className="feature-icon">📊</span>
              <span>每天生成 AI 工作日报</span>
            </div>
            <div className="feature-item">
              <span className="feature-icon">🐾</span>
              <span>心流被打断时轻轻提醒</span>
            </div>
          </div>
          <div className="setup-privacy">
            <span className="privacy-icon">🔒</span>
            <span>所有行为数据仅存储在本地，不上传任何个人数据</span>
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
            专注喵使用通义千问 (Qwen) 来理解你的工作模式并生成日报。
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
            onClick={(e) => {
              e.preventDefault();
              window.focusCatApi.openExternal('https://dashscope.console.aliyun.com/apiKey');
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
            专注喵需要以下权限来监测你的工作模式。所有数据仅在本地处理。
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
            专注喵已经趴在你的状态栏了，它会安静地陪你工作。
            今天结束时，你会收到第一份工作日报喵~
          </p>
          <div className="done-tips">
            <p>💡 点击状态栏的猫咪图标可以查看日报和设置</p>
            <p>💡 右键点击可以快速让猫咪"安静"</p>
          </div>
          <button className="btn-primary" onClick={onComplete}>
            开始工作吧 😺
          </button>
        </div>
      )}
    </div>
  );
}
