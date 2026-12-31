import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import WorkspaceManager, { WorkspaceSelector } from '../../src/workspaces/WorkspaceManager';
import {
  DEFAULT_WORKSPACE,
  WORKSPACE_ITEMS,
  getViewportConfigForWorkspace,
  normalizeWorkspaceId,
  type WorkspaceId,
} from '../../src/workspaces/WorkspaceTypes';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  computeDeveloperCameraPose,
} from '../../src/workspaces/developer/developerPreview';
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import SculptWorkspace from '../../src/workspaces/sculpt/SculptWorkspace';
import type { ModelDetail } from '../../src/api/backendClient';
import {
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  HAIR_COLORS,
  IRIS_COLORS,
  LIP_COLORS,
  SKIN_TONES,
  type MaterialAppearance,
} from '../../src/types/faceParams';

const BASE_APPEARANCE: MaterialAppearance = {
  finish: 'clay',
  skinTone: SKIN_TONES[1].hex,
  irisColor: IRIS_COLORS[0].hex,
  hairColor: HAIR_COLORS[1].hex,
  lipColor: LIP_COLORS[0].hex,
  lipIntensity: 0.72,
  wireframe: false,
  showEyes: true,
  showEars: true,
  showBrows: true,
  showLashes: true,
  showBody: false,
};

function makeSculptElement(overrides?: {
  faceGender?: number;
  bodyHeight?: number;
  canUndo?: boolean;
  vertices?: number;
  triangles?: number;
}) {
  const noop = () => {};
  return React.createElement(SculptWorkspace, {
    dockOpen: true,
    onToggleDockOpen: noop,
    exportOpen: false,
    onCloseExport: noop,
    modelDetail: null,
    sculptMode: 'face',
    onSelectMode: noop,
    activeCategory: 'identity',
    onSelectCategory: noop,
    face: { ...DEFAULT_FACE_PARAMS, gender: overrides?.faceGender ?? -0.45 },
    body: { ...DEFAULT_BODY_PARAMS, height: overrides?.bodyHeight ?? 0.3 },
    extraValues: {},
    onChangeFaceParam: noop,
    onChangeBodyParam: noop,
    onChangeExtraParam: noop,
    onCommitCharacter: noop,
    onResetCategory: noop,
    onResetAll: noop,
    onRandomize: noop,
    onUndo: noop,
    canUndo: overrides?.canUndo ?? true,
    appearance: BASE_APPEARANCE,
    onChangeAppearance: noop,
    resolution: 'medium',
    onChangeResolution: noop,
    customPresets: [],
    onSavePreset: noop,
    onDeletePreset: noop,
    meshStats: {
      vertices: overrides?.vertices ?? 19176,
      triangles: overrides?.triangles ?? 35768,
    },
  });
}

