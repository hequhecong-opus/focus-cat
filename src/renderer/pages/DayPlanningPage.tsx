/**
 * @deprecated since V2 (commit e38339a)
 *
 * V2 重设计后此页面已从主导航中移除。仍保留文件以便 git 历史追溯与潜在回退。
 * 当前的"开始一天"流程已并入 `FocusPanelPage.tsx` 的目标设定区。
 * 不要在新代码中引用此组件。
 */
import React, { useState, useEffect } from 'react';

interface SuggestionItem {
  action: string;
  reason: string;
  expectedEffect: string;
  verificationCondition?: string;
}

interface DayPlanData {
  yesterdayTopSuggestions: SuggestionItem[];
  todayGoals: string[];
}

export function DayPlanningPage() {
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [goals, setGoals] = useState<string[]>([]);
  const [newGoal, setNewGoal] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadYesterdaySuggestions();
  }, []);

  async function loadYesterdaySuggestions() {
    try {
      const data = await window.focusCatApi.invoke('day-planning:yesterday-suggestions');
      if (data && Array.isArray(data)) {
        setSuggestions(data.slice(0, 3));
      }
    } catch (e) {
      console.error('Failed to load suggestions:', e);
    } finally {
      setLoading(false);
    }
  }

  function addGoal() {
    const trimmed = newGoal.trim();
    if (trimmed && goals.length < 5) {
      setGoals([...goals, trimmed]);
      setNewGoal('');
      // Persist goals via IPC
      window.focusCatApi.invoke('day-planning:save-goals', [...goals, trimmed]);
    }
  }

  function removeGoal(index: number) {
    const updated = goals.filter((_, i) => i !== index);
    setGoals(updated);
    window.focusCatApi.invoke('day-planning:save-goals', updated);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      addGoal();
    }
  }

  return (
    <div className="day-planning-page">
      <h1 className="page-title">晨间规划</h1>
      <p className="page-subtitle">基于昨日复盘，规划今日目标</p>

      {/* Yesterday's Top 3 Suggestions */}
      <section className="planning-section">
        <h2 className="section-title">昨日 Top 3 建议</h2>
        {loading ? (
          <p className="loading-text">加载中...</p>
        ) : suggestions.length === 0 ? (
          <p className="empty-text">暂无昨日建议数据</p>
        ) : (
          <ul className="suggestion-list">
            {suggestions.map((s, i) => (
              <li key={i} className="suggestion-item">
                <span className="suggestion-icon">💡</span>
                <div className="suggestion-content">
                  <p className="suggestion-action">{s.action}</p>
                  <p className="suggestion-reason">{s.reason}</p>
                  {s.verificationCondition && (
                    <p className="suggestion-verify">验证条件: {s.verificationCondition}</p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Today's Goals */}
      <section className="planning-section">
        <h2 className="section-title">今日目标</h2>
        <div className="goal-input-row">
          <input
            type="text"
            className="goal-input"
            placeholder="输入今日目标（最多 5 条）..."
            value={newGoal}
            onChange={(e) => setNewGoal(e.target.value)}
            onKeyDown={handleKeyDown}
            maxLength={100}
          />
          <button
            className="goal-add-btn"
            onClick={addGoal}
            disabled={!newGoal.trim() || goals.length >= 5}
          >
            添加
          </button>
        </div>
        {goals.length > 0 && (
          <ul className="goal-list">
            {goals.map((goal, i) => (
              <li key={i} className="goal-item">
                <span className="goal-number">{i + 1}.</span>
                <span className="goal-text">{goal}</span>
                <button className="goal-remove-btn" onClick={() => removeGoal(i)}>x</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Cat motivation */}
      <section className="planning-section cat-motivation">
        <p className="cat-message">
          🐱 喵~ 今天也要加油哦！记得保持专注，休息时叫我喵~
        </p>
      </section>
    </div>
  );
}
