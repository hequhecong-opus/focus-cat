/**
 * 灵宠变身系统规格（Spirit Pet Morph Specs）
 *
 * 定义各档灵宠变身后的视觉参数：几何形状、Shader色彩、粒子密度、尺寸比例。
 * 与 pet-spec.ts 的 PetLevel 1:1 对应，变身后灵宠占屏幕 1/2。
 * 灵宠通知仅使用 cat.glb（Lv1/Lv2）与 dragon.glb（Lv3/Lv4）两种 3D 模型，从屏幕底部飞入到屏幕中央。
 */

import { PetLevel } from './pet-spec';

/** 灵宠变身参数 */
export interface SpiritPetMorphSpec {
  level: PetLevel;
  /** 灵宠中文名 */
  spiritName: string;
  /** 变身后尺寸（屏幕百分比, 0.75 = 75%）*/
  screenRatio: number;
  /** 3D 模型文件名（assets/models/ 下的 .glb 文件）*/
  modelFile: string;
  /** 模型 idle 动画名（GLB 内的 AnimationClip name）*/
  modelIdleAnimation: string;
  /** 粒子数量（环绕魔法粒子） */
  particleCount: number;
  /** 主色调 (hex) */
  primaryColor: string;
  /** 辅色调 (hex) */
  secondaryColor: string;
  /** 发光色 (hex) */
  glowColor: string;
  /** 发光强度 0-3 */
  glowIntensity: number;
  /** 灵宠几何类型（fallback / ambient 形状参考）*/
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
  /** 蓄力（Q版能量聚集、微微颤抖）*/
  charge: number;
  /** 生长（Q版形态直接膨胀变形为灵宠，连续体积变换）*/
  grow: number;
  /** 显现（细节浮现+glow淡入，进入完整态）*/
  materialize: number;
  /** 展示（灵宠 idle 呼吸态）*/
  display: number;
  /** 收缩回归（反向缩小淡出）*/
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
// 注：灵宠通知仅使用 cat.glb / dragon.glb 两种模型。
//     低档(Lv1/Lv2) → cat.glb，高档(Lv3/Lv4) → dragon.glb。
// ============================================================
const SPIRIT_RAT: SpiritPetMorphSpec = {
  level: 1,
  spiritName: '暗影鼠神',
  screenRatio: 0.5,
  modelFile: 'cat.glb',
  modelIdleAnimation: 'Scene',
  particleCount: 5000,
  primaryColor: '#4C1D95',    // 深紫
  secondaryColor: '#991B1B',  // 暗红
  glowColor: '#A78BFA',       // 紫光
  glowIntensity: 1.8,
  geometryType: 'rat',
  geometryDetail: 80,
  particleBaseSize: 4.5,
  ambientParticleCount: 300,
  morphTimeline: {
    charge: 400,
    grow: 1800,
    materialize: 600,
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
  screenRatio: 0.5,
  modelFile: 'cat.glb',
  modelIdleAnimation: 'Scene',
  particleCount: 7000,
  primaryColor: '#065F46',    // 翠绿
  secondaryColor: '#1E40AF',  // 星蓝
  glowColor: '#6EE7B7',       // 翡翠光
  glowIntensity: 2.0,
  geometryType: 'panther',
  geometryDetail: 110,
  particleBaseSize: 4.0,
  ambientParticleCount: 400,
  morphTimeline: {
    charge: 350,
    grow: 1600,
    materialize: 550,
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
// 灵宠映射：高档 → dragon.glb（不再引用 fox.glb）
// ============================================================
const SPIRIT_LION: SpiritPetMorphSpec = {
  level: 3,
  spiritName: '远古狮皇',
  screenRatio: 0.5,
  modelFile: 'dragon.glb',
  modelIdleAnimation: 'idle',
  particleCount: 9000,
  primaryColor: '#92400E',    // 金黄
  secondaryColor: '#DC2626',  // 火橙
  glowColor: '#FBBF24',       // 金光
  glowIntensity: 2.5,
  geometryType: 'lion',
  geometryDetail: 130,
  particleBaseSize: 4.2,
  ambientParticleCount: 500,
  morphTimeline: {
    charge: 450,
    grow: 2000,
    materialize: 650,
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
  screenRatio: 0.5,
  modelFile: 'dragon.glb',
  modelIdleAnimation: 'idle',
  particleCount: 12000,
  primaryColor: '#581C87',    // 深紫
  secondaryColor: '#B91C1C',  // 熔岩红
  glowColor: '#C084FC',       // 紫焰
  glowIntensity: 3.0,
  geometryType: 'dragon',
  geometryDetail: 160,
  particleBaseSize: 4.5,
  ambientParticleCount: 600,
  morphTimeline: {
    charge: 500,
    grow: 2200,
    materialize: 700,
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
  return t.charge + t.grow + t.materialize + t.display + t.shrink;
}
