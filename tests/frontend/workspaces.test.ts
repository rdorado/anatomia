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
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import SculptWorkspace from '../../src/workspaces/sculpt/SculptWorkspace';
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
    assert.doesNotMatch(fnBody, /rebuildGeometry/);
    assert.doesNotMatch(fnBody, /updateAppearance/);
    assert.doesNotMatch(fnBody, /fetch\(/);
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

    // Every button inside DeveloperToolbar must be disabled (no fake clickable tools)
    const buttons = toolbarHtml.match(/<button\b[^>]*>/g) ?? [];
    assert.ok(buttons.length >= 6, 'expected planned tool slots in toolbar');
    for (const btn of buttons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }

    const wsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, { state: createInitialDeveloperState() })
    );
    assert.match(wsHtml, /Developer Mode workspace/);
    assert.match(wsHtml, /Developer Mode 3D viewport area/);
    assert.match(wsHtml, /Planned Tools/);
    assert.match(wsHtml, /No authoring mesh document loaded/);
    assert.match(wsHtml, /Mesh Import/);
    assert.match(wsHtml, /Semantic Regions/);
    assert.match(wsHtml, /Custom Bindings/);
    assert.match(wsHtml, /Dynamic Parameters/);
    assert.match(wsHtml, /Deformation Operators/);
    assert.match(wsHtml, /Model Library/);
    assert.match(wsHtml, /clean/);
  });
});
