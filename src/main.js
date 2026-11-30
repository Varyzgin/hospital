import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import './style.css';

const viewer = document.querySelector('#viewer');
const statusEl = document.querySelector('#status');
const loadingEl = document.querySelector('#loading');
const progressEl = document.querySelector('#progress');
const percentEl = document.querySelector('#percent');
const errorEl = document.querySelector('#error');
const errorDetail = document.querySelector('#error-detail');
const floorBadge = document.querySelector('#floor-indicator');
const calloutLayer = document.querySelector('#callouts');

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeef1f5);
const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 10000);
const renderer = new THREE.WebGLRenderer({
  antialias: false, alpha: false, powerPreference: 'low-power', stencil: false, depth: true
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.35));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1;
renderer.setClearColor(0xeef1f5, 1);
viewer.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa6b5, 1.85));
const sun = new THREE.DirectionalLight(0xffffff, 1.15);
sun.position.set(7, 12, 8);
scene.add(sun);

// Geometry is merged per level, never across levels. The source model has three
// occupied levels and a separate roof group. Their actual height is measured
// after loading instead of being baked into the interaction code.
const LEVEL_BOUNDARIES = [3.8, 7.6, 11.15];
const FLOOR_COUNT = 3;
const GROUP_COUNT = FLOOR_COUNT + 1; // three selectable floors plus roof
// This is the equal visual clearance inside both compact stacks. It is large
// enough to make neighbouring levels distinct without becoming the expanded
// gap between the upper and lower groups.
const STACK_CLEARANCE = 0.55;
const ROOF_CLEARANCE = 1.25;
const FLOOR_GEOMETRY_SCALE = 1.5;
const MIN_SPLIT_ZOOM = 0.72;
const MAX_SPLIT_ZOOM = 1.48;
const MAX_CAMERA_PITCH = THREE.MathUtils.degToRad(54);
const building = new THREE.Group();
building.name = 'BuildingWithIndependentFloors';
scene.add(building);

let modelCenter = new THREE.Vector3();
let fitDistance = 25;
let minDistance = 0.5;
let maxDistance = 250;
let activeFloor = 1; // middle occupied level, zero-based
let snapFloor = null;
let floorGroups = [];
let levelAnchors = [];
let levelHeights = [];
let layoutTargetY = null;
let roomCallouts = [];
let labelScale = 1;
let splitZoom = 1;
let framingOffsetY = 0;
let baseCameraPitch = 0;
let framePending = false;
let pointerMap = new Map();
let gesture = null;
let pendingTwoFingerGesture = false;
let startCameraPosition = null;
let startTarget = null;
const cameraTarget = new THREE.Vector3();

function scheduleFrame() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(renderFrame);
}

