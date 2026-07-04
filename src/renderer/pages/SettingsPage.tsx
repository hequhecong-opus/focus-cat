import React, { useState, useEffect } from 'react';
import type { ThemePreference } from '../../shared/types';

interface SettingsPageProps {
  onBack: () => void;
}

export function SettingsPage({ onBack }: SettingsPageProps) {
  // P1 修复：不再把明文 key 读进 React state（DevTools 可见）。
  // 改用 apiKeyExists() 布尔结果，仅展示"已配置/未配置"。
  const [apiKeyConfigured, setApiKeyConfigured] = useState(false);
  const [newApiKey, setNewApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [advisorEnabled, setAdvisorEnabled] = useState(true);
  const [petLevel, setPetLevel] = useState<1 | 2 | 3 | 4>(2);
  // 三档主题偏好：'light' / 'dark' / 'auto'。默认 'auto' 与主进程一致。
  const [themePref, setThemePref] = useState<ThemePreference>('auto');
  const [petList, setPetList] = useState<Array<{
    level: 1 | 2 | 3 | 4;
    name: string;
    displayName: string;
    emoji: string;
    smashType: string;
    totalMs: number;
  }>>([]);

  // P1 修复：mounted 守卫，防止异步 loadSettings/loadPetSettings 在卸载后 setState。
  useEffect(() => {
    let mounted = true;
    loadSettings(mounted);
    loadPetSettings(mounted);
    loadThemePreference(mounted);
    return () => { mounted = false; };
  }, []);

  const loadThemePreference = async (mounted = true) => {
    try {
      const pref = await window.agentDispatcherApi.getThemePreference();
      if (mounted && (pref === 'light' || pref === 'dark' || pref === 'auto')) {
        setThemePref(pref);
      }
    } catch (e) {
      console.error('[Settings] getThemePreference failed:', e);
    }
  };

  const handleSwitchTheme = async (pref: ThemePreference) => {
    // 乐观更新：先切 UI 再走 IPC；失败回滚 + 提示。
    const prev = themePref;
    setThemePref(pref);
    try {
      const res = await window.agentDispatcherApi.setThemePreference(pref);
      if (!res?.ok) {
        console.warn('[Settings] setThemePreference returned !ok:', res);
        setThemePref(prev);
      }
      // 主题应用走主进程 → nativeTheme → onThemeChange，无需 renderer 手动调 applyTheme。
    } catch (e) {
      console.error('[Settings] setThemePreference failed:', e);
      setThemePref(prev);
    }
  };

  const loadPetSettings = async (mounted = true) => {
    try {
      const cur = await (window.agentDispatcherApi as any).getPetLevel();
      if (mounted && cur && cur.level) setPetLevel(cur.level);
      const list = await (window.agentDispatcherApi as any).listPetLevels();
      if (mounted && Array.isArray(list)) setPetList(list);
    } catch (e) {
      console.error('[Settings] loadPetSettings failed:', e);
    }
  };

  const handleSwitchPetLevel = async (lv: 1 | 2 | 3 | 4) => {
    try {
      await (window.agentDispatcherApi as any).setPetLevel(lv);
      setPetLevel(lv);
    } catch (e) {
      console.error('[Settings] setPetLevel failed:', e);
    }
  };

  const loadSettings = async (mounted = true) => {
    try {
      const exists = await window.agentDispatcherApi.apiKeyExists();
      if (mounted) setApiKeyConfigured(!!exists);
    } catch (e) {
      console.error('[Settings] loadSettings failed:', e);
    }
    // SET-04 fix: 拉服务端 advisor 实际状态，避免每次打开默认开。
    try {
      const advisor = await (window.agentDispatcherApi as any).getAdvisorEnabled?.();
      if (mounted && typeof advisor === 'boolean') setAdvisorEnabled(advisor);
    } catch { /* IPC 不存在时保持默认 */ }
  };

  const handleSaveApiKey = async () => {
    if (!newApiKey.trim()) {
      setMessage('请输入 API Key');
      return;
    }

    setSaving(true);
    setMessage('');

    try {
      const isValid = await window.agentDispatcherApi.validateApiKey(newApiKey.trim());
      if (isValid) {
        await window.agentDispatcherApi.saveApiKey(newApiKey.trim());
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
    try {
      await window.agentDispatcherApi.deleteApiKey();
      setApiKeyConfigured(false);
      setMessage('API Key 已删除');
    } catch (e) {
      console.error('[Settings] deleteApiKey failed:', e);
      setMessage('删除失败，请重试');
    }
  };

  const handleToggleAdvisor = async () => {
    // P1 修复：乐观更新 + 失败回滚，避免 UI 与服务端状态不一致。
    const prev = advisorEnabled;
    const newValue = !prev;
    setAdvisorEnabled(newValue);
    try {
      await window.agentDispatcherApi.setAdvisorEnabled(newValue);
    } catch (e) {
      console.error('[Settings] setAdvisorEnabled failed:', e);
      setAdvisorEnabled(prev);
    }
  };

  const triggerNotchAlert = async (level: 1 | 2 | 3 | 4) => {
    try {
      await window.agentDispatcherApi.invoke('debug:trigger-notch-alert', { level });
    } catch (e) {
      console.error('[Debug] trigger-notch-alert failed', e);
    }
  };

  const triggerNotchBurst = async () => {
    try {
      await window.agentDispatcherApi.invoke('debug:trigger-notch-burst');
    } catch (e) {
      console.error('[Debug] trigger-notch-burst failed', e);
    }
  };

  const triggerSpiritPet = async () => {
    try {
      await (window.agentDispatcherApi as any).triggerSpiritPet();
    } catch (e) {
      console.error('[Debug] trigger-spirit-pet failed', e);
    }
  };

  return (
    <div className="settings-page">
      <div className="settings-header">
        <button className="btn-back" onClick={onBack}>← 返回</button>
        <h2>设置</h2>
      </div>

      <div className="settings-section">
        <h3><span className="section-emoji">🔑</span>API Key</h3>
        <div className="setting-item">
          <div className="setting-label">当前 API Key</div>
          <div className="setting-value">
            {/* P1 修复：不再展示明文/掩码 key，仅展示配置状态。 */}
            {apiKeyConfigured
              ? <span>已配置</span>
              : <span className="text-muted">未配置</span>}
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
            {apiKeyConfigured && (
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
          onClick={async (e) => {
            e.preventDefault();
            try {
              await window.agentDispatcherApi.openExternal('https://dashscope.console.aliyun.com/apiKey');
            } catch (err) {
              console.error('[Settings] openExternal failed:', err);
            }
          }}
        >
          获取 API Key →
        </a>
      </div>

      <div className="settings-section">
        <h3><span className="section-emoji">🐾</span>教练陪伴</h3>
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
        <h3><span className="section-emoji">🎨</span>外观</h3>
        <div className="setting-item">
          <div>
            <div className="setting-label">主题</div>
            <div className="setting-desc">
              亮色 / 暗色 强制覆盖系统外观；自动档跟随系统外观切换。
            </div>
          </div>
        </div>
        <div
          className="btn-group-inline"
          role="radiogroup"
          aria-label="主题切换"
          style={{ gap: 8, marginTop: 8 }}
        >
          {([
            { key: 'light', label: '亮色', emoji: '☀️' },
            { key: 'dark', label: '暗色', emoji: '🌙' },
            { key: 'auto', label: '自动', emoji: '🖥' },
          ] as Array<{ key: ThemePreference; label: string; emoji: string }>).map((opt) => {
            const active = themePref === opt.key;
            return (
              <button
                key={opt.key}
                role="radio"
                aria-checked={active}
                aria-pressed={active}
                className={`btn-small btn-theme ${active ? 'btn-theme-active' : ''}`}
                onClick={() => handleSwitchTheme(opt.key)}
              >
                <span style={{ marginRight: 6 }}>{opt.emoji}</span>
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-section">
        <h3><span className="section-emoji">🐉</span>灵宠选择</h3>
        <div className="setting-item">
          <div>
            <div className="setting-label">桌面灵宠等级</div>
            <div className="setting-desc">
              通知触发时跳出桌面表演暴力动画。等级越高，破坏力越强。<br />
              快捷键：⌘+⇧+1/2/3/4 切换；⌘+⇧+P 触发当前等级预览
            </div>
          </div>
        </div>
        <div className="btn-group-inline" style={{ flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
          {(petList.length > 0 ? petList : [
            { level: 1 as const, displayName: '小仓鼠', emoji: '🐹', smashType: 'punch', totalMs: 8020 },
            { level: 2 as const, displayName: '小猫', emoji: '🐱', smashType: 'punch', totalMs: 9420 },
            { level: 3 as const, displayName: '狮子', emoji: '🦁', smashType: 'roar', totalMs: 10780 },
            { level: 4 as const, displayName: '喷火飞龙', emoji: '🐉', smashType: 'fireball', totalMs: 12120 },
          ]).map((p) => {
            const isActive = petLevel === p.level;
            const accentMap: Record<1 | 2 | 3 | 4, string> = {
              1: '#6EE7B7',
              2: '#FBBF24',
              3: '#F87171',
              4: '#C084FC',
            };
            const accent = accentMap[p.level as 1 | 2 | 3 | 4];
            // SET-01 fix: 用 CSS 自定义属性 --pet-accent 把颜色统一注入，
            // 由 .btn-pet 类承载样式（避免 borderColor/color/background 三处重复指定）。
            const styleVars = { ['--pet-accent' as any]: accent } as React.CSSProperties;
            return (
              <button
                key={p.level}
                className={`btn-small btn-pet ${isActive ? 'btn-pet-active' : ''}`}
                onClick={() => handleSwitchPetLevel(p.level as 1 | 2 | 3 | 4)}
                style={styleVars}
              >
                <span style={{ fontSize: 13, fontWeight: 600 }}>
                  {p.emoji} Lv{p.level} · {p.displayName}
                </span>
                <span style={{ fontSize: 11, opacity: 0.7 }}>
                  {/* SET-07 fix: 去掉裸 totalMs 数字（终端用户不关心），仅保留动作描述。 */}
                  {p.smashType === 'punch' && '拳头敲屏'}
                  {p.smashType === 'roar' && '咆哮震波'}
                  {p.smashType === 'fireball' && '火球轰炸'}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* SET-02 fix: Debug 仅在非生产构建可见，避免终端用户误触触发动画/连发。 */}
      {process.env.NODE_ENV !== 'production' && (
      <div className="settings-section">
        <h3><span className="section-emoji">🐞</span>Debug · 灵动岛触发</h3>
        <div className="setting-item">
          <div>
            <div className="setting-label">桌面灵宠通知</div>
            <div className="setting-desc">手动触发猫咪从 notch 跳到桌面，气泡口吐芬芳</div>
          </div>
        </div>
        <div className="btn-group-inline" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button className="btn-small" onClick={() => triggerNotchAlert(1)}>
            Level 1 · 信息（绿）
          </button>
          <button className="btn-small" onClick={() => triggerNotchAlert(2)} style={{ borderColor: '#FBBF24', color: '#FBBF24' }}>
            Level 2 · 提醒（黄）
          </button>
          <button className="btn-small" onClick={() => triggerNotchAlert(3)} style={{ borderColor: '#F87171', color: '#F87171' }}>
            Level 3 · 警告（红）
          </button>
          <button className="btn-small" onClick={() => triggerNotchAlert(4)} style={{ borderColor: '#C084FC', color: '#C084FC' }}>
            Level 4 · 严重（紫）
          </button>
          <button className="btn-small" onClick={triggerNotchBurst}>
            🚀 连发 3 条（测队列）
          </button>
          <button className="btn-small" onClick={triggerSpiritPet} style={{ borderColor: '#C084FC', color: '#C084FC' }}>
            🐲 灵宠变身
          </button>
        </div>
      </div>
      )}

      <div className="settings-section">
        <h3><span className="section-emoji">ℹ️</span>关于</h3>
        <div className="setting-item">
          <div className="setting-label">版本</div>
          <div className="setting-value">1.0.0</div>
        </div>
        <div className="setting-item">
          <div className="setting-label">数据存储</div>
          <div className="setting-value">~/.agent-dispatcher/</div>
        </div>
        <ul className="about-privacy">
          {/* SET-06 fix: 改为 <ul> 语义化列表（之前是裸 <p> 堆）。 */}
          <li>🔒 所有数据仅存本地，不会上传到任何服务器</li>
          <li>📊 日报通过 Qwen API 生成，仅发送压缩后的屏幕摘要</li>
          <li>🛡️ 不记录键盘输入内容，不读取剪贴板</li>
        </ul>
      </div>
    </div>
  );
}

// SET-03 fix helper: 显示 sk-***...{last4} 形态。
function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '***';
  const last4 = trimmed.slice(-4);
  // sk- 前缀保留，否则全前缀掩盖
  if (trimmed.startsWith('sk-')) return `sk-***...${last4}`;
  return `***...${last4}`;
}