describe('Workspace defaults, navigation, and shared viewport configuration', () => {
  it('defaults to sculpt workspace and normalizes unknown identifiers', () => {
    assert.equal(DEFAULT_WORKSPACE, 'sculpt');
    assert.deepEqual(
      WORKSPACE_ITEMS.map((w) => w.id),
      ['sculpt', 'developer']
    );
    assert.equal(normalizeWorkspaceId(undefined), 'sculpt');
    assert.equal(normalizeWorkspaceId(null), 'sculpt');
    assert.equal(normalizeWorkspaceId('unknown'), 'sculpt');
    assert.equal(normalizeWorkspaceId('sculpt'), 'sculpt');
    assert.equal(normalizeWorkspaceId('developer'), 'developer');
  });

  it('renders WorkspaceSelector with active workspace clearly identified', () => {
    const noop = () => {};
    const sculptActiveHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSelector, {
        activeWorkspace: 'sculpt',
        onSelectWorkspace: noop,
      })
    );
    assert.match(sculptActiveHtml, /role="tablist"/);
    assert.match(sculptActiveHtml, /aria-selected="true"[^>]*>Sculpt</);
    assert.match(sculptActiveHtml, /aria-selected="false"[^>]*>Developer</);

    const devActiveHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSelector, {
        activeWorkspace: 'developer',
        onSelectWorkspace: noop,
      })
    );
    assert.match(devActiveHtml, /aria-selected="false"[^>]*>Sculpt</);
    assert.match(devActiveHtml, /aria-selected="true"[^>]*>Developer</);
  });

  it('returns isolated ViewportConfiguration per workspace without enabling selection', () => {
    const sculptCfg = getViewportConfigForWorkspace('sculpt');
    assert.deepEqual(sculptCfg, {
      workspace: 'sculpt',
      showGrid: false,
      showAxes: false,
    });

    const devCfg = getViewportConfigForWorkspace('developer');
    assert.deepEqual(devCfg, {
      workspace: 'developer',
      showGrid: true,
      showAxes: true,
    });
  });

  it('ensures Viewport3D switches workspace visibility without triggering geometry rebuilds', () => {
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    const fnStart = viewportSrc.indexOf('const applyViewportConfig');
    const fnEnd = viewportSrc.indexOf('apiRef.current =', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart, 'applyViewportConfig helper must exist');
    const fnBody = viewportSrc.slice(fnStart, fnEnd);

    assert.match(fnBody, /characterGroup\.visible = !isDev/);
    assert.match(fnBody, /floorGroup\.visible = !isDev/);
    assert.match(fnBody, /devHelpersGroup\.visible = isDev/);
    assert.match(fnBody, /developerPreviewGroup\.visible = isDev/);
    assert.doesNotMatch(fnBody, /rebuildGeometry/);
    assert.doesNotMatch(fnBody, /updateAppearance/);
    assert.doesNotMatch(fnBody, /fetch\(/);
  });

  it('builds isolated Developer Mode 3D preview requests, camera poses, and viewport caption', () => {
    const draftDetail: ModelDetail = {
      schemaVersion: '1.0',
      modelId: 'human_draft',
      modelVersion: '1.0.0-draft.1',
      family: 'human',
      name: 'Human Draft',
      label: 'Human Draft',
      description: 'Draft human model',
      status: 'draft',
      available: true,
      origin: 'user-defined',
      plugin: 'human',
      coordinateSystem: {
        units: 'studio_meters',
        upAxis: 'Y',
        forwardAxis: '+Z',
        rightAxis: '+X',
        handedness: 'right',
      },
      capabilities: { lipTint: true },
      resolutions: ['low', 'medium', 'high'],
      modes: [],
      componentIds: ['head', 'body'],
      components: [
        {
          id: 'head',
          label: 'Head',
          plugin: 'human.head',
          optional: false,
          defaultEnabled: true,
          dependencies: [],
          meshes: ['bust'],
          capabilities: {},
          attachments: [],
          parameterGroups: ['face'],
        },
        {
          id: 'body',
          label: 'Body',
          plugin: 'human.body',
          optional: true,
          defaultEnabled: false,
          dependencies: ['head'],
          meshes: ['torso'],
          capabilities: {},
          attachments: [],
          parameterGroups: ['body'],
        },
      ],
      categories: [],
      parameters: [
        {
          id: 'gender',
          label: 'Gender',
          scope: 'component',
          group: 'face',
          category: 'identity',
          component: 'head',
          affectsComponents: ['head'],
          order: 1,
          type: 'float',
          default: 0.25,
          min: -1,
          max: 1,
          step: 0.01,
        },
      ],
      materials: {
        finishes: [],
        skinTones: [],
        irisColors: [],
        hairColors: [],
        lipColors: [],
      },
      presets: [],
    };

    assert.equal(buildDeveloperPreviewRequest(null, draftDetail), null);
    assert.equal(buildDeveloperPreviewRequest('other_model', draftDetail), null);

    const req = buildDeveloperPreviewRequest('human_draft', draftDetail);
    assert.ok(req);
    assert.equal(req.modelId, 'human_draft');
    assert.equal(req.resolution, 'medium');
    assert.deepEqual(req.components, ['head']);
    assert.equal(req.includeBody, false);
    assert.equal(req.values.gender, 0.25);
    assert.ok(buildDeveloperPreviewCacheKey(req).includes('human_draft'));

    const bustPose = computeDeveloperCameraPose(
      {
        valid: true,
        min: [-1, -1.5, -1],
        max: [1, 1.5, 1],
        center: [0, 0, 0],
        size: [2, 3, 2],
        radius: Math.hypot(1, 1.5, 1),
        groundY: -1.5,
      },
      34,
      16 / 9
    );
    const bodyPose = computeDeveloperCameraPose(
      {
        valid: true,
        min: [-3, -13.6, -2],
        max: [3, -1.0, 2],
        center: [0, -7.3, 0],
        size: [6, 12.6, 4],
        radius: Math.hypot(3, 6.3, 2),
        groundY: -13.6,
      },
      34,
      16 / 9
    );
    const customPose = computeDeveloperCameraPose(
      {
        valid: true,
        min: [-2, 0, -2],
        max: [2, 6, 2],
        center: [0, 3, 0],
        size: [4, 6, 4],
        radius: Math.hypot(2, 3, 2),
        groundY: 0,
      },
      34,
      16 / 9
    );
    assert.ok(bustPose.pos.every(Number.isFinite));
    assert.ok(bodyPose.distance > bustPose.distance);
    assert.ok(customPose.pos.every(Number.isFinite));
    assert.ok(customPose.target.every(Number.isFinite));

    const previewWsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'human_draft',
        },
        catalogModels: [draftDetail],
        selectedModelDetail: draftDetail,
      })
    );
    assert.match(previewWsHtml, /Previewing: Human Draft/);
    assert.match(previewWsHtml, /Read-only 3D model preview\./);
  });
});