function smoothstep(a, b, x) {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function updateFloorLayout() {
  const explode = 1;
  if (levelAnchors.length !== GROUP_COUNT) return;

  // A fractional activeFloor is not a separate visual mode: it is a blend
  // between two complete "boundary" states. Thus the rising level visibly
  // leaves the upper stack while the old current floor joins the lower stack.
  const lowFloor = Math.floor(activeFloor);
  const highFloor = Math.ceil(activeFloor);
  const transition = activeFloor - lowFloor;
  const basePositionForBoundary = (index, boundaryFloor) => {
    if (index <= boundaryFloor) return levelAnchors[index];
    const previousIndex = index - 1;
    const previousCenter = previousIndex === boundaryFloor
      ? levelAnchors[boundaryFloor]
      : basePositionForBoundary(previousIndex, boundaryFloor);
    const gap = previousIndex === boundaryFloor
      ? upperStackGap(index)
      : index === FLOOR_COUNT ? ROOF_CLEARANCE : STACK_CLEARANCE;
    return previousCenter + levelHeights[previousIndex] / 2 + gap + levelHeights[index] / 2;
  };

  // The gap between the two stacks is an anchor, not something we scale. The
  // lower stack grows down from its upper edge; the upper one grows up from
  // its lower edge. This makes pinch zoom feel like the building expands into
  // itself while the readable central separation stays put.
  const scaledHeight = (index) => levelHeights[index] * splitZoom;
  const positionsForBoundary = (boundaryFloor) => {
    const positions = Array(GROUP_COUNT);
    const baseCurrent = basePositionForBoundary(boundaryFloor, boundaryFloor);
    const fixedLowerTop = baseCurrent + levelHeights[boundaryFloor] / 2;
    positions[boundaryFloor] = fixedLowerTop - scaledHeight(boundaryFloor) / 2;
    for (let index = boundaryFloor - 1; index >= 0; index--) {
      positions[index] = positions[index + 1] - scaledHeight(index + 1) / 2 -
        STACK_CLEARANCE - scaledHeight(index) / 2;
    }

    if (boundaryFloor + 1 < GROUP_COUNT) {
      const firstUpper = boundaryFloor + 1;
      const baseUpper = basePositionForBoundary(firstUpper, boundaryFloor);
      const fixedUpperBottom = baseUpper - levelHeights[firstUpper] / 2;
      positions[firstUpper] = fixedUpperBottom + scaledHeight(firstUpper) / 2;
      for (let index = firstUpper + 1; index < GROUP_COUNT; index++) {
        const gap = index === FLOOR_COUNT ? ROOF_CLEARANCE : STACK_CLEARANCE;
        positions[index] = positions[index - 1] + scaledHeight(index - 1) / 2 +
          gap + scaledHeight(index) / 2;
      }
    }
    return positions;
  };
  const lowerPositions = positionsForBoundary(lowFloor);
  const upperPositions = positionsForBoundary(highFloor);

  floorGroups.forEach((group, index) => {
    const separatedY = THREE.MathUtils.lerp(lowerPositions[index], upperPositions[index], transition);
    const scale = FLOOR_GEOMETRY_SCALE * splitZoom;
    group.scale.setScalar(scale);
    group.position.y = separatedY - group.userData.sourceCenterY * scale;
  });

  // Keep the selected floor in the middle while retaining any user pan. Only
  // the change caused by the floor layout is applied to the camera.
  const focusY = THREE.MathUtils.lerp(levelAnchors[lowFloor], levelAnchors[highFloor], transition);
  // Keep the spread building anchored into the useful viewport: its roof sits
  // below the header and the lower connected group reaches the lower area,
  // rather than floating in the middle with unused space underneath.
  const desiredTargetY = THREE.MathUtils.lerp(modelCenter.y, focusY, explode) + framingOffsetY;
  if (layoutTargetY !== null) {
    const layoutShift = desiredTargetY - layoutTargetY;
    camera.position.y += layoutShift;
    cameraTarget.y += layoutShift;
  }
  layoutTargetY = desiredTargetY;
  updateCameraPitch();

  const shownFloor = Math.round(activeFloor) + 1;
  floorBadge.textContent = `Этаж ${shownFloor} / ${FLOOR_COUNT}`;
  floorBadge.classList.toggle('is-moving', Math.abs(activeFloor - Math.round(activeFloor)) > 0.025);
  updateCallouts();
}

function updateCameraPitch() {
  const offset = camera.position.clone().sub(cameraTarget);
  const radius = offset.length();
  if (!radius) return;
  const yaw = Math.atan2(offset.x, offset.z);
  const zoomT = (splitZoom - 1) / (MAX_SPLIT_ZOOM - 1);
  const pitch = THREE.MathUtils.lerp(baseCameraPitch, MAX_CAMERA_PITCH, THREE.MathUtils.clamp(zoomT, 0, 1));
  const horizontal = Math.cos(pitch) * radius;
  camera.position.set(
    cameraTarget.x + Math.sin(yaw) * horizontal,
    cameraTarget.y + Math.sin(pitch) * radius,
    cameraTarget.z + Math.cos(yaw) * horizontal
  );
  camera.lookAt(cameraTarget);
  camera.updateMatrixWorld();
}

// The nearest upper floor is positioned from the viewport, not from a fixed
// model unit. Its lower edge lands close to the top UI, so only a slim piece
// of the upper stack remains visible while the selected level is centred.
function upperStackGap(upperIndex) {
  const distance = camera.position.distanceTo(cameraTarget);
  const viewDirectionY = Math.abs(cameraUp().y) || 1;
  const visibleHeightInY = 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / viewDirectionY;
  const upperHalfHeight = (levelHeights[upperIndex] || 0) / 2;
  return visibleHeightInY * 0.32 + upperHalfHeight;
}

function renderFrame() {
  framePending = false;
  if (pendingTwoFingerGesture && pointerMap.size >= 2 && gesture?.type === 'two') {
    applyTwoFingerGesture();
  }
  if (snapFloor !== null) {
    activeFloor += (snapFloor - activeFloor) * 0.19;
    if (Math.abs(snapFloor - activeFloor) < 0.001) {
      activeFloor = snapFloor;
      snapFloor = null;
    }
  }
  updateFloorLayout();
  renderer.render(scene, camera);
  if (snapFloor !== null) scheduleFrame();
}

function resize() {
  const width = viewer.clientWidth;
  const height = viewer.clientHeight;
  if (!width || !height) return;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  scheduleFrame();
}
window.addEventListener('resize', resize, { passive: true });
resize();

function fitCamera(object) {
  const bounds = new THREE.Box3().setFromObject(object);
  if (bounds.isEmpty()) throw new Error('В загруженной модели не обнаружена геометрия.');
  const size = bounds.getSize(new THREE.Vector3());
  const largest = Math.max(size.x, size.y, size.z);
  modelCenter = bounds.getCenter(new THREE.Vector3());
  const fov = THREE.MathUtils.degToRad(camera.fov);
  // Start as a centred, compact diorama that occupies about half the narrow
  // viewport dimension, leaving room for screen-space callouts.
  const halfScreenCoverage = 0.86;
  fitDistance = Math.max(
    size.y / (2 * Math.tan(fov / 2) * halfScreenCoverage),
    size.x / (2 * Math.tan(fov / 2) * camera.aspect * halfScreenCoverage)
  );
  cameraTarget.copy(modelCenter);
  // Nearly facade-on, with a modest downward view. The angle stays fixed;
  // the building itself is rotated with a two-finger twist.
  const direction = new THREE.Vector3(0.12, 0.43, 0.895).normalize();
  camera.position.copy(cameraTarget).addScaledVector(direction, fitDistance);
  camera.lookAt(cameraTarget);
  camera.updateMatrixWorld();
  baseCameraPitch = Math.asin(THREE.MathUtils.clamp(direction.y, -1, 1));
  const viewportHeightInY = 2 * fitDistance * Math.tan(fov / 2) / (Math.abs(cameraUp().y) || 1);
  framingOffsetY = viewportHeightInY * 0.11;
  camera.near = Math.max(largest / 1500, 0.005);
  camera.far = Math.max(largest * 80, 1000);
  camera.updateProjectionMatrix();
  startCameraPosition = camera.position.clone();
  startTarget = cameraTarget.clone();
  layoutTargetY = modelCenter.y;
  updateFloorLayout();
}

function measureLevelAnchors() {
  const levelBounds = floorGroups.map((group) => {
    const bounds = new THREE.Box3().setFromObject(group);
    return bounds;
  });
  const sourceAnchors = levelBounds.map((bounds) => bounds.getCenter(new THREE.Vector3()).y);
  levelHeights = levelBounds.map((bounds) => bounds.getSize(new THREE.Vector3()).y * FLOOR_GEOMETRY_SCALE);
  if (sourceAnchors.some((value) => !Number.isFinite(value))) {
    throw new Error('Не удалось определить высоту этажей модели.');
  }
  levelAnchors = [sourceAnchors[0]];
  for (let index = 1; index < floorGroups.length; index++) {
    levelAnchors[index] = levelAnchors[index - 1] + levelHeights[index - 1] / 2 +
      STACK_CLEARANCE + levelHeights[index] / 2;
  }
  floorGroups.forEach((group, index) => {
    group.userData.sourceCenterY = sourceAnchors[index];
    // Scale each independently around its own vertical centre. The following
    // layout code then packs their enlarged bounds with unchanged clear gaps.
    group.scale.setScalar(FLOOR_GEOMETRY_SCALE);
    group.position.y = sourceAnchors[index] * (1 - FLOOR_GEOMETRY_SCALE);
  });
}

function collectRoomLabels(root) {
  root.updateMatrixWorld(true);
  const labels = [];
  root.traverse((obj) => {
    if (!obj.name.startsWith('Label ')) return;
    const position = obj.getWorldPosition(new THREE.Vector3());
    labels.push({ name: obj.name.slice(6), position, level: getLevelIndex(position.y) });
  });
  return labels;
}

function createRoomCallouts(labels) {
  roomCallouts.forEach(({ element }) => element.remove());
  roomCallouts = labels.filter((label) => label.level < FLOOR_COUNT).map((label) => {
    const anchor = new THREE.Object3D();
    anchor.position.copy(label.position);
    floorGroups[label.level].add(anchor);
    const element = document.createElement('div');
    element.className = 'room-callout';
    element.textContent = label.name;
    calloutLayer.append(element);
    return { ...label, anchor, element };
  });
}

function updateCallouts() {
  if (!roomCallouts.length) return;
  building.updateMatrixWorld(true);
  const selectedLevel = Math.round(activeFloor);
  const width = viewer.clientWidth;
  const height = viewer.clientHeight;
  roomCallouts.forEach(({ level, anchor, element }) => {
    if (level !== selectedLevel) {
      element.hidden = true;
      return;
    }
    const point = anchor.getWorldPosition(new THREE.Vector3()).project(camera);
    const visible = point.z >= -1 && point.z <= 1 && Math.abs(point.x) <= 1.08 && Math.abs(point.y) <= 1.08;
    element.hidden = !visible;
    if (!visible) return;
    element.style.left = `${(point.x * 0.5 + 0.5) * width}px`;
    element.style.top = `${(-point.y * 0.5 + 0.5) * height - 14}px`;
    element.style.setProperty('--label-scale', labelScale.toFixed(2));
  });
}

function getLevelIndex(worldCenterY) {
  if (worldCenterY < LEVEL_BOUNDARIES[0]) return 0;
  if (worldCenterY < LEVEL_BOUNDARIES[1]) return 1;
  if (worldCenterY < LEVEL_BOUNDARIES[2]) return FLOOR_COUNT - 1;
  return GROUP_COUNT - 1;
}

function getObjectLevel(obj, worldBounds) {
  // The GLB already has authoritative containers. Use only those containers,
  // never a mesh's height: the latter splits a slab from its rooms exactly on
  // a level boundary. Grounds travel with the human first floor; the roof is
  // a separate, non-selectable fourth display group.
  let ancestor = obj;
  while (ancestor) {
    // GLTFLoader sanitises duplicate Blender names (Floor_0.001 becomes
    // Floor_0001). Its original, unambiguous name is retained in userData.
    const sourceName = ancestor.userData?.name || ancestor.name;
    const floorMatch = sourceName.match(/^Floor_(\d+)(?:\.\d+)?$/i);
    if (floorMatch) {
      return THREE.MathUtils.clamp(Number(floorMatch[1]), 0, FLOOR_COUNT - 1);
    }
    if (/^Grounds(?:\s|\.|$)/i.test(sourceName)) return 0;
    if (/^Roof(?:\s|\.|$)/i.test(sourceName)) return GROUP_COUNT - 1;
    ancestor = ancestor.parent;
  }
  return getLevelIndex(worldBounds.getCenter(new THREE.Vector3()).y);
}

function optimizeByFloor(root) {
  root.updateMatrixWorld(true);
  const grouped = Array.from({ length: GROUP_COUNT }, () => new Map());
  const special = Array.from({ length: GROUP_COUNT }, () => []);
  let mergedCount = 0;

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || obj.isSkinnedMesh || obj.morphTargetInfluences) return;
    if (obj.name.startsWith('Label ')) return;
    const sourceMaterials = Array.isArray(obj.material) ? obj.material : [obj.material];
    const worldBounds = new THREE.Box3().setFromObject(obj);
    const level = getObjectLevel(obj, worldBounds);

    if (sourceMaterials.length !== 1 || !sourceMaterials[0]) {
      special[level].push(obj);
      return;
    }

    const geometry = obj.geometry.clone();
    geometry.applyMatrix4(obj.matrixWorld);
    const material = sourceMaterials[0];
    const attrKey = Object.keys(geometry.attributes).sort().join(',');
    const key = `${material.uuid}|${geometry.index ? 'i' : 'n'}|${attrKey}`;
    if (!grouped[level].has(key)) grouped[level].set(key, { material, geometries: [] });
    grouped[level].get(key).geometries.push(geometry);
  });

  for (let level = 0; level < GROUP_COUNT; level++) {
    const levelRoot = new THREE.Group();
    levelRoot.name = level < FLOOR_COUNT ? `Floor_${level + 1}` : 'Roof';
    levelRoot.userData.levelIndex = level;

    for (const entry of grouped[level].values()) {
      const geometries = entry.geometries;
      if (geometries.length === 1) {
        levelRoot.add(new THREE.Mesh(geometries[0], entry.material));
        mergedCount++;
      } else {
        const merged = mergeGeometries(geometries, false);
        if (merged) {
          merged.computeBoundingSphere();
          levelRoot.add(new THREE.Mesh(merged, entry.material));
          geometries.forEach(g => g.dispose());
          mergedCount++;
        } else {
          geometries.forEach(g => {
            levelRoot.add(new THREE.Mesh(g, entry.material));
            mergedCount++;
          });
        }
      }
    }

    for (const obj of special[level]) {
      const clone = obj.clone();
      clone.position.set(0, 0, 0);
      clone.rotation.set(0, 0, 0);
      clone.scale.set(1, 1, 1);
      clone.matrix.copy(obj.matrixWorld);
      clone.matrixAutoUpdate = false;
      levelRoot.add(clone);
      mergedCount++;
    }

    building.add(levelRoot);
    floorGroups.push(levelRoot);
  }
  return mergedCount;
}

