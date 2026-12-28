import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import {
  BodyParams,
  CameraViewId,
  FaceParams,
  MaterialAppearance,
  MeshResolution,
} from '../types/faceParams';
import {
  DecodedComponentMeshPart,
  DecodedModelMesh,
  MeshTransform,
  ModelCompatibilityError,
  ModelDetail,
  ModelParameterValue,
  generateModelMesh,
} from '../api/backendClient';
import {
  ProceduralTextureSet,
  createEyeMaterial,
  createEyeTexture,
  createHairMaterial,
  createHeadMaterial,
  createProceduralTextures,
} from '../three/materials';
import { createAsyncRequestGuard } from '../workspaces/sculpt/modelParameters';
import {
  ViewportMaterialSlot,
  buildGenerationCacheKey,
  buildModelGenerationRequest,
  isHumanCompatibleModel,
  resolvePartMaterialSlot,
  validateDecodedModelCompatibility,
} from '../workspaces/sculpt/modelGeneration';
import {
  type ModelBoundsSummary,
  computeBoundsCameraPose,
  computeDecodedModelBounds,
  computeViewportClipAndLightRange,
} from '../workspaces/sculpt/cameraFraming';
import type { ModelSelectionError } from '../workspaces/modelSelectionState';

import {
  DEFAULT_SCULPT_VIEWPORT_CONFIG,
  type ViewportConfiguration,
  type WorkspaceId,
} from '../workspaces/WorkspaceTypes';

export interface MeshStats {
  vertices: number;
  triangles: number;
}

interface Viewport3DProps {
  modelId?: string;
  modelDetail?: ModelDetail | null;
  selectionError?: ModelSelectionError | null;
  face: FaceParams;
  body: BodyParams;
  extraValues?: Record<string, ModelParameterValue>;
  parameterValues?: Record<string, ModelParameterValue>;
  appearance: MaterialAppearance;
  resolution: MeshResolution;
  cameraView: CameraViewId;
  cameraTrigger: number;
  dockOpen: boolean;
  viewportConfig?: ViewportConfiguration;
  onStatsChange?: (stats: MeshStats, modelId?: string) => void;
}

// Portrait 85mm-feel framing presets (distance ~4.9 units at 34 deg FOV)
const HEAD_CAMERA_PRESETS: Record<
  CameraViewId,
  { pos: [number, number, number]; targetY: number }
> = {
  threeQuarter: { pos: [2.55, 0.55, 4.15], targetY: -0.25 },
  front: { pos: [0, 0.28, 4.85], targetY: -0.25 },
  profile: { pos: [4.85, 0.25, 0.08], targetY: -0.25 },
  back: { pos: [-0.25, 0.35, -4.9], targetY: -0.22 },
  top: { pos: [0.05, 4.55, 1.85], targetY: 0.25 },
};

// Full-body studio framing presets (character spans ~15 units from soleY ≈ -13.6 to crown ≈ +1.6)
const BODY_CAMERA_PRESETS: Record<
  CameraViewId,
  { pos: [number, number, number]; targetY: number }
> = {
  threeQuarter: { pos: [14.5, -2.8, 25.5], targetY: -6.1 },
  front: { pos: [0, -4.2, 29.5], targetY: -6.1 },
  profile: { pos: [29.5, -4.2, 0.4], targetY: -6.1 },
  back: { pos: [-1.5, -3.5, -29.5], targetY: -6.1 },
  top: { pos: [0.5, 22.0, 11.5], targetY: -5.2 },
};

const _targetPos = new THREE.Vector3();
const _targetLook = new THREE.Vector3();

