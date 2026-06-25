/**
 * Pet 3D Renderer — 基础宠物 Three.js 程序化 3D 渲染系统
 *
 * 核心职责：
 * 1. 生成内联 JS 代码（注入 notchWindow 执行），使用 Three.js 程序化几何渲染宠物
 * 2. 宠物以 low-poly 风格 3D 模型呈现（球体+圆锥组合 → 动物轮廓）
 * 3. 包含 idle 动画（呼吸起伏 + bobbing 微动）
 * 4. 提供 charge 蓄力动画 API（连接 spirit-pet morph 系统）
 * 5. 与 matter.js 物理位置同步（跟随 catBody）
 *
 * 设计原则：
 * - 复用 notchWindow 已注入的 window.THREE
 * - WebGLRenderer alpha=true，透明窗口兼容
 * - 所有几何程序化生成，无外部模型文件依赖
 * - 支持 dispose 销毁（setPetLevel 切换时调用）
 */

import { Pet3DConfig } from '../shared/pet-spec';

export interface Pet3DRendererParams {
  screenW: number;
  screenH: number;
  petSize: number;
  pet3D: Pet3DConfig;
}

/**
 * 生成 3D 宠物渲染的内联 JavaScript（注入 notchWindow 执行）
 * 创建一个持久 WebGL Canvas，渲染程序化 3D 宠物，跟随 matter.js catBody 位置
 */
