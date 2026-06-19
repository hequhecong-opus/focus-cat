/**
 * Spirit Pet System — 灵宠变身渲染系统
 *
 * 核心职责：
 * 1. 生成内联 Three.js + GSAP + 自定义 Shader 的 HTML/JS 代码
 * 2. 管理灵宠变身生命周期（触发 → 生长morph → idle → 收缩）
 * 3. 通过 executeJavaScript 注入 notchWindow 执行
 *
 * 设计原则：
 * - Three.js WebGLRenderer alpha=true，透明窗口兼容
 * - 所有资源内联（npm 依赖读取），禁止 CDN
 * - GSAP Timeline 编排动画，确保 60fps
 * - 直接缩放+形态渐变实现 Q版→灵宠的连续变换（无粒子散射）
 */

import path from 'path';
import fs from 'fs';
import { PetLevel } from '../shared/pet-spec';
import { SpiritPetMorphSpec, getSpiritPetSpec, getSpiritMorphTotalMs } from '../shared/spirit-pet-spec';

/**
 * 读取 Three.js 和 GSAP 的内联脚本
 * Three.js r170+ 仅提供 CJS 格式，需要 IIFE 包装使其在浏览器 script 标签中可用
 * （与现有 matter.js/lottie-web 内联方式一致）
 */
export function loadSpiritPetScripts(): { threeScript: string; gsapScript: string } {
  const threePath = path.join(
    __dirname, '..', '..', 'node_modules', 'three', 'build', 'three.cjs'
  );
  const gsapPath = path.join(
    __dirname, '..', '..', 'node_modules', 'gsap', 'dist', 'gsap.min.js'
  );

  let threeScript = '';
  let gsapScript = '';

  try {
    const rawCjs = fs.readFileSync(threePath, 'utf-8');
    // 包装 CJS 为浏览器 IIFE，将 exports 挂载到 window.THREE
    threeScript = `window.THREE = (function() {
  var exports = {};
  var module = { exports: exports };
  ${rawCjs}
  return module.exports;
})(); void 0;`;
  } catch (err) {
    console.error('[SpiritPet] Failed to load three.js:', err);
  }

  try {
    gsapScript = fs.readFileSync(gsapPath, 'utf-8');
  } catch (err) {
    console.error('[SpiritPet] Failed to load gsap:', err);
  }

  return { threeScript, gsapScript };
}

/**
 * 生成灵宠变身的内联 JavaScript 代码（注入到 notchWindow 执行）
 * 动画方式：Q版形态直接膨胀生长为灵宠（连续体积变换+形态渐变），无粒子散射
 */
