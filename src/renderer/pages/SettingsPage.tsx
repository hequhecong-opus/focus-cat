import React, { useState, useEffect } from 'react';

interface SettingsPageProps {
  onBack: () => void;
}

export function SettingsPage({ onBack }: SettingsPageProps) {
  const [apiKeyDisplay, setApiKeyDisplay] = useState<string | null>(null);
  const [newApiKey, setNewApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [advisorEnabled, setAdvisorEnabled] = useState(true);

  useEffect(() => {
    loadSettings();
  }, []);

  const loadSettings = async () => {
    const key = await window.focusCatApi.getApiKey();
    setApiKeyDisplay(key);
  };

  const handleSaveApiKey = async () => {
    if (!newApiKey.trim()) {
      setMessage('请输入 API Key');
      return;
    }

    setSaving(true);
    setMessage('');

    try {
      const isValid = await window.focusCatApi.validateApiKey(newApiKey.trim());
      if (isValid) {
        await window.focusCatApi.saveApiKey(newApiKey.trim());
        setMessage('API Key 已保存 ✅');
        setNewApiKey('');
        await loadSettings();
      } else {
        setMessage('API Key 无效，请检查后重试');
      }
    } catch {
      setMessage('验证失败，请检查网络连接');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteApiKey = async () => {
    await window.focusCatApi.deleteApiKey();
    setApiKeyDisplay(null);
    setMessage('API Key 已删除');
  };

  const handleToggleAdvisor = async () => {
    const newValue = !advisorEnabled;
    setAdvisorEnabled(newValue);
    await window.focusCatApi.setAdvisorEnabled(newValue);
  };

  return (
    <div className="settings-page">
      <div className="settings-header">
        <button className="btn-back" onClick={onBack}>← 返回</button>
        <h2>设置</h2>
      </div>

      <div className="settings-section">
        <h3>🔑 API Key</h3>
        <div className="setting-item">
          <div className="setting-label">当前 API Key</div>
          <div className="setting-value">
            {apiKeyDisplay || <span className="text-muted">未配置</span>}
          </div>
        </div>
        <div className="input-group">
          <input
            type="password"
            value={newApiKey}
            onChange={(e) => setNewApiKey(e.target.value)}
            placeholder="输入新的 API Key"
            className="input-field"
          />
          <div className="btn-group-inline">
            <button className="btn-small" onClick={handleSaveApiKey} disabled={saving}>
              {saving ? '验证中...' : '保存'}
            </button>
            {apiKeyDisplay && (
              <button className="btn-small btn-danger" onClick={handleDeleteApiKey}>
                删除
              </button>
            )}
          </div>
        </div>
        {message && <p className="setting-message">{message}</p>}
        <a
          className="link-text"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            window.focusCatApi.openExternal('https://dashscope.console.aliyun.com/apiKey');
          }}
        >
          获取 API Key →
        </a>
      </div>

      <div className="settings-section">
        <h3>🐾 教练陪伴</h3>
        <div className="setting-item setting-toggle">
          <div>
            <div className="setting-label">专注提醒</div>
            <div className="setting-desc">检测到走神或久坐时，发送提醒</div>
          </div>
          <label className="toggle-switch">
            <input type="checkbox" checked={advisorEnabled} onChange={handleToggleAdvisor} />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <div className="settings-section">
        <h3>ℹ️ 关于</h3>
        <div className="setting-item">
          <div className="setting-label">版本</div>
          <div className="setting-value">1.0.0</div>
        </div>
        <div className="setting-item">
          <div className="setting-label">数据存储</div>
          <div className="setting-value">~/.focuscat/</div>
        </div>
        <div className="about-privacy">
          <p>🔒 所有数据仅存本地，不会上传到任何服务器</p>
          <p>📊 日报通过 Qwen API 生成，仅发送压缩后的屏幕摘要</p>
          <p>🛡️ 不记录键盘输入内容，不读取剪贴板</p>
        </div>
      </div>
    </div>
  );
}