function detectSoftwareGL(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export default function Viewport3D({
  modelId = 'human',
  modelDetail = null,
  selectionError = null,
  face,
  body,
  extraValues,
  parameterValues,
  appearance,
  resolution,
  cameraView,
  cameraTrigger,
  dockOpen,
  viewportConfig = DEFAULT_SCULPT_VIEWPORT_CONFIG,
  onStatsChange,
}: Viewport3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [backendError, setBackendError] = useState<string | null>(null);

  const apiRef = useRef<{
    rebuildGeometry: (immediate?: boolean) => void;
    updateAppearance: (app: MaterialAppearance) => void;
    setCameraPreset: (view: CameraViewId, isDockOpen: boolean, isBody: boolean) => void;
    setDockOffset: (isDockOpen: boolean, isBody: boolean) => void;
    applyViewportConfig: (cfg: ViewportConfiguration) => void;
  } | null>(null);

  const onStatsRef = useRef(onStatsChange);
  onStatsRef.current = onStatsChange;

  const latestPropsRef = useRef({
    modelId,
    modelDetail,
    selectionError,
    face,
    body,
    extraValues,
    parameterValues,
    appearance,
    resolution,
    dockOpen,
    cameraView,
    viewportConfig,
  });
  latestPropsRef.current = {
    modelId,
    modelDetail,
    selectionError,
    face,
    body,
    extraValues,
    parameterValues,
    appearance,
    resolution,
    dockOpen,
    cameraView,
    viewportConfig,
  };

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGL();
    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#141518');
    const fog = new THREE.FogExp2('#141518', 0.055);
    scene.fog = fog;

    const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 160);
    const initialPreset = HEAD_CAMERA_PRESETS.threeQuarter;
    camera.position.set(...initialPreset.pos);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const canvas = renderer.domElement;
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.setAttribute('aria-label', 'Interactive 3D character mesh viewport');
    container.appendChild(canvas);

    // Zero-dependency procedural studio environment reflections
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    // Balanced warm/cool 3-point sculpting studio lighting rig
    const hemiLight = new THREE.HemisphereLight(0xbccae0, 0x332722, 0.58);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffeedc, 2.35);
    keyLight.position.set(3.4, 4.2, 4.0);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 1;
      keyLight.shadow.camera.far = 20;
      const d = 2.6;
      keyLight.shadow.camera.left = -d;
      keyLight.shadow.camera.right = d;
      keyLight.shadow.camera.top = d;
      keyLight.shadow.camera.bottom = -d;
      keyLight.shadow.bias = -0.0004;
      keyLight.shadow.normalBias = 0.025;
      keyLight.shadow.radius = 3;
    }
    scene.add(keyLight);
    scene.add(keyLight.target);

    const fillLight = new THREE.DirectionalLight(0xa6bddb, 0.85);
    fillLight.position.set(-4.2, 1.4, 2.2);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xe6ecf8, 1.45);
    rimLight.position.set(-1.6, 2.6, -4.4);
    scene.add(rimLight);

    const bounceLight = new THREE.DirectionalLight(0xe5bfa2, 0.42);
    bounceLight.position.set(1.2, -2.2, 2.8);
    scene.add(bounceLight);

    if (!isSoftwareGl) {
      RectAreaLightUniformsLib.init();
      const softbox = new THREE.RectAreaLight(0xfff4e8, 2.2, 3.2, 4.2);
      softbox.position.set(3.2, 1.8, 3.6);
      softbox.lookAt(0, 0.2, 0);
      scene.add(softbox);
    }

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.07;
    controls.enablePan = true;
    controls.minDistance = 2.0;
    controls.maxDistance = 56;
    controls.maxPolarAngle = Math.PI * 0.78;
    controls.minPolarAngle = Math.PI * 0.06;
    controls.target.set(0, latestPropsRef.current.dockOpen ? -0.34 : 0.05, 0);
    controls.update();

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const textures: ProceduralTextureSet = createProceduralTextures(maxAniso);
    let currentIrisHex = latestPropsRef.current.appearance.irisColor;
    let currentEyeTex = createEyeTexture(currentIrisHex, maxAniso);

    // Studio floor disc & contact shadow grounding
    const floorGroup = new THREE.Group();
    const shadowGeo = new THREE.PlaneGeometry(3.8, 3.2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: textures.shadowMap,
      transparent: true,
      depthWrite: false,
      opacity: 0.72,
    });
    const shadowPlane = new THREE.Mesh(shadowGeo, shadowMat);
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = -1.78;
    floorGroup.add(shadowPlane);

    const plinthGeo = new THREE.CylinderGeometry(2.6, 2.9, 0.06, 64);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#191b1f'),
      roughness: 0.88,
      metalness: 0.06,
    });
    const plinthMesh = new THREE.Mesh(plinthGeo, plinthMat);
    plinthMesh.position.y = -1.82;
    plinthMesh.receiveShadow = true;
    floorGroup.add(plinthMesh);

    const ringGeo = new THREE.RingGeometry(1.52, 1.535, 96);
    const ringMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#ffffff'),
      transparent: true,
      opacity: 0.07,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = -Math.PI / 2;
    ringMesh.position.y = -1.788;
    floorGroup.add(ringMesh);
    scene.add(floorGroup);

    // Root hero group
    const characterGroup = new THREE.Group();
    scene.add(characterGroup);

    // Developer Mode reference helpers (grid & origin axes; read-only, no selection)
    const devHelpersGroup = new THREE.Group();
    const devGrid = new THREE.GridHelper(12, 12, '#3d4452', '#242832');
    const devAxes = new THREE.AxesHelper(2.2);
    devHelpersGroup.add(devGrid, devAxes);
    devHelpersGroup.visible = false;
    scene.add(devHelpersGroup);

    let currentWorkspace: WorkspaceId = 'sculpt';
    const cameraStates: Record<WorkspaceId, { pos: THREE.Vector3; target: THREE.Vector3 }> = {
      sculpt: {
        pos: camera.position.clone(),
        target: controls.target.clone(),
      },
      developer: {
        pos: new THREE.Vector3(5.2, 3.6, 5.8),
        target: new THREE.Vector3(0, 0, 0),
      },
    };

    // Materials
    let headMat = createHeadMaterial(
      latestPropsRef.current.appearance.finish,
      latestPropsRef.current.appearance.skinTone,
      textures
    );
    let eyeMat = createEyeMaterial(
      latestPropsRef.current.appearance.finish,
      currentEyeTex
    );
    let hairMat = createHairMaterial(
      latestPropsRef.current.appearance.finish,
      latestPropsRef.current.appearance.hairColor
    );
    const wireMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#f4d2bc'),
      wireframe: true,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
    });

    const eyeBaseGeo = new THREE.SphereGeometry(1, 28, 28);
    eyeBaseGeo.rotateY(-Math.PI / 2);

    interface RenderedPartEntry {
      part: DecodedComponentMeshPart;
      materialSlot: ViewportMaterialSlot;
      mesh: THREE.Mesh;
      wire?: THREE.Mesh;
      ownsGeometry: boolean;
    }

    const renderedParts = new Map<string, RenderedPartEntry>();

    const getMaterialForSlot = (slot: ViewportMaterialSlot): THREE.Material => {
      if (slot === 'eye') return eyeMat;
      if (slot === 'hair') return hairMat;
      return headMat;
    };

    const applyTransformToObject = (
      obj: THREE.Object3D,
      transform?: MeshTransform,
      scaleMultiplier = 1
    ) => {
      if (transform?.position) {
        obj.position.set(transform.position[0], transform.position[1], transform.position[2]);
      } else {
        obj.position.set(0, 0, 0);
      }
      if (transform?.rotation) {
        obj.rotation.set(transform.rotation[0], transform.rotation[1], transform.rotation[2]);
      } else {
        obj.rotation.set(0, 0, 0);
      }
      if (typeof transform?.scale === 'number') {
        obj.scale.setScalar(transform.scale * scaleMultiplier);
      } else if (Array.isArray(transform?.scale)) {
        obj.scale.set(
          transform.scale[0] * scaleMultiplier,
          transform.scale[1] * scaleMultiplier,
          transform.scale[2] * scaleMultiplier
        );
      } else {
        obj.scale.setScalar(scaleMultiplier);
      }
    };

    const clearRenderedParts = () => {
      for (const entry of renderedParts.values()) {
        characterGroup.remove(entry.mesh);
        if (entry.wire) {
          characterGroup.remove(entry.wire);
        }
        if (entry.ownsGeometry) {
          entry.mesh.geometry.dispose();
        }
      }
      renderedParts.clear();
    };

    const applyDecodedModel = (
      decoded: DecodedModelMesh,
      detail: ModelDetail | null
    ): boolean => {
      const compatibility = validateDecodedModelCompatibility(decoded, detail);
      if (!compatibility.compatible) {
        decoded.dispose();
        clearRenderedParts();
        setBackendError(
          compatibility.reason ||
            `Model '${decoded.modelId}' contains unsupported geometry or materials.`
        );
        requestRender();
        return false;
      }

      clearRenderedParts();

      for (const part of decoded.parts) {
        const slot = resolvePartMaterialSlot(part, detail);
        const mat = getMaterialForSlot(slot);
        const isSpherePrimitive = !part.geometry && part.primitive?.kind === 'sphere';
        const geo = isSpherePrimitive ? eyeBaseGeo : part.geometry!;
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = part.name;
        mesh.castShadow = slot !== 'eye';
        mesh.receiveShadow = slot !== 'eye';
        applyTransformToObject(mesh, part.transform, 1);
        characterGroup.add(mesh);

        let wire: THREE.Mesh | undefined;
        if (part.wireframeOverlay && part.geometry) {
          wire = new THREE.Mesh(part.geometry, wireMat);
          wire.name = `${part.name}_Wire`;
          applyTransformToObject(wire, part.transform, 1.0015);
          characterGroup.add(wire);
        }

        renderedParts.set(part.id, {
          part,
          materialSlot: slot,
          mesh,
          wire,
          ownsGeometry: !isSpherePrimitive,
        });
      }

      return true;
    };

    let activeModelBounds: ModelBoundsSummary | null = null;
    let activeModelIsHuman = isHumanCompatibleModel(
      latestPropsRef.current.modelId,
      latestPropsRef.current.modelDetail ?? null
    );
    let activeNonHumanFogDensity: number | null = null;
    let hasFramedCurrentModel = false;
    let lastFramedModelId: string | null = latestPropsRef.current.modelId;

    const restoreHumanCameraAndClipLimits = () => {
      if (camera.near !== 0.1 || camera.far !== 160) {
        camera.near = 0.1;
        camera.far = 160;
        camera.updateProjectionMatrix();
      }
      controls.minDistance = 2.0;
      controls.maxDistance = 56;
    };

    const updateLightingAndFloor = (isBody: boolean, groundY: number) => {
      activeNonHumanFogDensity = null;
      restoreHumanCameraAndClipLimits();
      floorGroup.position.x = 0;
      floorGroup.position.z = 0;
      if (isBody) {
        if (currentWorkspace === 'sculpt') fog.density = 0.011;
        floorGroup.scale.set(2.3, 1, 2.3);
        floorGroup.position.y = groundY + 1.78;
        if (!isSoftwareGl) {
          keyLight.position.set(12, 14, 16);
          keyLight.target.position.set(0, -6, 0);
          keyLight.shadow.camera.near = 2;
          keyLight.shadow.camera.far = 55;
          const d = 11.5;
          keyLight.shadow.camera.left = -d;
          keyLight.shadow.camera.right = d;
          keyLight.shadow.camera.top = d;
          keyLight.shadow.camera.bottom = -d;
          keyLight.shadow.camera.updateProjectionMatrix();
        }
      } else {
        if (currentWorkspace === 'sculpt') fog.density = 0.055;
        floorGroup.scale.set(1, 1, 1);
        floorGroup.position.y = groundY + 1.78;
        if (!isSoftwareGl) {
          keyLight.position.set(3.4, 4.2, 4.0);
          keyLight.target.position.set(0, 0, 0);
          keyLight.shadow.camera.near = 1;
          keyLight.shadow.camera.far = 20;
          const d = 2.6;
          keyLight.shadow.camera.left = -d;
          keyLight.shadow.camera.right = d;
          keyLight.shadow.camera.top = d;
          keyLight.shadow.camera.bottom = -d;
          keyLight.shadow.camera.updateProjectionMatrix();
        }
      }
    };

    const applyNonHumanLightingAndFloor = (bounds: ModelBoundsSummary) => {
      const range = computeViewportClipAndLightRange(bounds);
      if (camera.near !== range.near || camera.far !== range.far) {
        camera.near = range.near;
        camera.far = range.far;
        camera.updateProjectionMatrix();
      }
      controls.minDistance = range.minDistance;
      controls.maxDistance = range.maxDistance;
      activeNonHumanFogDensity = range.fogDensity;
      if (currentWorkspace === 'sculpt') {
        fog.density = range.fogDensity;
      }
      floorGroup.scale.set(range.floorScale, 1, range.floorScale);
      floorGroup.position.set(
        bounds.valid ? bounds.center[0] : 0,
        bounds.groundY + 1.78,
        bounds.valid ? bounds.center[2] : 0
      );
      if (!isSoftwareGl) {
        keyLight.position.set(...range.keyLightPos);
        keyLight.target.position.set(...range.keyLightTarget);
        keyLight.shadow.camera.near = range.shadowNear;
        keyLight.shadow.camera.far = range.shadowFar;
        const d = range.shadowExtent;
        keyLight.shadow.camera.left = -d;
        keyLight.shadow.camera.right = d;
        keyLight.shadow.camera.top = d;
        keyLight.shadow.camera.bottom = -d;
        keyLight.shadow.camera.updateProjectionMatrix();
      }
    };

    // Component-aware visibility sync helper
    const syncVisibility = (app: MaterialAppearance) => {
      for (const entry of renderedParts.values()) {
        const visKey = entry.part.visibilityKey;
        const partVisible = visKey ? Boolean(app[visKey]) : true;
        entry.mesh.visible = partVisible;
        if (entry.wire) {
          entry.wire.visible = Boolean(app.wireframe) && partVisible;
        }
      }
    };

    // Smooth camera transition loop
    let transitionActive = false;
    let frameId = 0;
    let renderBusy = false;
    let renderDirty = false;
    let lastTime = performance.now();

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (!gl || !gl.fenceSync) {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function requestRender() {
      if (renderBusy) {
        renderDirty = true;
        return;
      }
      renderBusy = true;
      frameId = requestAnimationFrame((now) => {
        renderDirty = false;
        const delta = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;

        let needsMore = false;

        if (transitionActive) {
          const lambda = 7.5;
          camera.position.x = THREE.MathUtils.damp(camera.position.x, _targetPos.x, lambda, delta);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, _targetPos.y, lambda, delta);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, _targetPos.z, lambda, delta);

          controls.target.x = THREE.MathUtils.damp(controls.target.x, _targetLook.x, lambda, delta);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, _targetLook.y, lambda, delta);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, _targetLook.z, lambda, delta);

          const distPos = camera.position.distanceTo(_targetPos);
          const distLook = controls.target.distanceTo(_targetLook);
          if (distPos < 0.015 && distLook < 0.01) {
            camera.position.copy(_targetPos);
            controls.target.copy(_targetLook);
            transitionActive = false;
          } else {
            needsMore = true;
          }
        }

        const dampingChanged = controls.update();
        if (dampingChanged && !isSoftwareGl) {
          needsMore = true;
        }

        renderer.render(scene, camera);

        const done = () => {
          renderBusy = false;
          if (renderDirty || needsMore) {
            requestRender();
          }
        };
        if (isSoftwareGl) {
          afterDraw(done);
        } else {
          done();
        }
      });
    }

    const onControlStart = () => {
      transitionActive = false;
    };
    const onControlChange = () => {
      requestRender();
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('change', onControlChange);

    let activeAbort: AbortController | null = null;
    let rebuildTimer: number | null = null;
    let isDisposed = false;
    let hasBuiltOnce = false;
    let activeModelIdInScene = latestPropsRef.current.modelId;
    let lastCompletedRequestKey: string | null = null;
    let pendingRequestKey: string | null = null;
    const generationGuard = createAsyncRequestGuard();

    const rebuildGeometry = (immediate = false) => {
      const props = latestPropsRef.current;
      const modelSwitched = props.modelId !== activeModelIdInScene;

      if (modelSwitched) {
        activeModelIdInScene = props.modelId;
        hasFramedCurrentModel = false;
        activeModelBounds = null;
        activeModelIsHuman = isHumanCompatibleModel(props.modelId, props.modelDetail ?? null);
        if (rebuildTimer !== null) {
          window.clearTimeout(rebuildTimer);
          rebuildTimer = null;
        }
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        // Invalidate stale geometry from the previous model immediately
        generationGuard.begin(props.modelId);
        clearRenderedParts();
        lastCompletedRequestKey = null;
        pendingRequestKey = null;
        setBackendError(null);
        requestRender();
        immediate = true;
      }

      // If the currently active model itself is unavailable/removed in the catalog,
      // clear stale geometry and display a clear error rather than issuing doomed requests.
      const activeSelectionErr =
        props.selectionError && props.selectionError.modelId === props.modelId
          ? props.selectionError
          : null;
      if (activeSelectionErr) {
        if (rebuildTimer !== null) {
          window.clearTimeout(rebuildTimer);
          rebuildTimer = null;
        }
        if (activeAbort) {
          activeAbort.abort();
          activeAbort = null;
        }
        generationGuard.begin(props.modelId);
        clearRenderedParts();
        lastCompletedRequestKey = null;
        pendingRequestKey = null;
        setBackendError(activeSelectionErr.message);
        requestRender();
        return;
      }

      const request = buildModelGenerationRequest({
        modelId: props.modelId,
        modelDetail: props.modelDetail,
        parameterValues: props.parameterValues,
        face: props.face,
        body: props.body,
        extraValues: props.extraValues || {},
        appearance: props.appearance,
        resolution: props.resolution,
      });

      if (!request) {
        return;
      }

      const requestKey = buildGenerationCacheKey(request);
      if (requestKey === lastCompletedRequestKey || requestKey === pendingRequestKey) {
        return;
      }

      if (rebuildTimer !== null) {
        window.clearTimeout(rebuildTimer);
        rebuildTimer = null;
      }

      const execute = async () => {
        if (isDisposed) return;
        if (activeAbort) {
          activeAbort.abort();
        }
        const controller = new AbortController();
        activeAbort = controller;
        const token = generationGuard.begin(request.modelId);
        pendingRequestKey = requestKey;

        try {
          const decoded = await generateModelMesh(request, controller.signal);

          if (
            isDisposed ||
            controller.signal.aborted ||
            !generationGuard.isCurrent(token, request.modelId)
          ) {
            decoded.dispose();
            return;
          }

          const latestDetail = latestPropsRef.current.modelDetail ?? null;
          const matchingDetail =
            latestDetail && latestDetail.modelId === request.modelId ? latestDetail : null;
          const applied = applyDecodedModel(decoded, matchingDetail);
          if (!applied) {
            lastCompletedRequestKey = null;
            return;
          }

          lastCompletedRequestKey = requestKey;
          const latestProps = latestPropsRef.current;
          const latestApp = latestProps.appearance;
          const isHuman = isHumanCompatibleModel(decoded.modelId, matchingDetail);
          const hasBody = decoded.includeBody && Boolean(decoded.components.body);
          const bounds = computeDecodedModelBounds(decoded);
          activeModelIsHuman = isHuman;
          activeModelBounds = bounds;

          if (isHuman) {
            updateLightingAndFloor(hasBody, decoded.groundY);
            // Only re-frame human camera when returning from a different model so
            // existing initial human framing and parameter scrubbing stay untouched.
            if (!hasFramedCurrentModel && lastFramedModelId !== decoded.modelId) {
              if (currentWorkspace === 'sculpt') {
                setCameraPreset(latestProps.cameraView, latestProps.dockOpen, hasBody);
              } else {
                const table = hasBody ? BODY_CAMERA_PRESETS : HEAD_CAMERA_PRESETS;
                const preset = table[latestProps.cameraView];
                const dockShift = hasBody
                  ? latestProps.dockOpen
                    ? -2.2
                    : 0.2
                  : latestProps.dockOpen
                    ? -0.34
                    : 0.04;
                const posYShift = hasBody
                  ? latestProps.dockOpen
                    ? 0.4
                    : 0.0
                  : latestProps.dockOpen
                    ? 0.05
                    : 0.12;
                cameraStates.sculpt.pos.set(
                  preset.pos[0],
                  preset.pos[1] + posYShift,
                  preset.pos[2]
                );
                cameraStates.sculpt.target.set(0, preset.targetY + dockShift, 0);
              }
            }
          } else {
            applyNonHumanLightingAndFloor(bounds);
            // Auto-frame non-human models strictly once on model switch — never on slider edits
            if (!hasFramedCurrentModel) {
              if (currentWorkspace === 'sculpt') {
                setCameraPreset(latestProps.cameraView, latestProps.dockOpen, false);
              } else {
                const pose = computeBoundsCameraPose(
                  bounds,
                  latestProps.cameraView,
                  camera.fov,
                  camera.aspect,
                  latestProps.dockOpen
                );
                cameraStates.sculpt.pos.set(...pose.pos);
                cameraStates.sculpt.target.set(...pose.target);
              }
            }
          }

          hasFramedCurrentModel = true;
          lastFramedModelId = decoded.modelId;

          syncVisibility(latestApp);
          setBackendError(null);
          hasBuiltOnce = true;

          onStatsRef.current?.(
            {
              vertices: decoded.vertexCount,
              triangles: decoded.triangleCount,
            },
            decoded.modelId
          );

          requestRender();
        } catch (err) {
          if (
            controller.signal.aborted ||
            isDisposed ||
            !generationGuard.isCurrent(token, request.modelId)
          ) {
            return;
          }
          lastCompletedRequestKey = null;
          if (err instanceof ModelCompatibilityError) {
            clearRenderedParts();
            requestRender();
          }
          setBackendError(
            err instanceof Error ? err.message : 'Unable to reach Python backend.'
          );
        } finally {
          if (activeAbort === controller) {
            activeAbort = null;
          }
          if (pendingRequestKey === requestKey) {
            pendingRequestKey = null;
          }
        }
      };

      if (immediate || !hasBuiltOnce || renderedParts.size === 0) {
        void execute();
      } else {
        rebuildTimer = window.setTimeout(() => {
          rebuildTimer = null;
          void execute();
        }, 65);
      }
    };

    const updateAppearance = (app: MaterialAppearance) => {
      if (app.irisColor !== currentIrisHex) {
        currentIrisHex = app.irisColor;
        currentEyeTex.dispose();
        currentEyeTex = createEyeTexture(currentIrisHex, maxAniso);
      }

      const prevHeadMat = headMat;
      const prevEyeMat = eyeMat;
      const prevHairMat = hairMat;

      headMat = createHeadMaterial(app.finish, app.skinTone, textures);
      eyeMat = createEyeMaterial(app.finish, currentEyeTex);
      hairMat = createHairMaterial(app.finish, app.hairColor);

      for (const entry of renderedParts.values()) {
        entry.mesh.material = getMaterialForSlot(entry.materialSlot);
      }

      prevHeadMat.dispose();
      prevEyeMat.dispose();
      prevHairMat.dispose();

      wireMat.color.set(
        app.finish === 'plaster' ? '#1c1e22' : app.finish === 'normals' ? '#111214' : '#f7decb'
      );
      wireMat.opacity = app.finish === 'plaster' ? 0.16 : 0.14;

      syncVisibility(app);
      requestRender();
    };

    const setCameraPreset = (view: CameraViewId, isDockOpen: boolean, isBody: boolean) => {
      if (!activeModelIsHuman && activeModelBounds) {
        const pose = computeBoundsCameraPose(
          activeModelBounds,
          view,
          camera.fov,
          camera.aspect,
          isDockOpen
        );
        _targetPos.set(...pose.pos);
        _targetLook.set(...pose.target);
      } else {
        const table = isBody ? BODY_CAMERA_PRESETS : HEAD_CAMERA_PRESETS;
        const preset = table[view];
        const dockShift = isBody ? (isDockOpen ? -2.2 : 0.2) : isDockOpen ? -0.34 : 0.04;
        const posYShift = isBody ? (isDockOpen ? 0.4 : 0.0) : isDockOpen ? 0.05 : 0.12;
        _targetPos.set(preset.pos[0], preset.pos[1] + posYShift, preset.pos[2]);
        _targetLook.set(0, preset.targetY + dockShift, 0);
      }
      if (isSoftwareGl) {
        camera.position.copy(_targetPos);
        controls.target.copy(_targetLook);
        transitionActive = false;
      } else {
        transitionActive = true;
      }
      requestRender();
    };

    const setDockOffset = (isDockOpen: boolean, isBody: boolean) => {
      let targetY: number;
      if (!activeModelIsHuman && activeModelBounds && activeModelBounds.valid) {
        const pose = computeBoundsCameraPose(
          activeModelBounds,
          latestPropsRef.current.cameraView,
          camera.fov,
          camera.aspect,
          isDockOpen
        );
        targetY = pose.target[1];
      } else {
        targetY = isBody
          ? isDockOpen
            ? -8.3
            : -5.9
          : isDockOpen
            ? -0.34
            : 0.05;
      }
      _targetPos.copy(camera.position);
      _targetLook.set(controls.target.x, targetY, controls.target.z);
      if (isSoftwareGl) {
        controls.target.y = targetY;
      } else {
        transitionActive = true;
      }
      requestRender();
    };

    const applyViewportConfig = (cfg: ViewportConfiguration) => {
      const nextWorkspace = cfg.workspace;
      if (nextWorkspace !== currentWorkspace) {
        cameraStates[currentWorkspace].pos.copy(camera.position);
        cameraStates[currentWorkspace].target.copy(controls.target);
        currentWorkspace = nextWorkspace;
        camera.position.copy(cameraStates[nextWorkspace].pos);
        controls.target.copy(cameraStates[nextWorkspace].target);
        transitionActive = false;
        controls.update();
      }
      const isDev = nextWorkspace === 'developer';
      characterGroup.visible = !isDev;
      floorGroup.visible = !isDev;
      devHelpersGroup.visible = isDev;
      devGrid.visible = isDev && Boolean(cfg.showGrid);
      devAxes.visible = isDev && Boolean(cfg.showAxes);
      fog.density = isDev
        ? 0.025
        : activeNonHumanFogDensity ??
          (latestPropsRef.current.appearance.showBody ? 0.011 : 0.055);
      requestRender();
    };

    apiRef.current = {
      rebuildGeometry,
      updateAppearance,
      setCameraPreset,
      setDockOffset,
      applyViewportConfig,
    };

    rebuildGeometry(true);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    const handleResize = () => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w === 0 || h === 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
      requestRender();
    };
    const ro = new ResizeObserver(handleResize);
    ro.observe(container);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onContextRestored = () => {
      setContextLost(false);
      requestRender();
    };
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    return () => {
      isDisposed = true;
      if (rebuildTimer !== null) {
        window.clearTimeout(rebuildTimer);
      }
      if (activeAbort) {
        activeAbort.abort();
      }
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      ro.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('change', onControlChange);
      controls.dispose();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);

      clearRenderedParts();
      eyeBaseGeo.dispose();

      shadowGeo.dispose();
      shadowMat.dispose();
      plinthGeo.dispose();
      plinthMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      devGrid.geometry.dispose();
      if (Array.isArray(devGrid.material)) {
        devGrid.material.forEach((m) => m.dispose());
      } else {
        devGrid.material.dispose();
      }
      devAxes.geometry.dispose();
      if (Array.isArray(devAxes.material)) {
        devAxes.material.forEach((m) => m.dispose());
      } else {
        devAxes.material.dispose();
      }
      headMat.dispose();
      eyeMat.dispose();
      hairMat.dispose();
      wireMat.dispose();
      currentEyeTex.dispose();
      textures.dispose();
      envTex.dispose();
      renderer.dispose();

      if (container.contains(canvas)) {
        container.removeChild(canvas);
      }
      apiRef.current = null;
    };
  }, []);

  // Reactive model-aware geometry rebuilds
  useEffect(() => {
    apiRef.current?.rebuildGeometry(false);
  }, [
    modelId,
    modelDetail,
    selectionError,
    face,
    body,
    extraValues,
    parameterValues,
    resolution,
    appearance.showBody,
    appearance.lipColor,
    appearance.lipIntensity,
    appearance.skinTone,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reactive appearance updates
  useEffect(() => {
    apiRef.current?.updateAppearance(appearance);
  }, [appearance]);

  // Smooth camera view switches
  useEffect(() => {
    if (cameraTrigger === 0) return;
    apiRef.current?.setCameraPreset(cameraView, dockOpen, appearance.showBody);
  }, [cameraView, cameraTrigger]); // eslint-disable-line react-hooks/exhaustive-deps

  // Automatically frame full body vs head bust when toggled on human-compatible models
  const prevShowBodyRef = useRef(appearance.showBody);
  useEffect(() => {
    if (prevShowBodyRef.current === appearance.showBody) return;
    prevShowBodyRef.current = appearance.showBody;
    if (!isHumanCompatibleModel(modelId, modelDetail)) return;
    apiRef.current?.setCameraPreset(cameraView, dockOpen, appearance.showBody);
  }, [appearance.showBody]); // eslint-disable-line react-hooks/exhaustive-deps

  // Gently re-frame target vertically when bottom dock expands/collapses
  const mountedDockRef = useRef(false);
  useEffect(() => {
    if (!mountedDockRef.current) {
      mountedDockRef.current = true;
      return;
    }
    apiRef.current?.setDockOffset(dockOpen, appearance.showBody);
  }, [dockOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Switch shared viewport configuration without regenerating Sculpt geometry
  const mountedViewportRef = useRef(false);
  useEffect(() => {
    if (!mountedViewportRef.current) {
      mountedViewportRef.current = true;
      if (viewportConfig.workspace === 'sculpt') return;
    }
    apiRef.current?.applyViewportConfig(viewportConfig);
  }, [viewportConfig.workspace, viewportConfig.showGrid, viewportConfig.showAxes]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#141518]">
      <div ref={mountRef} className="h-full w-full" />

      {backendError && !contextLost && viewportConfig.workspace === 'sculpt' && (
        <div
          role="alert"
          className="pointer-events-auto fixed left-1/2 top-16 z-30 -translate-x-1/2 rounded-lg border border-red-400/30 bg-[#221618]/95 px-4 py-2 text-xs text-red-200 shadow-lg"
        >
          {backendError}
        </div>
      )}

      {contextLost && (
        <div className="pointer-events-auto fixed inset-0 z-30 flex flex-col items-center justify-center bg-[#141518]/95 text-center px-6">
          <p className="font-display text-lg font-medium text-[#eceef2]">
            Graphics context paused
          </p>
          <p className="mt-2 max-w-sm text-sm text-[#949aa6]">
            The 3D renderer was interrupted by the browser. Reload the page to resume sculpting.
          </p>
        </div>
      )}
    </div>
  );
}
