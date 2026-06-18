/**
 * 灵宠变身系统规格（Spirit Pet Morph Specs）
 *
 * 定义各档灵宠变身后的视觉参数：几何形状、Shader色彩、粒子密度、尺寸比例。
 * 与 pet-spec.ts 的 PetLevel 1:1 对应，变身后灵宠占屏幕 3/4。
 */

import { PetLevel } from './pet-spec';

/** 灵宠变身参数 */
export interface SpiritPetMorphSpec {
  level: PetLevel;
  /** 灵宠中文名 */
  spiritName: string;
  /** 变身后尺寸（屏幕百分比, 0.75 = 75%）*/
  screenRatio: number;
  /** 粒子数量 */
  particleCount: number;
  /** 主色调 (hex) */
  primaryColor: string;
  /** 辅色调 (hex) */
  secondaryColor: string;
  /** 发光色 (hex) */
  glowColor: string;
  /** 发光强度 0-3 */
  glowIntensity: number;
  /** 灵宠几何类型 */
  geometryType: 'rat' | 'panther' | 'lion' | 'dragon';
  /** 几何细分级别（段数）*/
  geometryDetail: number;
  /** 粒子基础大小 */
  particleBaseSize: number;
  /** 环绕粒子数 */
  ambientParticleCount: number;
  /** 变身时长参数 (ms) */
  morphTimeline: SpiritMorphTimeline;
  /** Idle 动画参数 */
  idleAnimation: SpiritIdleParams;
  /** 签名台词（灵宠态）*/
  spiritPhrases: string[];
}

/** 变身时间轴 */
export interface SpiritMorphTimeline {
  /** 蓄力（Q版缩小颤抖）*/
  charge: number;
  /** 溶解（Q版→粒子）*/
  dissolve: number;
  /** 扩散（粒子扩张到目标区域）*/
  expand: number;
  /** 聚合（粒子重组为灵宠轮廓）*/
  coalesce: number;
  /** 显现（实体化+glow淡入）*/
  materialize: number;
  /** 展示（灵宠 idle）*/
  display: number;
  /** 收缩回归（反向动画）*/
  shrink: number;
}

/** Idle 动画参数 */
export interface SpiritIdleParams {
  /** 呼吸频率 (Hz) */
  breathFreq: number;
  /** 呼吸幅度 (scale factor) */
  breathAmp: number;
  /** 悬浮幅度 (px) */
  floatAmp: number;
  /** 粒子环绕速度 (rad/s) */
  orbitSpeed: number;
  /** 眼睛发光脉冲频率 */
  eyePulseFreq: number;
}

// ============================================================
// Lv1 · 暗影鼠神
// ============================================================
const SPIRIT_RAT: SpiritPetMorphSpec = {
  level: 1,
  spiritName: '暗影鼠神',
  screenRatio: 0.75,
  particleCount: 1500,
  primaryColor: '#4C1D95',    // 深紫
  secondaryColor: '#991B1B',  // 暗红
  glowColor: '#A78BFA',       // 紫光
  glowIntensity: 1.8,
  geometryType: 'rat',
  geometryDetail: 32,
  particleBaseSize: 3.0,
  ambientParticleCount: 200,
  morphTimeline: {
    charge: 300,
    dissolve: 800,
    expand: 600,
    coalesce: 1000,
    materialize: 500,
    display: 3500,
    shrink: 1200,
  },
  idleAnimation: {
    breathFreq: 0.8,
    breathAmp: 0.03,
    floatAmp: 8,
    orbitSpeed: 1.2,
    eyePulseFreq: 2.0,
  },
  spiritPhrases: [
    '暗影之下，万物臣服。',
    '鼠神已降临，工作到此为止。',
    '红眼照亮你疲惫的灵魂——休息吧。',
    '暗影触手已缠住你的键盘。',
  ],
};