export function buildSpiritPetInlineJS(
  screenW: number,
  screenH: number,
  spec: SpiritPetMorphSpec
): string {
  return `
(function() {
  'use strict';

  // ===== 灵宠变身系统初始化 =====
  if (window.__spiritPetActive) return; // 防重入

  const THREE = window.THREE;
  const gsap = window.gsap;
  if (!THREE || !gsap) {
    console.error('[SpiritPet] THREE or gsap not available');
    return;
  }

  window.__spiritPetActive = true;
  const SCREEN_W = ${screenW};
  const SCREEN_H = ${screenH};
  const SPEC = ${JSON.stringify(spec)};

  // 计算灵宠目标尺寸
  const TARGET_SIZE = Math.min(SCREEN_W, SCREEN_H) * SPEC.screenRatio;

  // ===== 创建 Three.js 场景 =====
  const canvas = document.createElement('canvas');
  canvas.id = 'spiritPetCanvas';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:9999;background:transparent;';
  document.body.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({
    canvas: canvas,
    alpha: true,
    premultipliedAlpha: false,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setSize(SCREEN_W, SCREEN_H);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(
    -SCREEN_W / 2, SCREEN_W / 2,
    SCREEN_H / 2, -SCREEN_H / 2,
    0.1, 1000
  );
  camera.position.z = 500;

  // ===== 颜色工具 =====
  function hexToVec3(hex) {
    const c = new THREE.Color(hex);
    return new THREE.Vector3(c.r, c.g, c.b);
  }

  // ===== 生成 Q版紧凑形态（小尺寸初始点阵）=====
  function generateQVersionGeometry(count, compactSize) {
    const points = new Float32Array(count * 3);
    // Q版形态：紧凑球状分布，80%在表面壳层（看起来实体），20%在内部
    for (let i = 0; i < count; i++) {
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      // 表面加权：大部分粒子集中在外壳
      const surfaceBias = Math.random() < 0.8
        ? 0.75 + Math.random() * 0.25  // 外壳 75%-100%
        : Math.random() * 0.75;         // 内部 0-75%
      const r = compactSize * surfaceBias;
      points[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      points[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.85;
      points[i * 3 + 2] = r * Math.cos(phi) * 0.4;
    }
    return points;
  }

  // ===== 生成灵宠目标几何（程序化轮廓采样，表面加权）=====
  function generateSpiritGeometry(type, detail, size) {
    // 确保生成足够多的点覆盖 particleCount
    const targetCount = Math.max(detail * 80, SPEC.particleCount + 500);
    const points = [];
    const halfSize = size / 2;

    switch(type) {
      case 'rat': {
        for (let i = 0; i < targetCount; i++) {
          const theta = Math.random() * Math.PI * 2;
          const phi = Math.random() * Math.PI;
          const bodyW = halfSize * 0.6;
          const bodyH = halfSize * 0.8;
          let x = bodyW * Math.sin(phi) * Math.cos(theta);
          let y = bodyH * Math.cos(phi) * 0.7;
          let z = bodyW * 0.3 * Math.sin(phi) * Math.sin(theta);
          if (Math.random() < 0.1) {
            const side = Math.random() < 0.5 ? -1 : 1;
            x = side * halfSize * 0.3 + (Math.random() - 0.5) * 20;
            y = halfSize * 0.6 + Math.random() * halfSize * 0.25;
            z = (Math.random() - 0.5) * 15;
          }
          if (Math.random() < 0.08) {
            const t = Math.random();
            x = halfSize * 0.5 * Math.sin(t * 3) * (1 - t);
            y = -halfSize * 0.5 - t * halfSize * 0.4;
            z = (Math.random() - 0.5) * 10;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'panther': {
        for (let i = 0; i < targetCount; i++) {
          const t = Math.random();
          const bodyLen = halfSize * 1.2;
          const bodyH = halfSize * 0.45;
          let x = (t - 0.5) * bodyLen * 2;
          let y = (Math.random() - 0.5) * bodyH;
          let z = (Math.random() - 0.5) * bodyH * 0.6;
          if (Math.random() < 0.12) {
            x = halfSize * 0.6 + Math.random() * halfSize * 0.15;
            y = bodyH * 0.3 + (Math.random() - 0.5) * halfSize * 0.25;
            z = (Math.random() - 0.5) * halfSize * 0.2;
          }
          if (Math.random() < 0.1) {
            const tt = Math.random();
            x = -halfSize * 0.6 - tt * halfSize * 0.5;
            y = halfSize * 0.1 * Math.sin(tt * Math.PI * 2);
            z = (Math.random() - 0.5) * 15;
          }
          if (Math.random() < 0.08) {
            const legX = (Math.random() - 0.5) * bodyLen;
            x = legX;
            y = -bodyH - Math.random() * halfSize * 0.3;
            z = (Math.random() < 0.5 ? -1 : 1) * halfSize * 0.15;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'lion': {
        for (let i = 0; i < targetCount; i++) {
          const theta = Math.random() * Math.PI * 2;
          const phi = Math.random() * Math.PI;
          const bodyR = halfSize * 0.5;
          let x = bodyR * Math.sin(phi) * Math.cos(theta);
          let y = bodyR * Math.cos(phi) * 0.7;
          let z = bodyR * 0.4 * Math.sin(phi) * Math.sin(theta);
          if (Math.random() < 0.2) {
            const maneAngle = Math.random() * Math.PI * 2;
            const maneR = halfSize * 0.35 + Math.random() * halfSize * 0.2;
            x = Math.cos(maneAngle) * maneR * 0.8;
            y = halfSize * 0.35 + Math.sin(maneAngle) * maneR * 0.6;
            z = (Math.random() - 0.5) * halfSize * 0.3;
          }
          if (Math.random() < 0.1) {
            x = (Math.random() - 0.5) * bodyR * 1.5;
            y = -bodyR - Math.random() * halfSize * 0.35;
            z = (Math.random() < 0.5 ? -1 : 1) * halfSize * 0.2;
          }
          points.push(x, y, z);
        }
        break;
      }
      case 'dragon': {
        for (let i = 0; i < targetCount; i++) {
          const t = Math.random();
          let x = (t - 0.5) * halfSize * 1.5;
          let y = Math.sin(t * Math.PI * 1.5) * halfSize * 0.3;
          let z = (Math.random() - 0.5) * halfSize * 0.3;
          if (Math.random() < 0.25) {
            const side = Math.random() < 0.5 ? -1 : 1;
            const wingT = Math.random();
            x = side * (halfSize * 0.3 + wingT * halfSize * 0.7);
            y = halfSize * 0.15 - wingT * halfSize * 0.3 + (Math.random() - 0.5) * 20;
            z = (Math.random() - 0.5) * halfSize * 0.1;
          }
          if (Math.random() < 0.08) {
            x = halfSize * 0.6 + (Math.random() - 0.5) * halfSize * 0.2;
            y = halfSize * 0.25 + Math.random() * halfSize * 0.2;
            z = (Math.random() - 0.5) * halfSize * 0.15;
          }
          if (Math.random() < 0.08) {
            const tt = Math.random();
            x = -halfSize * 0.5 - tt * halfSize * 0.6;
            y = -halfSize * 0.1 - tt * halfSize * 0.2 + Math.sin(tt * 4) * 15;
            z = Math.sin(tt * Math.PI) * 20;
          }
          points.push(x, y, z);
        }
        break;
      }
    }
    return new Float32Array(points);
  }

  // ===== 直接形态渐变 Shader（无散射，从紧凑态直接 morph 到目标态）=====
  const vertexShader = \`
    uniform float uMorphProgress;
    uniform float uTime;
    uniform float uPointSize;
    uniform float uScale;
    attribute vec3 aTargetPosition;
    attribute float aDelay;
    attribute float aRandom;
    varying float vAlpha;
    varying float vRandom;
    varying float vProgress;

    void main() {
      // 每个粒子有微小延迟，制造波浪式生长感
      float adjustedProgress = smoothstep(aDelay * 0.15, aDelay * 0.15 + 0.7, uMorphProgress);

      // 直接从起始位置 morph 到目标位置（无散射中间态）
      vec3 morphed = mix(position, aTargetPosition, adjustedProgress);

      // 轻微有机扰动（生长过程中的微颤，非飞散）
      float growTurbulence = (1.0 - adjustedProgress) * 5.0 * uMorphProgress;
      morphed.x += sin(uTime * 1.5 + aRandom * 6.28) * growTurbulence;
      morphed.y += cos(uTime * 1.2 + aRandom * 3.14) * growTurbulence;

      // 整体缩放（从小到大连续膨胀）
      morphed *= uScale;

      vAlpha = 0.3 + 0.7 * adjustedProgress;
      vRandom = aRandom;
      vProgress = adjustedProgress;

      vec4 mvPosition = modelViewMatrix * vec4(morphed, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      // 粒子大小随 morph 进度增大（生长感）
      gl_PointSize = uPointSize * (0.6 + 0.8 * adjustedProgress) * (300.0 / -mvPosition.z);
    }
  \`;

  const fragmentShader = \`
    uniform vec3 uPrimaryColor;
    uniform vec3 uSecondaryColor;
    uniform vec3 uGlowColor;
    uniform float uGlowIntensity;
    uniform float uMorphProgress;
    uniform float uTime;
    varying float vAlpha;
    varying float vRandom;
    varying float vProgress;

    void main() {
      vec2 center = gl_PointCoord - 0.5;
      float dist = length(center);
      if (dist > 0.5) discard;

      // 柔和高斯衰减（中心浓密实体 + 边缘轻柔散开）
      float gaussian = exp(-dist * dist * 8.0);
      // 内核实体层（中心 30% 区域几乎不透明）
      float coreSolid = smoothstep(0.3, 0.0, dist);
      float radialAlpha = mix(gaussian, 1.0, coreSolid * 0.6);

      // 颜色：随进度从 primary 渐变到 secondary，加入深度感
      vec3 baseColor = mix(uPrimaryColor, uSecondaryColor, vProgress * 0.6 + vRandom * 0.4);
      // 中心提亮（模拟次表面散射光感）
      vec3 brightCore = baseColor + vec3(0.15) * coreSolid;

      // 发光：morph 进度越高越亮，边缘辉光
      float glowFactor = uGlowIntensity * vProgress * gaussian;
      vec3 finalColor = brightCore + uGlowColor * glowFactor * 0.35;

      // 微脉冲 + 邻近粒子闪烁差异
      float pulse = 0.92 + 0.08 * sin(uTime * 1.8 + vRandom * 6.28);

      // 总透明度：高密度填充感
      float alpha = radialAlpha * vAlpha * pulse;
      // morph 完成后整体更不透明（实体感）
      alpha *= (0.7 + 0.3 * vProgress);

      gl_FragColor = vec4(finalColor, alpha);
    }
  \`;

  // ===== 环绕粒子 Shader (idle态的光点环绕) =====
  const ambientVertexShader = \`
    uniform float uTime;
    uniform float uOrbitSpeed;
    uniform float uFloatAmp;
    attribute float aAngle;
    attribute float aRadius;
    attribute float aSpeed;
    attribute float aPhase;
    varying float vBrightness;

    void main() {
      float angle = aAngle + uTime * aSpeed * uOrbitSpeed;
      float r = aRadius + sin(uTime * 0.5 + aPhase) * 20.0;
      vec3 pos = vec3(
        cos(angle) * r,
        sin(angle) * r * 0.6 + sin(uTime * 0.8 + aPhase) * uFloatAmp,
        sin(angle * 0.7 + uTime * 0.3) * r * 0.2
      );
      vBrightness = 0.5 + 0.5 * sin(uTime * 2.0 + aPhase);
      vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      gl_PointSize = (2.0 + vBrightness * 2.0) * (300.0 / -mvPosition.z);
    }
  \`;

  const ambientFragmentShader = \`
    uniform vec3 uGlowColor;
    uniform float uOpacity;
    varying float vBrightness;

    void main() {
      vec2 center = gl_PointCoord - 0.5;
      float dist = length(center);
      if (dist > 0.5) discard;
      float alpha = smoothstep(0.5, 0.0, dist) * vBrightness * uOpacity;
      gl_FragColor = vec4(uGlowColor, alpha);
    }
  \`;

  // ===== 构建粒子系统 =====
  const particleCount = SPEC.particleCount;
  const targetPositions = generateSpiritGeometry(
    SPEC.geometryType, SPEC.geometryDetail, TARGET_SIZE
  );

  // 确保数量一致
  const actualCount = Math.min(particleCount, Math.floor(targetPositions.length / 3));

  // Q版初始形态：紧凑球状，尺寸为目标的 1/8
  const compactSize = TARGET_SIZE * 0.12;
  const startPositions = generateQVersionGeometry(actualCount, compactSize);

  const delays = new Float32Array(actualCount);
  const randoms = new Float32Array(actualCount);
  for (let i = 0; i < actualCount; i++) {
    delays[i] = Math.random();
    randoms[i] = Math.random();
  }

  // 裁剪 targetPositions 到 actualCount
  const trimmedTarget = new Float32Array(actualCount * 3);
  for (let i = 0; i < actualCount * 3; i++) {
    trimmedTarget[i] = targetPositions[i] || 0;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(startPositions, 3));
  geometry.setAttribute('aTargetPosition', new THREE.BufferAttribute(trimmedTarget, 3));
  geometry.setAttribute('aDelay', new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute('aRandom', new THREE.BufferAttribute(randoms, 1));

  const material = new THREE.ShaderMaterial({
    vertexShader: vertexShader,
    fragmentShader: fragmentShader,
    uniforms: {
      uMorphProgress: { value: 0.0 },
      uTime: { value: 0.0 },
      uPointSize: { value: SPEC.particleBaseSize },
      uScale: { value: 0.3 },  // 从小开始
      uPrimaryColor: { value: hexToVec3(SPEC.primaryColor) },
      uSecondaryColor: { value: hexToVec3(SPEC.secondaryColor) },
      uGlowColor: { value: hexToVec3(SPEC.glowColor) },
      uGlowIntensity: { value: SPEC.glowIntensity },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const particles = new THREE.Points(geometry, material);
  particles.position.set(0, 0, 0);
  scene.add(particles);

  // ===== 环绕粒子 (idle态) =====
  const ambientCount = SPEC.ambientParticleCount;
  const ambientGeom = new THREE.BufferGeometry();
  const ambAngles = new Float32Array(ambientCount);
  const ambRadii = new Float32Array(ambientCount);
  const ambSpeeds = new Float32Array(ambientCount);
  const ambPhases = new Float32Array(ambientCount);
  const ambPositions = new Float32Array(ambientCount * 3);

  for (let i = 0; i < ambientCount; i++) {
    ambAngles[i] = Math.random() * Math.PI * 2;
    ambRadii[i] = TARGET_SIZE * 0.4 + Math.random() * TARGET_SIZE * 0.3;
    ambSpeeds[i] = 0.3 + Math.random() * 0.7;
    ambPhases[i] = Math.random() * Math.PI * 2;
    ambPositions[i * 3] = 0;
    ambPositions[i * 3 + 1] = 0;
    ambPositions[i * 3 + 2] = 0;
  }

  ambientGeom.setAttribute('position', new THREE.BufferAttribute(ambPositions, 3));
  ambientGeom.setAttribute('aAngle', new THREE.BufferAttribute(ambAngles, 1));
  ambientGeom.setAttribute('aRadius', new THREE.BufferAttribute(ambRadii, 1));
  ambientGeom.setAttribute('aSpeed', new THREE.BufferAttribute(ambSpeeds, 1));
  ambientGeom.setAttribute('aPhase', new THREE.BufferAttribute(ambPhases, 1));

  const ambientMaterial = new THREE.ShaderMaterial({
    vertexShader: ambientVertexShader,
    fragmentShader: ambientFragmentShader,
    uniforms: {
      uTime: { value: 0.0 },
      uOrbitSpeed: { value: SPEC.idleAnimation.orbitSpeed },
      uFloatAmp: { value: SPEC.idleAnimation.floatAmp },
      uGlowColor: { value: hexToVec3(SPEC.glowColor) },
      uOpacity: { value: 0.0 },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const ambientParticles = new THREE.Points(ambientGeom, ambientMaterial);
  scene.add(ambientParticles);

  // ===== 眼睛发光点 =====
  const eyeGeom = new THREE.BufferGeometry();
  const eyePositions = new Float32Array([
    -TARGET_SIZE * 0.08, TARGET_SIZE * 0.25, 50,
    TARGET_SIZE * 0.08, TARGET_SIZE * 0.25, 50,
  ]);
  eyeGeom.setAttribute('position', new THREE.BufferAttribute(eyePositions, 3));

  const eyeMaterial = new THREE.PointsMaterial({
    size: 12,
    color: new THREE.Color(SPEC.glowColor),
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const eyes = new THREE.Points(eyeGeom, eyeMaterial);
  scene.add(eyes);

  // ===== 渲染循环 =====
  let animating = true;
  let startTime = performance.now();

  function render() {
    if (!animating) return;
    const elapsed = (performance.now() - startTime) / 1000;
    material.uniforms.uTime.value = elapsed;
    ambientMaterial.uniforms.uTime.value = elapsed;

    // 呼吸动画（idle态）
    const breathScale = 1 + Math.sin(elapsed * SPEC.idleAnimation.breathFreq * Math.PI * 2) * SPEC.idleAnimation.breathAmp;
    particles.scale.set(breathScale, breathScale, 1);

    // 眼睛脉冲
    const eyePulse = 0.6 + 0.4 * Math.sin(elapsed * SPEC.idleAnimation.eyePulseFreq * Math.PI * 2);
    eyeMaterial.opacity = eyePulse * material.uniforms.uMorphProgress.value;

    renderer.render(scene, camera);
    requestAnimationFrame(render);
  }
  render();

  // ===== GSAP 动画编排（直接生长，无散射）=====
  const T = SPEC.morphTimeline;
  const tl = gsap.timeline({
    paused: true,
    onComplete: function() {
      shrinkTimeline.play();
    }
  });

  // Phase 1: 形态渐变（Q版紧凑体 → 灵宠轮廓）
  tl.to(material.uniforms.uMorphProgress, {
    value: 1.0,
    duration: T.grow / 1000,
    ease: 'power2.inOut',
  }, 0);

  // Phase 1b: 同步缩放膨胀（小→大，与形态渐变同步）
  tl.to(material.uniforms.uScale, {
    value: 1.0,
    duration: T.grow / 1000,
    ease: 'power2.out',
  }, 0);

  // Phase 2: 环绕粒子淡入（生长尾段）
  tl.to(ambientMaterial.uniforms.uOpacity, {
    value: 0.8,
    duration: T.materialize / 1000,
    ease: 'power2.in',
  }, T.grow * 0.7 / 1000);

  // Phase 3: 展示 idle
  tl.to({}, { duration: T.display / 1000 });

  // 收缩时间轴（反向缩小）
  const shrinkTimeline = gsap.timeline({ paused: true, onComplete: cleanup });

  shrinkTimeline.to(ambientMaterial.uniforms.uOpacity, {
    value: 0,
    duration: 0.3,
    ease: 'power2.out',
  }, 0);

  shrinkTimeline.to(material.uniforms.uScale, {
    value: 0.2,
    duration: T.shrink / 1000 * 0.8,
    ease: 'power3.in',
  }, 0.1);

  shrinkTimeline.to(material.uniforms.uMorphProgress, {
    value: 0,
    duration: T.shrink / 1000 * 0.6,
    ease: 'power2.in',
  }, T.shrink / 1000 * 0.3);

  // 隐藏 Q版 pet
  const petEl = document.getElementById('petCat');
  if (petEl) {
    petEl.style.transition = 'opacity 0.3s';
    petEl.style.opacity = '0';
  }

  // 开始动画（蓄力后触发）
  gsap.delayedCall(T.charge / 1000, function() {
    tl.play();
  });

  // ===== 清理函数 =====
  function cleanup() {
    animating = false;
    if (petEl) {
      petEl.style.opacity = '';
      petEl.style.transition = '';
    }
    geometry.dispose();
    material.dispose();
    ambientGeom.dispose();
    ambientMaterial.dispose();
    eyeGeom.dispose();
    eyeMaterial.dispose();
    renderer.dispose();
    canvas.remove();
    window.__spiritPetActive = false;
    tl.kill();
    shrinkTimeline.kill();
  }

  // ===== 公开 API =====
  window.__spiritPetDismiss = function() {
    tl.pause();
    shrinkTimeline.play();
  };

  window.__spiritPetCleanup = cleanup;
})();
`;
}

/**
 * 获取灵宠变身总时长（用于 notchWindow 调度）
 */
export function getSpiritPetDuration(level: PetLevel): number {
  return getSpiritMorphTotalMs(level);
}