function cameraRight() {
  return new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0).normalize();
}
function cameraUp() {
  return new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1).normalize();
}
function panByPixels(dx, dy) {
  const height = Math.max(viewer.clientHeight, 1);
  const worldPerPixel = 2 * camera.position.distanceTo(cameraTarget) *
    Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / height;
  const shift = cameraRight().multiplyScalar(-dx * worldPerPixel);
  camera.position.add(shift);
  cameraTarget.add(shift);
}
function pointerPoint(pointer) { return { x: pointer.clientX, y: pointer.clientY }; }
function twoPointerMetrics() {
  const points = [...pointerMap.values()].slice(0, 2);
  const dx = points[1].x - points[0].x;
  const dy = points[1].y - points[0].y;
  return {
    centerX: (points[0].x + points[1].x) / 2,
    centerY: (points[0].y + points[1].y) / 2,
    distance: Math.hypot(dx, dy),
    angle: Math.atan2(dy, dx)
  };
}
function normalizeAngle(angle) {
  while (angle > Math.PI) angle -= Math.PI * 2;
  while (angle < -Math.PI) angle += Math.PI * 2;
  return angle;
}
function rebaseGesture() {
  if (pointerMap.size === 1) {
    const p = [...pointerMap.values()][0];
    gesture = { type: 'one', x: p.x, y: p.y };
  } else if (pointerMap.size >= 2) {
    const metrics = twoPointerMetrics();
    gesture = { type: 'two', ...metrics };
  } else gesture = null;
  pendingTwoFingerGesture = false;
}

