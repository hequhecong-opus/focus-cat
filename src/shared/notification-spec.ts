/**
 * 通知分类规格（Notification Category Spec）
 *
 * 专注喵双模式通知架构的核心路由契约：
 * - normal: 普通通知，走灵动岛下拉放大模式（expandNotchWithAlert）
 * - spirit: 灵宠通知，走 3D 模型飞入模式（triggerSpiritPet，仅 cat.glb / dragon.glb）
 *
 * 两条通知路径互不干扰，路由规则集中在此处以便后续扩展（如新增 timer / achievement 类别）。
 */

import { CatAlert } from './types';
import { PetLevel } from './pet-spec';

/** 通知分类 */
export type NotificationCategory = 'normal' | 'spirit';

/**
 * 灵宠通知触发阈值：alert.level >= 此值时归为 spirit。
 * 可配置：调高 → 更少场景触发灵宠；调低 → 更多场景触发灵宠。
 * 默认 3：Level 1-2（日报/普通休息提醒）走灵动岛，Level 3-4（专注骤降/疲劳告警）召唤灵宠。
 */
export const SPIRIT_ALERT_LEVEL_THRESHOLD = 3;

/**
 * 默认分类规则：按 alert 等级路由。
 * - level >= SPIRIT_ALERT_LEVEL_THRESHOLD → spirit（召唤灵宠飞入）
 * - 否则 → normal（灵动岛下拉）
 *
 * 若 alert 显式携带 category 字段（override），则直接采用，跳过等级推断。
 * 扩展点：未来可在此根据 alert.type / alert.source 等维度细化分类。
 */
export function classifyCatAlert(alert: CatAlert): NotificationCategory {
  // 显式 override 优先（允许调用方强制指定）
  if (alert.category === 'spirit') return 'spirit';
  if (alert.category === 'normal') return 'normal';

  // 默认：按等级阈值路由
  return (alert.level >= SPIRIT_ALERT_LEVEL_THRESHOLD) ? 'spirit' : 'normal';
}

/**
 * 根据灵宠等级选择 3D 模型文件（cat.glb / dragon.glb 二选一）。
 * 灵宠通知仅使用这两种模型：低档(Lv1/Lv2)→猫，高档(Lv3/Lv4)→飞龙。
 */
export function getSpiritModelFile(level: PetLevel): 'cat.glb' | 'dragon.glb' {
  return (level <= 2) ? 'cat.glb' : 'dragon.glb';
}