export function buildPet3DInlineJS(params: Pet3DRendererParams): string {
  const { screenW, screenH, petSize, pet3D } = params;

  return `
(function() {
  'use strict';

  // ===== 防重入 =====
  if (window.__pet3DActive) {
    console.warn('[Pet3D] already active, skipping');
    return;
  }

  const THREE = window.THREE;
  if (!THREE) {
    console.error('[Pet3D] THREE not available, aborting');
    return;
  }

  window.__pet3DActive = true;

  // ===== 配置 =====
  const SCREEN_W = ${screenW};
  const SCREEN_H = ${screenH};
  const PET_SIZE = ${petSize};
  const PET_3D = ${JSON.stringify(pet3D)};

  // ===== 创建 WebGL Canvas =====
  const canvas = document.createElement('canvas');
  canvas.id = 'pet3DCanvas';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:50;background:transparent;';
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
    0.1, 2000
  );
  camera.position.z = 500;

  // ===== 灯光 =====
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
  scene.add(ambientLight);

  const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
  dirLight.position.set(50, 80, 100);
  scene.add(dirLight);

  // 从下方打的补光（让底部不全黑）
  const fillLight = new THREE.DirectionalLight(new THREE.Color(PET_3D.glowColor), 0.3);
  fillLight.position.set(0, -50, 50);
  scene.add(fillLight);

  // ===== 材质工具 =====
  function makeMat(color, emissive, emissiveIntensity) {
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      emissive: new THREE.Color(emissive || color),
      emissiveIntensity: emissiveIntensity || 0.1,
      roughness: 0.6,
      metalness: 0.1,
      flatShading: true,
    });
  }

  function makeGlowMat(color) {
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      emissive: new THREE.Color(color),
      emissiveIntensity: 0.8,
      roughness: 0.3,
      metalness: 0.2,
      flatShading: true,
    });
  }

  // ===== 程序化几何 — 4 种动物轮廓 =====
  const petGroup = new THREE.Group();
  const halfSize = PET_SIZE / 2;

  function buildRatGeometry() {
    const g = new THREE.Group();
    const bodyMat = makeMat(PET_3D.primaryColor, PET_3D.secondaryColor, 0.15);
    const eyeMat = makeGlowMat(PET_3D.glowColor);

    // 身体（扁椭圆）
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.55, 12, 8),
      bodyMat
    );
    body.scale.set(1, 0.75, 0.8);
    g.add(body);

    // 头部
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.4, 10, 8),
      bodyMat
    );
    head.position.set(0, halfSize * 0.35, halfSize * 0.2);
    g.add(head);

    // 耳朵
    const earGeo = new THREE.ConeGeometry(halfSize * 0.15, halfSize * 0.22, 6);
    const earL = new THREE.Mesh(earGeo, bodyMat);
    earL.position.set(-halfSize * 0.2, halfSize * 0.6, halfSize * 0.15);
    earL.rotation.z = 0.2;
    g.add(earL);
    const earR = new THREE.Mesh(earGeo, bodyMat);
    earR.position.set(halfSize * 0.2, halfSize * 0.6, halfSize * 0.15);
    earR.rotation.z = -0.2;
    g.add(earR);

    // 眼睛
    const eyeGeo = new THREE.SphereGeometry(halfSize * 0.08, 6, 6);
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(-halfSize * 0.12, halfSize * 0.4, halfSize * 0.52);
    g.add(eyeL);
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(halfSize * 0.12, halfSize * 0.4, halfSize * 0.52);
    g.add(eyeR);

    // 尾巴（细长圆柱）
    const tail = new THREE.Mesh(
      new THREE.CylinderGeometry(halfSize * 0.04, halfSize * 0.02, halfSize * 0.7, 6),
      bodyMat
    );
    tail.position.set(0, -halfSize * 0.1, -halfSize * 0.55);
    tail.rotation.x = -0.8;
    g.add(tail);

    return g;
  }

  function buildCatGeometry() {
    const g = new THREE.Group();
    const bodyMat = makeMat(PET_3D.primaryColor, PET_3D.secondaryColor, 0.2);
    const eyeMat = makeGlowMat(PET_3D.glowColor);

    // 身体
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.5, 12, 10),
      bodyMat
    );
    body.scale.set(1, 0.9, 0.85);
    g.add(body);

    // 头部
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.38, 10, 8),
      bodyMat
    );
    head.position.set(0, halfSize * 0.45, halfSize * 0.15);
    g.add(head);

    // 尖耳
    const earGeo = new THREE.ConeGeometry(halfSize * 0.12, halfSize * 0.28, 4);
    const earL = new THREE.Mesh(earGeo, bodyMat);
    earL.position.set(-halfSize * 0.2, halfSize * 0.75, halfSize * 0.1);
    earL.rotation.z = 0.15;
    g.add(earL);
    const earR = new THREE.Mesh(earGeo, bodyMat);
    earR.position.set(halfSize * 0.2, halfSize * 0.75, halfSize * 0.1);
    earR.rotation.z = -0.15;
    g.add(earR);

    // 眼睛（猫眼竖瞳效果 — 用亮色球）
    const eyeGeo = new THREE.SphereGeometry(halfSize * 0.07, 6, 6);
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(-halfSize * 0.13, halfSize * 0.5, halfSize * 0.45);
    g.add(eyeL);
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(halfSize * 0.13, halfSize * 0.5, halfSize * 0.45);
    g.add(eyeR);

    // 翘尾巴
    const tailGeo = new THREE.CylinderGeometry(halfSize * 0.05, halfSize * 0.03, halfSize * 0.8, 6);
    const tail = new THREE.Mesh(tailGeo, bodyMat);
    tail.position.set(0, halfSize * 0.15, -halfSize * 0.55);
    tail.rotation.x = -1.2;
    tail.rotation.z = 0.3;
    g.add(tail);

    // 前爪（两个小球）
    const pawGeo = new THREE.SphereGeometry(halfSize * 0.1, 6, 6);
    const pawL = new THREE.Mesh(pawGeo, bodyMat);
    pawL.position.set(-halfSize * 0.2, -halfSize * 0.4, halfSize * 0.2);
    g.add(pawL);
    const pawR = new THREE.Mesh(pawGeo, bodyMat);
    pawR.position.set(halfSize * 0.2, -halfSize * 0.4, halfSize * 0.2);
    g.add(pawR);

    return g;
  }

  function buildLionGeometry() {
    const g = new THREE.Group();
    const bodyMat = makeMat(PET_3D.primaryColor, PET_3D.secondaryColor, 0.2);
    const maneMat = makeMat(PET_3D.secondaryColor, PET_3D.glowColor, 0.3);
    const eyeMat = makeGlowMat(PET_3D.glowColor);

    // 身体（大球）
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.55, 14, 10),
      bodyMat
    );
    body.scale.set(1.1, 0.85, 0.9);
    g.add(body);

    // 头部
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.4, 10, 8),
      bodyMat
    );
    head.position.set(0, halfSize * 0.4, halfSize * 0.2);
    g.add(head);

    // 鬃毛（多个球环绕头部）
    const maneGeo = new THREE.SphereGeometry(halfSize * 0.18, 6, 6);
    for (let i = 0; i < 10; i++) {
      const angle = (i / 10) * Math.PI * 2;
      const mane = new THREE.Mesh(maneGeo, maneMat);
      mane.position.set(
        Math.cos(angle) * halfSize * 0.38,
        halfSize * 0.4 + Math.sin(angle) * halfSize * 0.35,
        halfSize * 0.15
      );
      g.add(mane);
    }

    // 眼睛
    const eyeGeo = new THREE.SphereGeometry(halfSize * 0.08, 6, 6);
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(-halfSize * 0.14, halfSize * 0.45, halfSize * 0.52);
    g.add(eyeL);
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(halfSize * 0.14, halfSize * 0.45, halfSize * 0.52);
    g.add(eyeR);

    // 前腿
    const legGeo = new THREE.CylinderGeometry(halfSize * 0.09, halfSize * 0.07, halfSize * 0.4, 6);
    const legFL = new THREE.Mesh(legGeo, bodyMat);
    legFL.position.set(-halfSize * 0.25, -halfSize * 0.5, halfSize * 0.15);
    g.add(legFL);
    const legFR = new THREE.Mesh(legGeo, bodyMat);
    legFR.position.set(halfSize * 0.25, -halfSize * 0.5, halfSize * 0.15);
    g.add(legFR);

    // 尾巴
    const tail = new THREE.Mesh(
      new THREE.CylinderGeometry(halfSize * 0.06, halfSize * 0.04, halfSize * 0.6, 6),
      bodyMat
    );
    tail.position.set(0, 0, -halfSize * 0.6);
    tail.rotation.x = -0.9;
    g.add(tail);

    return g;
  }

  function buildDragonGeometry() {
    const g = new THREE.Group();
    const bodyMat = makeMat(PET_3D.primaryColor, PET_3D.secondaryColor, 0.25);
    const wingMat = makeMat(PET_3D.secondaryColor, PET_3D.glowColor, 0.4);
    const eyeMat = makeGlowMat(PET_3D.glowColor);

    // 身体（纺锤形）
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.45, 12, 10),
      bodyMat
    );
    body.scale.set(1.3, 0.8, 0.8);
    g.add(body);

    // 头部
    const head = new THREE.Mesh(
      new THREE.SphereGeometry(halfSize * 0.3, 8, 8),
      bodyMat
    );
    head.position.set(halfSize * 0.3, halfSize * 0.35, halfSize * 0.1);
    g.add(head);

    // 角
    const hornGeo = new THREE.ConeGeometry(halfSize * 0.06, halfSize * 0.25, 5);
    const hornL = new THREE.Mesh(hornGeo, wingMat);
    hornL.position.set(halfSize * 0.2, halfSize * 0.6, halfSize * 0.05);
    hornL.rotation.z = 0.3;
    g.add(hornL);
    const hornR = new THREE.Mesh(hornGeo, wingMat);
    hornR.position.set(halfSize * 0.4, halfSize * 0.6, halfSize * 0.05);
    hornR.rotation.z = -0.3;
    g.add(hornR);

    // 眼睛
    const eyeGeo = new THREE.SphereGeometry(halfSize * 0.07, 6, 6);
    const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
    eyeL.position.set(halfSize * 0.2, halfSize * 0.4, halfSize * 0.35);
    g.add(eyeL);
    const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
    eyeR.position.set(halfSize * 0.4, halfSize * 0.4, halfSize * 0.35);
    g.add(eyeR);

    // 翅膀（平面三角形）
    const wingShape = new THREE.Shape();
    wingShape.moveTo(0, 0);
    wingShape.lineTo(-halfSize * 0.7, halfSize * 0.4);
    wingShape.lineTo(-halfSize * 0.3, -halfSize * 0.1);
    wingShape.closePath();
    const wingExtrudeGeo = new THREE.ExtrudeGeometry(wingShape, { depth: 2, bevelEnabled: false });
    const wingL = new THREE.Mesh(wingExtrudeGeo, wingMat);
    wingL.position.set(-halfSize * 0.3, halfSize * 0.15, 0);
    wingL.rotation.y = 0.3;
    g.add(wingL);

    const wingShape2 = new THREE.Shape();
    wingShape2.moveTo(0, 0);
    wingShape2.lineTo(halfSize * 0.7, halfSize * 0.4);
    wingShape2.lineTo(halfSize * 0.3, -halfSize * 0.1);
    wingShape2.closePath();
    const wingExtrudeGeo2 = new THREE.ExtrudeGeometry(wingShape2, { depth: 2, bevelEnabled: false });
    const wingR = new THREE.Mesh(wingExtrudeGeo2, wingMat);
    wingR.position.set(halfSize * 0.3, halfSize * 0.15, 0);
    wingR.rotation.y = -0.3;
    g.add(wingR);

    // 尾巴（弯曲效果 — 多段圆柱）
    const tailMat = bodyMat;
    let tx = -halfSize * 0.4, ty = -halfSize * 0.1, tz = -halfSize * 0.1;
    for (let i = 0; i < 4; i++) {
      const seg = new THREE.Mesh(
        new THREE.CylinderGeometry(halfSize * (0.08 - i * 0.015), halfSize * (0.07 - i * 0.015), halfSize * 0.2, 5),
        tailMat
      );
      seg.position.set(tx, ty, tz);
      seg.rotation.z = 0.4 + i * 0.2;
      g.add(seg);
      tx -= halfSize * 0.15;
      ty -= halfSize * 0.05;
    }

    return g;
  }

  // 根据类型构建对应几何
  switch (PET_3D.geometryType) {
    case 'rat': petGroup.add(buildRatGeometry()); break;
    case 'cat': petGroup.add(buildCatGeometry()); break;
    case 'lion': petGroup.add(buildLionGeometry()); break;
    case 'dragon': petGroup.add(buildDragonGeometry()); break;
  }

  // 初始位置设在屏幕外（等 matter.js 给位置后才显示）
  petGroup.position.set(-200, -200, 0);
  petGroup.visible = false;
  scene.add(petGroup);

  // ===== 渲染循环 =====
  let animating = true;
  let startTime = performance.now();
  let isCharging = false;
  let chargeStartTime = 0;
  let chargeDuration = 0;
  let chargeCallback = null;

  function render() {
    if (!animating) return;
    const elapsed = (performance.now() - startTime) / 1000;

    // idle 动画
    if (!isCharging && petGroup.visible) {
      // 呼吸（Y 轴缩放脉冲）
      const breathScale = 1 + Math.sin(elapsed * PET_3D.idleBreathFreq * Math.PI * 2) * PET_3D.idleBreathAmp;
      petGroup.scale.set(breathScale, breathScale, breathScale);

      // Bobbing（Y 轴微浮动）
      const bob = Math.sin(elapsed * PET_3D.idleBobFreq * Math.PI * 2) * PET_3D.idleBobAmp;
      petGroup.position.y = (petGroup.__baseY || 0) + bob;

      // 轻微旋转摇摆
      petGroup.rotation.z = Math.sin(elapsed * 0.3) * 0.02;
      petGroup.rotation.y = Math.sin(elapsed * 0.2) * 0.1;
    }

    // 蓄力动画（charge → morph 过渡）
    if (isCharging) {
      const chargeElapsed = (performance.now() - chargeStartTime) / chargeDuration;
      const progress = Math.min(chargeElapsed, 1.0);

      // 颤抖（高频低幅随机位移）
      const trembleAmp = progress * 3;
      petGroup.position.x = (petGroup.__baseX || 0) + (Math.random() - 0.5) * trembleAmp;
      petGroup.position.y = (petGroup.__baseY || 0) + (Math.random() - 0.5) * trembleAmp;

      // 发光增强（遍历所有 MeshStandardMaterial 增加 emissiveIntensity）
      petGroup.traverse(function(child) {
        if (child.isMesh && child.material && child.material.emissiveIntensity !== undefined) {
          child.material.emissiveIntensity = 0.1 + progress * 2.0;
        }
      });

      // 缩小（后半段快速缩小）
      if (progress > 0.6) {
        const shrinkP = (progress - 0.6) / 0.4;
        const s = 1.0 - shrinkP * 0.7;
        petGroup.scale.set(s, s, s);
      }

      // 完成
      if (progress >= 1.0) {
        isCharging = false;
        petGroup.visible = false;
        // 恢复材质
        petGroup.traverse(function(child) {
          if (child.isMesh && child.material && child.material.emissiveIntensity !== undefined) {
            child.material.emissiveIntensity = 0.1;
          }
        });
        petGroup.scale.set(1, 1, 1);
        if (chargeCallback) {
          chargeCallback();
          chargeCallback = null;
        }
      }
    }

    renderer.render(scene, camera);
    requestAnimationFrame(render);
  }
  render();

  // ===== Public API =====

  /** 更新宠物 3D 位置（由 matter.js tick 调用），坐标为屏幕像素 */
  window.__pet3DSetPosition = function(x, y, angle) {
    // Three.js 正交相机坐标系：原点在屏幕中心，Y 向上
    petGroup.__baseX = x - SCREEN_W / 2;
    petGroup.__baseY = -(y - SCREEN_H / 2);
    petGroup.position.x = petGroup.__baseX;
    petGroup.position.y = petGroup.__baseY;
    petGroup.rotation.z = -angle;
  };

  /** 显示/隐藏宠物 */
  window.__pet3DSetVisible = function(visible) {
    petGroup.visible = visible;
  };

  /** 触发蓄力动画（连接 spirit-pet morph），durationMs=蓄力时长, cb=完成回调 */
  window.__pet3DCharge = function(durationMs, cb) {
    // 重入保护：蓄力进行中时直接拒绝新请求，避免覆盖 chargeStartTime/chargeDuration
    // 导致旧 chargeCallback 丢失、永不触发。旧回调仍会在当前蓄力完成时执行。
    if (isCharging) {
      console.warn('[Pet3D] charge already in progress, ignoring new charge request');
      return;
    }
    isCharging = true;
    chargeStartTime = performance.now();
    chargeDuration = durationMs;
    chargeCallback = cb || null;
  };

  /** 销毁 3D 渲染器（setPetLevel 切换时调用） */
  window.__pet3DDispose = function() {
    animating = false;
    petGroup.traverse(function(child) {
      if (child.isMesh) {
        if (child.geometry) child.geometry.dispose();
        if (child.material) {
          if (Array.isArray(child.material)) {
            child.material.forEach(function(m) { m.dispose(); });
          } else {
            child.material.dispose();
          }
        }
      }
    });
    scene.clear();
    renderer.dispose();
    canvas.remove();
    window.__pet3DActive = false;
    window.__pet3DSetPosition = null;
    window.__pet3DSetVisible = null;
    window.__pet3DCharge = null;
    window.__pet3DDispose = null;
  };

  console.log('[Pet3D] initialized: ' + PET_3D.geometryType + ' (' + PET_SIZE + 'px)');
})();
`;
}