function applyTwoFingerGesture() {
  pendingTwoFingerGesture = false;
  const next = twoPointerMetrics();
  const dy = next.centerY - gesture.centerY;
  const twist = normalizeAngle(next.angle - gesture.angle);
  const pinch = next.distance - gesture.distance;

  // Events for two fingers arrive independently. Processing their combined
  // state once per animation frame prevents one faster finger from creating a
  // false rotation. Intent is decided afresh every frame, so a user may rotate,
  // switch to changing floors, then rotate again without lifting fingers.
  const rotationTravel = Math.abs(twist) * Math.max(next.distance, gesture.distance) * 0.5;
  const verticalTravel = Math.abs(dy);
  const pinchTravel = Math.abs(pinch);
  if (verticalTravel > 0.45 && verticalTravel > rotationTravel * 0.48 && verticalTravel > pinchTravel * 0.55) {
    activeFloor = THREE.MathUtils.clamp(activeFloor + dy / 70, 0, FLOOR_COUNT - 1);
  } else if (rotationTravel > 0.8 && rotationTravel > verticalTravel * 1.15 && rotationTravel > pinchTravel * 0.72) {
    building.rotation.y -= twist;
  } else if (pinchTravel > 0.8 && pinchTravel > verticalTravel * 0.85) {
    splitZoom = THREE.MathUtils.clamp(
      splitZoom * (next.distance / gesture.distance),
      MIN_SPLIT_ZOOM,
      MAX_SPLIT_ZOOM
    );
    // Keep callouts readable while the geometry changes scale.
    labelScale = THREE.MathUtils.clamp(1 / Math.sqrt(splitZoom), 0.78, 1.25);
  }
  gesture = { type: 'two', ...next };
}

