/**
 * Theme Preference 持久化
 *
 * 设计：与 pet-level.json 一致，使用 userData 下 JSON 文件存储，
 * 避免引入 electron-store（v10 已是 ESM-only，与主进程 CommonJS 不兼容；
 * 任务执行边界明确"不引入新依赖"）。
 *
 * 三档：
 *  - 'auto'  : 跟随系统（默认）→ nativeTheme.themeSource = 'system'
 *  - 'light' : 强制亮色      → nativeTheme.themeSource = 'light'
 *  - 'dark'  : 强制暗色      → nativeTheme.themeSource = 'dark'
 *
 * "auto" 档下系统外观变化时，由 Electron 原生触发 nativeTheme.on('updated')，
 * 现有 setupThemeFollowing 中的 broadcastTheme 会把布尔 isDark 推到 renderer，
 * renderer 端 onThemeChange 监听维持不变。
 */

import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import type { ThemePreference, ThemePreferenceFile } from '../shared/types';

const DEFAULT_PREFERENCE: ThemePreference = 'auto';

function isValidPreference(v: unknown): v is ThemePreference {
  return v === 'light' || v === 'dark' || v === 'auto';
}

function getThemePreferenceFile(): string {
  return path.join(app.getPath('userData'), 'theme-preference.json');
}

export function loadThemePreference(): ThemePreference {
  try {
    const raw = fs.readFileSync(getThemePreferenceFile(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ThemePreferenceFile>;
    if (isValidPreference(parsed.preference)) {
      return parsed.preference;
    }
  } catch {
    /* 文件不存在 / 解析失败 → 回落默认 'auto'，与"首次启动 = 跟随系统"语义一致 */
  }
  return DEFAULT_PREFERENCE;
}

export function saveThemePreference(preference: ThemePreference): void {
  if (!isValidPreference(preference)) {
    console.warn('[ThemeStore] invalid preference, ignored:', preference);
    return;
  }
  try {
    const payload: ThemePreferenceFile = { preference, savedAt: Date.now() };
    fs.writeFileSync(getThemePreferenceFile(), JSON.stringify(payload, null, 2), 'utf-8');
  } catch (err) {
    console.error('[ThemeStore] save failed:', err);
  }
}

export { isValidPreference, DEFAULT_PREFERENCE };