// ============================================================
// Lv2 · 影豹之灵
// ============================================================
const SPIRIT_PANTHER: SpiritPetMorphSpec = {
  level: 2,
  spiritName: '影豹之灵',
  screenRatio: 0.75,
  particleCount: 2000,
  primaryColor: '#065F46',    // 翠绿
  secondaryColor: '#1E40AF',  // 星蓝
  glowColor: '#6EE7B7',       // 翡翠光
  glowIntensity: 2.0,
  geometryType: 'panther',
  geometryDetail: 48,
  particleBaseSize: 2.5,
  ambientParticleCount: 300,
  morphTimeline: {
    charge: 280,
    dissolve: 700,
    expand: 550,
    coalesce: 900,
    materialize: 450,
    display: 4000,
    shrink: 1100,
  },
  idleAnimation: {
    breathFreq: 0.6,
    breathAmp: 0.025,
    floatAmp: 6,
    orbitSpeed: 0.9,
    eyePulseFreq: 1.5,
  },
  spiritPhrases: [
    '影豹的眼瞳映出你疲惫的身影。',
    '星光皮毛闪烁——是时候离开屏幕了。',
    '月光猎手已至，命令你休息。',
    '优雅的力量，不容置疑。',
  ],
};

// ============================================================
// Lv3 · 远古狮皇
// ============================================================
const SPIRIT_LION: SpiritPetMorphSpec = {
  level: 3,
  spiritName: '远古狮皇',
  screenRatio: 0.78,
  particleCount: 2500,
  primaryColor: '#92400E',    // 金黄
  secondaryColor: '#DC2626',  // 火橙
  glowColor: '#FBBF24',       // 金光
  glowIntensity: 2.5,
  geometryType: 'lion',
  geometryDetail: 56,
  particleBaseSize: 2.8,
  ambientParticleCount: 400,
  morphTimeline: {
    charge: 350,
    dissolve: 900,
    expand: 700,
    coalesce: 1100,
    materialize: 550,
    display: 4500,
    shrink: 1300,
  },
  idleAnimation: {
    breathFreq: 0.5,
    breathAmp: 0.035,
    floatAmp: 10,
    orbitSpeed: 0.7,
    eyePulseFreq: 1.2,
  },
  spiritPhrases: [
    '狮皇咆哮震天——凡人，休息！',
    '远古王者的威压，你的工作到此结束。',
    '火焰鬃毛燃尽你所有的拖延。',
    '大地为之颤抖——站起来！',
  ],
};

// ============================================================
// Lv4 · 炼狱龙神
// ============================================================
const SPIRIT_DRAGON: SpiritPetMorphSpec = {
  level: 4,
  spiritName: '炼狱龙神',
  screenRatio: 0.80,
  particleCount: 3000,
  primaryColor: '#581C87',    // 深紫
  secondaryColor: '#B91C1C',  // 熔岩红
  glowColor: '#C084FC',       // 紫焰
  glowIntensity: 3.0,
  geometryType: 'dragon',
  geometryDetail: 64,
  particleBaseSize: 3.2,
  ambientParticleCount: 500,
  morphTimeline: {
    charge: 400,
    dissolve: 1000,
    expand: 800,
    coalesce: 1200,
    materialize: 600,
    display: 5000,
    shrink: 1400,
  },
  idleAnimation: {
    breathFreq: 0.4,
    breathAmp: 0.04,
    floatAmp: 12,
    orbitSpeed: 0.6,
    eyePulseFreq: 1.0,
  },
  spiritPhrases: [
    '龙神降世，天地为之色变。',
    '紫焰吐息焚毁一切拖延——即刻休息！',
    '展翅遮天——凡人，臣服于龙神的命令。',
    '熔岩鳞甲之下是不容违抗的意志。',
  ],
};

// ============================================================
// 公开访问入口
// ============================================================

const ALL_SPIRIT_SPECS: Record<PetLevel, SpiritPetMorphSpec> = {
  1: SPIRIT_RAT,
  2: SPIRIT_PANTHER,
  3: SPIRIT_LION,
  4: SPIRIT_DRAGON,
};

export function getSpiritPetSpec(level: PetLevel): SpiritPetMorphSpec {
  return ALL_SPIRIT_SPECS[level] || SPIRIT_PANTHER;
}

export function getAllSpiritPetSpecs(): SpiritPetMorphSpec[] {
  return [SPIRIT_RAT, SPIRIT_PANTHER, SPIRIT_LION, SPIRIT_DRAGON];
}

/** 计算灵宠变身总时长 (ms) */
export function getSpiritMorphTotalMs(level: PetLevel): number {
  const t = getSpiritPetSpec(level).morphTimeline;
  return t.charge + t.dissolve + t.expand + t.coalesce + t.materialize + t.display + t.shrink;
}
