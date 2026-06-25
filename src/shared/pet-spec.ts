/**
 * 灵宠分级（Pet Level）数据契约 - 4 档形象 × 暴力六段时间轴
 *
 * Lv1 黑暗鼠王 / Lv2 夜行黑猫 / Lv3 战吼雄狮 / Lv4 炼狱飞龙
 *
 * 视觉渲染：Three.js 程序化 3D 几何 + WebGL（alpha 透明窗口兼容）
 * 物理：matter.js 刚体（physics 字段）
 * 时间轴：六段时长（timeline 字段）
 * 签名动作：震屏强度/砸屏类型/特效（signature 字段）
 *
 * 暴力六段时间轴：蓄力 → 掉落（变大）→ 砸屏（震屏+裂纹）→ 碎裂 → 吐字芬芳 → 归位
 */

export type PetLevel = 1 | 2 | 3 | 4;

export interface PetPhysics {
  /** DOM 尺寸（px）*/
  petSize: number;
  /** matter.js 圆形刚体半径 */
  bodyRadius: number;
  /** 弹性 0-1 */
  restitution: number;
  /** 摩擦 */
  friction: number;
  /** 空气阻力（飞龙极高=飘）*/
  frictionAir: number;
  /** 密度（影响惯性）*/
  density: number;
}

export interface PetTimeline {
  /** 段1 蓄力 ms */
  crouch: number;
  /** 段2 掉落 ms */
  fall: number;
  /** 段3 砸屏 ms */
  smash: number;
  /** 段4 碎裂 ms */
  shatter: number;
  /** 段5 吐字气泡停留 ms */
  bubble: number;
  /** 段6 反向归位 ms */
  return: number;
}

export interface PetSignature {
  shakePx: number;
  smashCount: number;
  smashType: 'punch' | 'roar' | 'fireball';
  hasFireAura: boolean;
  hasShockwave: boolean;
}

/** 3D 程序化几何配置（替代旧 Lottie 渲染） */
export interface Pet3DConfig {
  /** 主色调 (hex) */
  primaryColor: string;
  /** 辅色调 (hex) */
  secondaryColor: string;
  /** 发光色 (hex) — 眼睛 + charge 动画 */
  glowColor: string;
  /** 几何类型（程序化 low-poly 动物轮廓） */
  geometryType: 'rat' | 'cat' | 'lion' | 'dragon';
  /** idle 呼吸频率 (Hz) */
  idleBreathFreq: number;
  /** idle 呼吸幅度 (scale factor, 0.02=2%) */
  idleBreathAmp: number;
  /** idle bobbing 幅度 (px) */
  idleBobAmp: number;
  /** idle bobbing 频率 (Hz) */
  idleBobFreq: number;
}

export interface PetSpec {
  level: PetLevel;
  name: 'hamster' | 'cat' | 'lion' | 'dragon';
  /** 中文名 */
  displayName: string;
  /** emoji 兜底（设置项 UI、托盘）*/
  emoji: string;
  /** 3D 程序化渲染配置 */
  pet3D: Pet3DConfig;
  physics: PetPhysics;
  timeline: PetTimeline;
  signature: PetSignature;
  signaturePhrases: string[];
}

// ============================================================
// Lv1 · 黑暗鼠王
// ============================================================
const HAMSTER: PetSpec = {
  level: 1,
  name: 'hamster',
  displayName: '黑暗鼠王',
  emoji: '🐹',
  pet3D: {
    primaryColor: '#4C1D95',
    secondaryColor: '#7C3AED',
    glowColor: '#A78BFA',
    geometryType: 'rat',
    idleBreathFreq: 0.9,
    idleBreathAmp: 0.025,
    idleBobAmp: 1.5,
    idleBobFreq: 0.6,
  },
  physics: {
    petSize: 44,
    bodyRadius: 22,
    restitution: 0.55,
    friction: 0.08,
    frictionAir: 0.012,
    density: 0.0008,
  },
  timeline: {
    crouch: 180,
    fall: 1100,
    smash: 900,
    shatter: 1100,
    bubble: 4200,
    return: 1100,
  },
  signature: {
    shakePx: 4,
    smashCount: 2,
    smashType: 'punch',
    hasFireAura: false,
    hasShockwave: false,
  },
  signaturePhrases: [
    '阴沟里也是要专心的，凡人。',
    '别低估啮齿之牙，它能咬穿你的拖延。',
    '鼠王自下水道来，命令你站起来。',
    '红眼盯着你了，再敢划水试试？',
  ],
};