const canvas = renderer.domElement;
canvas.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  pointerMap.set(event.pointerId, pointerPoint(event));
  snapFloor = null;
  rebaseGesture();
});
canvas.addEventListener('pointermove', (event) => {
  if (!pointerMap.has(event.pointerId)) return;
  event.preventDefault();
  pointerMap.set(event.pointerId, pointerPoint(event));

  if (pointerMap.size === 1 && gesture?.type === 'one') {
    const p = [...pointerMap.values()][0];
    panByPixels(p.x - gesture.x, p.y - gesture.y);
    gesture = { type: 'one', x: p.x, y: p.y };
  } else if (pointerMap.size >= 2 && gesture?.type === 'two') {
    pendingTwoFingerGesture = true;
  }
  scheduleFrame();
}, { passive: false });
function finishPointer(event) {
  if (!pointerMap.has(event.pointerId)) return;
  pointerMap.delete(event.pointerId);
  if (pointerMap.size === 0) {
    snapFloor = Math.round(activeFloor);
    rebaseGesture();
    scheduleFrame();
  } else rebaseGesture();
}
canvas.addEventListener('pointerup', finishPointer);
canvas.addEventListener('pointercancel', finishPointer);
canvas.addEventListener('lostpointercapture', finishPointer);

function resetView() {
  if (!startCameraPosition || !startTarget) return;
  camera.position.copy(startCameraPosition);
  cameraTarget.copy(startTarget);
  building.rotation.set(0, 0, 0);
  activeFloor = 1;
  splitZoom = 1;
  labelScale = 1;
  snapFloor = null;
  layoutTargetY = modelCenter.y;
  updateFloorLayout();
  scheduleFrame();
}
document.querySelector('#reset').addEventListener('click', resetView);