describe('Workspace state preservation and isolation', () => {
  it('keeps SculptWorkspace mounted with parameters, undo state, and mesh stats across switching', () => {
    const devState = createInitialDeveloperState();
    const sculptEl = makeSculptElement({
      faceGender: -0.62,
      bodyHeight: 0.4,
      canUndo: true,
      vertices: 34361,
      triangles: 65036,
    });
    const devEl = React.createElement(DeveloperWorkspace, { state: devState });

    const renderMode = (workspace: WorkspaceId) =>
      renderToStaticMarkup(
        React.createElement(WorkspaceManager, {
          activeWorkspace: workspace,
          sculptWorkspace: sculptEl,
          developerWorkspace: devEl,
        })
      );

    // Sculpt -> Developer -> Sculpt
    const htmlSculpt1 = renderMode('sculpt');
    assert.match(htmlSculpt1, /aria-hidden="false"/);
    assert.match(htmlSculpt1, /class="contents"/);
    assert.doesNotMatch(htmlSculpt1, /Developer Mode/);
    assert.match(htmlSculpt1, /Undo/);
    assert.match(htmlSculpt1, /value="-0\.62"/);
    assert.match(htmlSculpt1, /34,361|34361/);

    const htmlDev = renderMode('developer');
    // Sculpt stays mounted (hidden) so state & DOM survive switching
    assert.match(htmlDev, /class="hidden" aria-hidden="true"/);
    assert.match(htmlDev, /value="-0\.62"/);
    assert.match(htmlDev, /Developer Mode/);

    const htmlSculpt2 = renderMode('sculpt');
    assert.match(htmlSculpt2, /aria-hidden="false"/);
    assert.match(htmlSculpt2, /class="contents"/);
    assert.match(htmlSculpt2, /value="-0\.62"/);
    assert.match(htmlSculpt2, /34,361|34361/);
    assert.doesNotMatch(htmlSculpt2, /Developer Mode/);
  });

  it('creates isolated DeveloperWorkspaceState instances decoupled from Sculpt state', () => {
    const s1 = createInitialDeveloperState();
    const s2 = createInitialDeveloperState();
    assert.deepEqual(s1, {
      activeTool: 'none',
      selectedModelId: null,
      selectionError: null,
      selectedDocumentId: null,
      isDirty: false,
      visibleComponentIds: [],
      activeComponentId: null,
      componentError: null,
      componentsByModelId: {},
      visualizationMode: 'wireframe-vertices',
      showVertices: true,
    });
    assert.notEqual(s1, s2);

    // Mutating one developer state snapshot does not affect another
    const mutatable: ReturnType<typeof createInitialDeveloperState> =
      createInitialDeveloperState();
    mutatable.selectedModelId = 'beta';
    mutatable.selectedDocumentId = 'doc-1';
    mutatable.isDirty = true;
    assert.equal(s2.selectedModelId, null);
    assert.equal(s2.selectedDocumentId, null);
    assert.equal(s2.isDirty, false);

    // App.tsx scopes Sculpt shortcuts to activeWorkspace === 'sculpt'
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /if \(activeWorkspace !== 'sculpt'\) return;/);
  });

  it('renders DeveloperToolbar and DeveloperWorkspace with disabled planned tools only', () => {
    const toolbarHtml = renderToStaticMarkup(React.createElement(DeveloperToolbar));
    assert.match(toolbarHtml, /role="toolbar"/);
    assert.match(toolbarHtml, /Developer Mode/);
    assert.match(toolbarHtml, /not implemented yet/i);

    // Every remaining planned editing tool button inside DeveloperToolbar must remain disabled
    // (Regions, Parameters, Deformers; Bindings is now wired to the Bindings workspace)
    const plannedButtons =
      toolbarHtml.match(/<button\b[^>]*data-planned-tool="true"[^>]*>/g) ?? [];
    assert.equal(plannedButtons.length, 3, 'expected 3 remaining planned tool slots in toolbar');
    for (const btn of plannedButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }
    const bindingsBtn = toolbarHtml.match(/<button\b[^>]*data-toolbar-bindings="true"[^>]*>/);
    assert.ok(bindingsBtn, 'expected connected toolbar Bindings button');
    assert.match(bindingsBtn[0], /\bdisabled=""/);
    // Selection tools (Vertices/Edges/Faces) are also disabled by default without an active imported preview
    const selectionButtons =
      toolbarHtml.match(/<button\b[^>]*data-selection-tool="(?:vertex|edge|face)"[^>]*>/g) ?? [];
    assert.equal(selectionButtons.length, 3, 'expected 3 geometry selection tool buttons');
    for (const btn of selectionButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }

    // Topology visualization controls are interactive and default to Wireframe + Vertices
    assert.match(toolbarHtml, /id="developer-visualization-mode"/);
    assert.match(toolbarHtml, /option value="wireframe-vertices"[^>]*selected=""/);

    const wsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, { state: createInitialDeveloperState() })
    );
    assert.match(wsHtml, /Developer Mode workspace/);
    assert.match(wsHtml, /Developer Mode 3D viewport area/);
    assert.match(wsHtml, /No authoring mesh document loaded/);
    assert.match(wsHtml, /Import Mesh/);
    assert.match(wsHtml, /role="tablist"/);
    assert.match(wsHtml, /Overview/);
    assert.match(wsHtml, /Mesh Assets/);
    assert.match(wsHtml, /Components/);
    assert.match(wsHtml, /Parameters/);
    assert.match(wsHtml, /Configuration/);
    assert.match(wsHtml, /Regions/);
    assert.match(wsHtml, /Bindings/);
    assert.match(wsHtml, /Validation/);
    assert.match(wsHtml, /id="developer-semantic-regions-panel"/);
    assert.match(wsHtml, /id="developer-geometry-bindings-panel"/);
    assert.doesNotMatch(wsHtml, /Import Mesh — planned for a future milestone/);
    // ANAT-302UX.1: Planned Tools placeholder cards are removed from active workspace
    assert.doesNotMatch(wsHtml, /Planned Tools/);
    assert.doesNotMatch(wsHtml, /Custom Bindings/);
    assert.doesNotMatch(wsHtml, /Dynamic Parameters/);
    assert.doesNotMatch(wsHtml, /Deformation Operators/);
    assert.doesNotMatch(wsHtml, /Model Library/);
    assert.match(wsHtml, /clean/);
  });
});