// ============================================================
// Lv2 · 夜行黑猫（基线，向后兼容现状）
// ============================================================
const CAT: PetSpec = {
  level: 2,
  name: 'cat',
  displayName: '夜行黑猫',
  emoji: '🐱',
  pet3D: {
    primaryColor: '#065F46',
    secondaryColor: '#10B981',
    glowColor: '#6EE7B7',
    geometryType: 'cat',
    idleBreathFreq: 0.7,
    idleBreathAmp: 0.03,
    idleBobAmp: 2.0,
    idleBobFreq: 0.5,
  },
  physics: {
    petSize: 56,
    bodyRadius: 28,
    restitution: 0.42,
    friction: 0.06,
    frictionAir: 0.018,
    density: 0.0012,
  },
  timeline: {
    crouch: 220,
    fall: 1300,
    smash: 1100,
    shatter: 1300,
    bubble: 4200,
    return: 1300,
  },
  signature: {
    shakePx: 8,
    smashCount: 3,
    smashType: 'punch',
    hasFireAura: false,
    hasShockwave: false,
  },
  signaturePhrases: [
    '夜里看见的眼睛，是为你准备的。',
    '猎手不打瞌睡的目标，所以站起来。',
    '本猫的爪子已经磨好了。',
    '别再装作没看见键盘上的灰。',
  ],
};

// ============================================================
// Lv3 · 战吼雄狮
// ============================================================
const LION: PetSpec = {
  level: 3,
  name: 'lion',
  displayName: '战吼雄狮',
  emoji: '🦁',
  pet3D: {
    primaryColor: '#92400E',
    secondaryColor: '#F59E0B',
    glowColor: '#FBBF24',
    geometryType: 'lion',
    idleBreathFreq: 0.5,
    idleBreathAmp: 0.035,
    idleBobAmp: 2.5,
    idleBobFreq: 0.4,
  },
  physics: {
    petSize: 84,
    bodyRadius: 42,
    restitution: 0.25,
    friction: 0.10,
    frictionAir: 0.020,
    density: 0.0022,
  },
  timeline: {
    crouch: 280,
    fall: 1500,
    smash: 1400,
    shatter: 1600,
    bubble: 4500,
    return: 1500,
  },
  signature: {
    shakePx: 16,
    smashCount: 2,
    smashType: 'roar',
    hasFireAura: false,
    hasShockwave: true,
  },
  signaturePhrases: [
    '吼——草原的法则：弱者休息，强者也要休息。',
    '本王的吼声已撕裂屏幕，亦能撕裂你的拖延。',
    '凡人，跪下并停止工作！',
    '咆哮震碎屏幕——这是来自百兽之王的命令。',
  ],
};

// ============================================================
// Lv4 · 炼狱飞龙
// ============================================================
const DRAGON: PetSpec = {
  level: 4,
  name: 'dragon',
  displayName: '炼狱飞龙',
  emoji: '🐉',
  pet3D: {
    primaryColor: '#581C87',
    secondaryColor: '#C084FC',
    glowColor: '#E879F9',
    geometryType: 'dragon',
    idleBreathFreq: 0.4,
    idleBreathAmp: 0.04,
    idleBobAmp: 3.0,
    idleBobFreq: 0.35,
  },
  physics: {
    petSize: 90,
    bodyRadius: 38,
    restitution: 0.18,
    friction: 0.04,
    frictionAir: 0.060,
    density: 0.0009,
  },
  timeline: {
    crouch: 320,
    fall: 1700,
    smash: 1500,
    shatter: 1900,
    bubble: 5000,
    return: 1700,
  },
  signature: {
    shakePx: 12,
    smashCount: 3,
    smashType: 'fireball',
    hasFireAura: true,
    hasShockwave: false,
  },
  signaturePhrases: [
    '龙息所至，键盘焚毁。立即休息。',
    '凡人，何德何能让本龙亲自下凡？',
    '炼狱之火只焚烧拖延者——是你？',
    '振翅一击，工作时间到此为止。',
  ],
};

// ============================================================
// 公开访问入口
// ============================================================

const ALL_SPECS: Record<PetLevel, PetSpec> = {
  1: HAMSTER,
  2: CAT,
  3: LION,
  4: DRAGON,
};

export function getPetSpec(level: PetLevel): PetSpec {
  return ALL_SPECS[level] || CAT;
}

export function getAllPetSpecs(): PetSpec[] {
  return [HAMSTER, CAT, LION, DRAGON];
}

export function isValidPetLevel(level: unknown): level is PetLevel {
  return level === 1 || level === 2 || level === 3 || level === 4;
}

/** 默认等级（向后兼容现状黑猫行为）*/
export const DEFAULT_PET_LEVEL: PetLevel = 2;