const loader = new GLTFLoader();
// BASE_URL stays relative in the production build, so the model also loads
// when GitHub Pages serves this repository from /repository-name/.
loader.load(`${import.meta.env.BASE_URL}models/building.glb`, (gltf) => {
  try {
    const roomLabels = collectRoomLabels(gltf.scene);
    const meshCount = optimizeByFloor(gltf.scene);
    measureLevelAnchors();
    createRoomCallouts(roomLabels);
    fitCamera(building);
    progressEl.style.width = '100%';
    percentEl.textContent = '100%';
    statusEl.textContent = 'Модель готова к просмотру';
    errorEl.classList.add('hidden');
    loadingEl.classList.add('hidden');
    document.querySelector('#hint').classList.remove('hidden');
    floorBadge.classList.remove('hidden');
    console.info(`Model loaded: ${meshCount} render meshes, 3 floors + roof.`);
    scheduleFrame();
  } catch (error) {
    console.error(error);
    showError(error.message || 'Ошибка подготовки модели.');
  }
}, (event) => {
  if (event.total > 0) {
    // Content-Length can describe a compressed transfer while `loaded` counts
    // decoded bytes. Never show an impossible progress value above 100%.
    const value = Math.min(99, Math.max(0, Math.round((event.loaded / event.total) * 100)));
    progressEl.style.width = `${value}%`;
    percentEl.textContent = `${value}%`;
  }
}, (error) => {
  console.error(error);
  showError('Не удалось прочитать встроенный файл building.glb.');
});

function showError(message) {
  loadingEl.classList.add('hidden');
  errorDetail.textContent = message;
  errorEl.classList.remove('hidden');
  statusEl.textContent = 'Ошибка загрузки';
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleFrame();
});
