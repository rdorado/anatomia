import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  estimateExportOnBackend,
  exportObjOnBackend,
  fetchModelCatalog,
  fetchModelDetail,
  generateModelMesh,
  type DecodedModelMesh,
} from '../../src/api/backendClient';
import ControlDock from '../../src/components/ControlDock';
import ExportModal from '../../src/components/ExportModal';
import ModelSelector, { getModelSelectorEntries } from '../../src/components/ModelSelector';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  applySchemaToSculptCustomization,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  pushSculptHistory,
  reconcileSculptSelectionWithCatalog,
  redoSculptHistory,
  selectDeveloperModel,
  selectSculptModel,
  setSculptParameterValue,
  undoSculptHistory,
  updateActiveSculptCustomization,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import {
  computeBoundsCameraPose,
  computeDecodedModelBounds,
} from '../../src/workspaces/sculpt/cameraFraming';
import {
  buildExportStatsRequest,
  buildGenerationCacheKey,
  buildModelExportRequest,
  buildModelGenerationRequest,
  validateDecodedModelCompatibility,
} from '../../src/workspaces/sculpt/modelGeneration';

const ROOT_DIR = process.cwd();
const HUMAN_TEMPLATE_DIR = path.join(ROOT_DIR, 'data', 'models', 'human');

function startIsolatedBackend(
  dataDir: string,
  modelsDir: string
): Promise<{ proc: ChildProcess; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(ROOT_DIR, 'python_backend', 'server.py');
    const pythonCmd =
      process.env.ANATOMIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

    const proc = spawn(
      pythonCmd,
      [
        '-u',
        scriptPath,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--data-dir',
        dataDir,
        '--models-dir',
        modelsDir,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    );

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error(`Timed out waiting for Python backend startup. stderr:\n${stderrBuf}`));
      }
    }, 15000);

    proc.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const match = /^ANATOMIA_SERVER_READY\s+port=(\d+)\s*$/.exec(line.trim());
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ proc, baseUrl: `http://127.0.0.1:${match[1]}` });
        }
      }
    });

    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    proc.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `Python backend exited early (code=${code}, signal=${signal}). stderr:\n${stderrBuf}`
          )
        );
      }
    });
  });
}

function buildHeadOnlyParametersYaml(): string {
  const raw = fs.readFileSync(path.join(HUMAN_TEMPLATE_DIR, 'parameters.yaml'), 'utf8');
  const lines = raw.split(/\r?\n/);
  const filtered: string[] = [];

  for (const line of lines) {
    // Stop before the body-only parameter block
    if (line.trim().startsWith('# Body Build Parameters')) {
      break;
    }
    // Omit body categories from the categories list
    if (/^\s*-\s*\{id:\s*(build|torso|arms|legs)\b/.test(line)) {
      continue;
    }
    // Restrict shared head/body parameter references strictly to [head]
    let nextLine = line.replace(/affectsComponents:\s*\[head,\s*body\]/g, 'affectsComponents: [head]');
    // Customize defaults so synth_bust is measurably distinct from human and synth_figure
    if (/^\s*gender:/.test(nextLine)) {
      nextLine = nextLine.replace(/default:\s*0\.0\b/, 'default: -0.2');
    }
    if (/^\s*earPoint:/.test(nextLine)) {
      nextLine = nextLine.replace(/default:\s*0\.0\b/, 'default: 0.25');
    }
    filtered.push(nextLine);
  }

  return `${filtered.join('\n')}\n`;
}

function buildHeadOnlyAnatomyYaml(): string {
  const raw = fs.readFileSync(path.join(HUMAN_TEMPLATE_DIR, 'anatomy.yaml'), 'utf8');
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let skippingSection = false;

  for (const line of lines) {
    if (/^derivedBodyMetrics:/.test(line) || /^bodySculpt:/.test(line)) {
      skippingSection = true;
      continue;
    }
    if (skippingSection && /^[a-zA-Z0-9_-]+:/.test(line)) {
      skippingSection = false;
    }
    if (!skippingSection) {
      out.push(line);
    }
  }

  return `${out.join('\n')}\n`;
}

function buildFullFigureParametersYaml(): string {
  let raw = fs.readFileSync(path.join(HUMAN_TEMPLATE_DIR, 'parameters.yaml'), 'utf8');
  // Distinct defaults for synth_figure so schema hydration is observably different
  raw = raw.replace(
    /(^\s*gender:.*?default:\s*)0\.0\b/m,
    '$10.3'
  );
  raw = raw.replace(
    /(^\s*height:.*?default:\s*)0\.0\b/m,
    '$10.2'
  );
  raw = raw.replace(
    /(^\s*waistWidth:.*?default:\s*)0\.0\b/m,
    '$1-0.15'
  );
  return raw;
}

/**
 * Populates an isolated temporary models directory with synthetic model
 * definitions strictly outside production `data/models/`:
 *  - `synth_bust` (published, v1.2.0, head-only, 58 params, low/medium/high)
 *  - `synth_figure` (published, v2.0.0, full-body, 78 params, low/medium only)
 *  - `synth_draft` (draft, v0.5.0, head-only — Developer Mode only)
 *  - `synth_unavailable` (published, v1.0.0, missing plugin — catalog error entry)
 */
function createIsolatedSyntheticModels(modelsDir: string): void {
  const headOnlyParams = buildHeadOnlyParametersYaml();
  const headOnlyAnatomy = buildHeadOnlyAnatomyYaml();
  const headComponentYaml = fs.readFileSync(
    path.join(HUMAN_TEMPLATE_DIR, 'components', 'head.yaml'),
    'utf8'
  );
  const bodyComponentYaml = fs.readFileSync(
    path.join(HUMAN_TEMPLATE_DIR, 'components', 'body.yaml'),
    'utf8'
  );
  const profilesYaml = fs.readFileSync(path.join(HUMAN_TEMPLATE_DIR, 'profiles.yaml'), 'utf8');
  const materialsYaml = fs.readFileSync(path.join(HUMAN_TEMPLATE_DIR, 'materials.yaml'), 'utf8');

  // 1. synth_bust: Published head-only synthetic model
  const bustDir = path.join(modelsDir, 'synth_bust');
  fs.mkdirSync(path.join(bustDir, 'components'), { recursive: true });
  fs.mkdirSync(path.join(bustDir, 'presets'), { recursive: true });
  fs.writeFileSync(
    path.join(bustDir, 'manifest.yaml'),
    [
      'schema_version: "1.0"',
      'model_id: synth_bust',
      'model_version: "1.2.0"',
      'family: human',
      'label: Synthetic Portrait Bust',
      'description: Isolated synthetic head-only portrait model for Phase 2.1 integration verification.',
      'status: published',
      'plugin: human',
      'coordinateSystem:',
      '  units: studio_meters',
      '  upAxis: Y',
      '  forwardAxis: "+Z"',
      '  rightAxis: "+X"',
      '  handedness: right',
      'capabilities:',
      '  fullBody: false',
      '  symmetry: true',
      '  materials: true',
      '  resolution: true',
      '  exportObj: true',
      '  exportMtl: true',
      '  randomization: true',
      '  presets: true',
      '  customPresets: true',
      '  componentVisibility: true',
      '  lipTint: true',
      'modes:',
      '  - id: face',
      '    label: Face',
      '    defaultCategory: identity',
      '    showBody: false',
      '  - id: surface',
      '    label: Surface',
      '    defaultCategory: surface',
      'resolutions:',
      '  low:',
      '    radial: 48',
      '    vertical: 44',
      '    earU: 12',
      '    earV: 16',
      '    eyeSegs: 12',
      '  medium:',
      '    radial: 68',
      '    vertical: 64',
      '    earU: 16',
      '    earV: 22',
      '    eyeSegs: 16',
      '  high:',
      '    radial: 84',
      '    vertical: 76',
      '    earU: 18',
      '    earV: 24',
      '    eyeSegs: 18',
      'components:',
      '  - components/head.yaml',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(bustDir, 'components', 'head.yaml'), headComponentYaml, 'utf8');
  fs.writeFileSync(path.join(bustDir, 'parameters.yaml'), headOnlyParams, 'utf8');
  fs.writeFileSync(path.join(bustDir, 'anatomy.yaml'), headOnlyAnatomy, 'utf8');
  fs.writeFileSync(path.join(bustDir, 'profiles.yaml'), profilesYaml, 'utf8');
  fs.writeFileSync(path.join(bustDir, 'materials.yaml'), materialsYaml, 'utf8');
  fs.writeFileSync(
    path.join(bustDir, 'presets', 'studio_bust.yaml'),
    [
      'id: studio_bust',
      'model_id: synth_bust',
      'model_version: "1.2.0"',
      'name: Studio Bust',
      'subtitle: Synthetic portrait preset',
      'values:',
      '  gender: -0.2',
      '  earPoint: 0.25',
      '',
    ].join('\n'),
    'utf8'
  );

  // 2. synth_figure: Published full-body synthetic model (low + medium resolutions only)
  const figureDir = path.join(modelsDir, 'synth_figure');
  fs.mkdirSync(path.join(figureDir, 'components'), { recursive: true });
  fs.mkdirSync(path.join(figureDir, 'presets'), { recursive: true });
  fs.writeFileSync(
    path.join(figureDir, 'manifest.yaml'),
    [
      'schema_version: "1.0"',
      'model_id: synth_figure',
      'model_version: "2.0.0"',
      'family: human',
      'label: Synthetic Full Figure',
      'description: Isolated synthetic full-body model with distinct defaults and resolutions.',
      'status: published',
      'plugin: human',
      'coordinateSystem:',
      '  units: studio_meters',
      '  upAxis: Y',
      '  forwardAxis: "+Z"',
      '  rightAxis: "+X"',
      '  handedness: right',
      'capabilities:',
      '  fullBody: true',
      '  symmetry: true',
      '  materials: true',
      '  resolution: true',
      '  exportObj: true',
      '  exportMtl: true',
      '  randomization: true',
      '  presets: true',
      '  customPresets: true',
      '  componentVisibility: true',
      '  lipTint: true',
      'modes:',
      '  - id: face',
      '    label: Face',
      '    defaultCategory: identity',
      '    showBody: false',
      '  - id: body',
      '    label: Body',
      '    defaultCategory: build',
      '    showBody: true',
      '  - id: surface',
      '    label: Surface',
      '    defaultCategory: surface',
      'resolutions:',
      '  low:',
      '    radial: 48',
      '    vertical: 44',
      '    earU: 12',
      '    earV: 16',
      '    eyeSegs: 12',
      '    bodyRadial: 28',
      '    bodyVertical: 32',
      '    limbRadial: 14',
      '    limbVertical: 22',
      '  medium:',
      '    radial: 68',
      '    vertical: 64',
      '    earU: 16',
      '    earV: 22',
      '    eyeSegs: 16',
      '    bodyRadial: 36',
      '    bodyVertical: 40',
      '    limbRadial: 16',
      '    limbVertical: 28',
      'components:',
      '  - components/head.yaml',
      '  - components/body.yaml',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(figureDir, 'components', 'head.yaml'), headComponentYaml, 'utf8');
  fs.writeFileSync(path.join(figureDir, 'components', 'body.yaml'), bodyComponentYaml, 'utf8');
  fs.writeFileSync(path.join(figureDir, 'parameters.yaml'), buildFullFigureParametersYaml(), 'utf8');
  fs.copyFileSync(
    path.join(HUMAN_TEMPLATE_DIR, 'anatomy.yaml'),
    path.join(figureDir, 'anatomy.yaml')
  );
  fs.writeFileSync(path.join(figureDir, 'profiles.yaml'), profilesYaml, 'utf8');
  fs.writeFileSync(path.join(figureDir, 'materials.yaml'), materialsYaml, 'utf8');

  // 3. synth_draft: Draft model (visible in Developer Mode, excluded from Sculpt Mode)
  const draftDir = path.join(modelsDir, 'synth_draft');
  fs.mkdirSync(path.join(draftDir, 'components'), { recursive: true });
  fs.writeFileSync(
    path.join(draftDir, 'manifest.yaml'),
    fs
      .readFileSync(path.join(bustDir, 'manifest.yaml'), 'utf8')
      .replace('model_id: synth_bust', 'model_id: synth_draft')
      .replace('model_version: "1.2.0"', 'model_version: "0.5.0"')
      .replace('label: Synthetic Portrait Bust', 'label: Synthetic Draft Study')
      .replace('status: published', 'status: draft'),
    'utf8'
  );
  fs.writeFileSync(path.join(draftDir, 'components', 'head.yaml'), headComponentYaml, 'utf8');
  fs.writeFileSync(path.join(draftDir, 'parameters.yaml'), headOnlyParams, 'utf8');
  fs.writeFileSync(path.join(draftDir, 'anatomy.yaml'), headOnlyAnatomy, 'utf8');
  fs.writeFileSync(path.join(draftDir, 'profiles.yaml'), profilesYaml, 'utf8');
  fs.writeFileSync(path.join(draftDir, 'materials.yaml'), materialsYaml, 'utf8');

  // 4. synth_unavailable: Published model referencing a missing plugin
  const unavailableDir = path.join(modelsDir, 'synth_unavailable');
  fs.mkdirSync(path.join(unavailableDir, 'components'), { recursive: true });
  fs.writeFileSync(
    path.join(unavailableDir, 'manifest.yaml'),
    fs
      .readFileSync(path.join(bustDir, 'manifest.yaml'), 'utf8')
      .replace('model_id: synth_bust', 'model_id: synth_unavailable')
      .replace('model_version: "1.2.0"', 'model_version: "1.0.0"')
      .replace('label: Synthetic Portrait Bust', 'label: Synthetic Unavailable Plugin Model')
      .replace('plugin: human', 'plugin: missing_synth_family'),
    'utf8'
  );
  fs.writeFileSync(path.join(unavailableDir, 'components', 'head.yaml'), headComponentYaml, 'utf8');
  fs.writeFileSync(path.join(unavailableDir, 'parameters.yaml'), headOnlyParams, 'utf8');
  fs.writeFileSync(path.join(unavailableDir, 'anatomy.yaml'), headOnlyAnatomy, 'utf8');
  fs.writeFileSync(path.join(unavailableDir, 'profiles.yaml'), profilesYaml, 'utf8');
  fs.writeFileSync(path.join(unavailableDir, 'materials.yaml'), materialsYaml, 'utf8');
}

describe('Phase 2.1 multi-model end-to-end API integration (isolated synthetic models)', () => {
  it('verifies catalog discovery, selection, schema loading, customization, generation, switching, restoration, OBJ export, and unavailable-model recovery through live backend APIs', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-phase21-e2e-'));
    const dataDir = path.join(tmpRoot, 'data');
    const modelsDir = path.join(tmpRoot, 'models');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(modelsDir, { recursive: true });

    const originalFetch = globalThis.fetch;
    let proc: ChildProcess | null = null;
    const decodedMeshes: DecodedModelMesh[] = [];

    try {
      createIsolatedSyntheticModels(modelsDir);

      // Verify production data/models/ was never touched
      const prodModels = fs.readdirSync(path.join(ROOT_DIR, 'data', 'models')).sort();
      assert.deepEqual(prodModels, ['human']);

      const started = await startIsolatedBackend(dataDir, modelsDir);
      proc = started.proc;
      const { baseUrl } = started;

      // Route relative `/api/...` calls from the real `src/api/backendClient.ts`
      // directly over loopback HTTP to the live isolated Python server.
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === 'string' && input.startsWith('/')) {
          return originalFetch(`${baseUrl}${input}`, init);
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      // =====================================================================
      // 1. CATALOG DISCOVERY
      // =====================================================================
      const fullCatalog = await fetchModelCatalog();
      assert.deepEqual(
        fullCatalog.models.map((m) => m.modelId).sort(),
        ['synth_bust', 'synth_draft', 'synth_figure']
      );
      assert.ok(
        fullCatalog.errors.some(
          (e) => e.modelId === 'synth_unavailable' && e.code === 'plugin_unavailable'
        ),
        'Catalog discovery should report missing-plugin models in errors[]'
      );

      const publishedCatalog = await fetchModelCatalog({ publishedOnly: true });
      assert.deepEqual(
        publishedCatalog.models.map((m) => m.modelId).sort(),
        ['synth_bust', 'synth_figure']
      );
      assert.ok(
        publishedCatalog.errors.some((e) => e.modelId === 'synth_unavailable'),
        'Published-only catalog should still surface broken published model errors'
      );

      const catalogState: ModelCatalogState = {
        models: fullCatalog.models,
        errors: fullCatalog.errors,
        loaded: true,
      };

      // =====================================================================
      // 2. MODEL SELECTION (Sculpt & Developer isolation)
      // =====================================================================
      const sculptEntries = getModelSelectorEntries(
        'sculpt',
        catalogState.models,
        catalogState.errors
      );
      assert.deepEqual(
        sculptEntries.map((e) => e.modelId).sort(),
        ['synth_bust', 'synth_figure']
      );

      const devEntries = getModelSelectorEntries(
        'developer',
        catalogState.models,
        catalogState.errors
      );
      assert.deepEqual(
        devEntries.map((e) => e.modelId).sort(),
        ['synth_bust', 'synth_draft', 'synth_figure', 'synth_unavailable']
      );
      const unavailableDevEntry = devEntries.find((e) => e.modelId === 'synth_unavailable');
      assert.equal(unavailableDevEntry?.selectable, false);

      let sculptState = createInitialSculptSelectionState('synth_bust');
      let devState = createInitialDeveloperState();

      // Draft and unavailable models must be rejected in Sculpt Mode
      const rejectedDraft = selectSculptModel(sculptState, 'synth_draft', catalogState);
      assert.equal(rejectedDraft.selectedModelId, 'synth_bust');
      assert.equal(rejectedDraft.error?.reason, 'unavailable');

      const rejectedUnavailable = selectSculptModel(sculptState, 'synth_unavailable', catalogState);
      assert.equal(rejectedUnavailable.selectedModelId, 'synth_bust');
      assert.equal(rejectedUnavailable.error?.reason, 'unavailable');

      // Developer Mode can select draft without modifying Sculpt Mode
      devState = selectDeveloperModel(devState, 'synth_draft', catalogState);
      assert.equal(devState.selectedModelId, 'synth_draft');
      assert.equal(devState.selectionError, null);
      assert.equal(sculptState.selectedModelId, 'synth_bust');

      // =====================================================================
      // 3. SCHEMA LOADING
      // =====================================================================
      const bustDetail = await fetchModelDetail('synth_bust');
      assert.equal(bustDetail.modelId, 'synth_bust');
      assert.equal(bustDetail.modelVersion, '1.2.0');
      assert.deepEqual(bustDetail.componentIds, ['head']);
      assert.equal(bustDetail.capabilities.fullBody, false);
      assert.equal(bustDetail.parameters.length, 58);
      assert.deepEqual([...bustDetail.resolutions].sort(), ['high', 'low', 'medium']);
      const bustEarPointDef = bustDetail.parameters.find((p) => p.id === 'earPoint');
      const bustGenderDef = bustDetail.parameters.find((p) => p.id === 'gender');
      assert.equal(bustEarPointDef?.default, 0.25);
      assert.equal(bustGenderDef?.default, -0.2);

      sculptState = updateActiveSculptCustomization(sculptState, (curr) =>
        applySchemaToSculptCustomization(curr, bustDetail)
      );
      let activeBust = getActiveSculptCustomization(sculptState);
      assert.equal(activeBust.schemaInitialized, true);
      assert.equal(activeBust.values.earPoint, 0.25);
      assert.equal(activeBust.values.gender, -0.2);
      assert.equal('height' in activeBust.values, false);

      // =====================================================================
      // 4. PARAMETER CUSTOMIZATION (synth_bust)
      // =====================================================================
      assert.ok(bustGenderDef && bustEarPointDef);
      sculptState = updateActiveSculptCustomization(sculptState, (curr) => {
        let next = pushSculptHistory(curr, {
          face: curr.face,
          body: curr.body,
          extra: curr.extraValues,
          values: curr.values,
        });
        next = setSculptParameterValue(next, bustGenderDef, -0.55, bustDetail);
        next = setSculptParameterValue(next, bustEarPointDef, 0.72, bustDetail);
        return { ...next, resolution: 'low' };
      });
      activeBust = getActiveSculptCustomization(sculptState);
      assert.equal(activeBust.values.gender, -0.55);
      assert.equal(activeBust.values.earPoint, 0.72);
      assert.equal(activeBust.history.length, 1);

      // Verify ControlDock renders synth_bust controls without Body mode
      const bustDockHtml = renderToStaticMarkup(
        React.createElement(ControlDock, {
          open: true,
          onToggleOpen: () => {},
          modelDetail: bustDetail,
          selectedModelId: 'synth_bust',
          sculptMode: activeBust.sculptMode,
          onSelectMode: () => {},
          activeCategory: activeBust.activeCategory,
          onSelectCategory: () => {},
          face: activeBust.face,
          body: activeBust.body,
          extraValues: activeBust.extraValues,
          parameterValues: activeBust.values,
          onChangeFaceParam: () => {},
          onChangeBodyParam: () => {},
          onChangeExtraParam: () => {},
          onCommitCharacter: () => {},
          onResetCategory: () => {},
          onResetAll: () => {},
          onRandomize: () => {},
          onUndo: () => {},
          canUndo: activeBust.history.length > 0,
          appearance: activeBust.appearance,
          onChangeAppearance: () => {},
          resolution: activeBust.resolution,
          onChangeResolution: () => {},
          customPresets: activeBust.customPresets,
          onSavePreset: () => {},
          onDeletePreset: () => {},
          meshStats: activeBust.meshStats,
        })
      );
      assert.match(bustDockHtml, /Gender Expression/);
      assert.doesNotMatch(bustDockHtml, />Body</);

      // =====================================================================
      // 5. GEOMETRY GENERATION (synth_bust)
      // =====================================================================
      const bustGenReq = buildModelGenerationRequest({
        modelId: sculptState.selectedModelId,
        modelDetail: bustDetail,
        parameterValues: activeBust.values,
        face: activeBust.face,
        body: activeBust.body,
        extraValues: activeBust.extraValues,
        appearance: activeBust.appearance,
        resolution: activeBust.resolution,
      });
      assert.ok(bustGenReq);
      assert.equal(bustGenReq.modelId, 'synth_bust');
      assert.equal(bustGenReq.resolution, 'low');
      assert.deepEqual(bustGenReq.components, ['head']);
      assert.equal('height' in bustGenReq.values, false);
      assert.equal(bustGenReq.values.earPoint, 0.72);
      assert.equal(bustGenReq.values.gender, -0.55);

      const bustDecoded = await generateModelMesh(bustGenReq);
      decodedMeshes.push(bustDecoded);
      assert.equal(bustDecoded.modelId, 'synth_bust');
      assert.equal(bustDecoded.modelVersion, '1.2.0');
      assert.equal(bustDecoded.includeBody, false);
      assert.equal(bustDecoded.body, undefined);
      assert.equal(bustDecoded.components.body, undefined);
      assert.ok(bustDecoded.components.head);
      assert.ok(bustDecoded.vertexCount > 0);
      assert.ok(bustDecoded.triangleCount > 0);

      const bustCompat = validateDecodedModelCompatibility(bustDecoded, bustDetail);
      assert.equal(bustCompat.compatible, true);
      const bustBounds = computeDecodedModelBounds(bustDecoded);
      assert.equal(bustBounds.valid, true);
      const bustPose = computeBoundsCameraPose(bustBounds, 'threeQuarter');
      assert.ok(Number.isFinite(bustPose.distance) && bustPose.distance > 0);

      // =====================================================================
      // 6. MODEL SWITCHING (synth_bust -> synth_figure)
      // =====================================================================
      sculptState = selectSculptModel(sculptState, 'synth_figure', catalogState);
      assert.equal(sculptState.selectedModelId, 'synth_figure');
      assert.equal(sculptState.error, null);

      const figureDetail = await fetchModelDetail('synth_figure');
      assert.equal(figureDetail.modelId, 'synth_figure');
      assert.equal(figureDetail.modelVersion, '2.0.0');
      assert.deepEqual(figureDetail.componentIds, ['head', 'body']);
      assert.equal(figureDetail.capabilities.fullBody, true);
      assert.equal(figureDetail.parameters.length, 78);
      assert.deepEqual([...figureDetail.resolutions].sort(), ['low', 'medium']);

      sculptState = updateActiveSculptCustomization(sculptState, (curr) =>
        applySchemaToSculptCustomization(curr, figureDetail)
      );
      let activeFigure = getActiveSculptCustomization(sculptState);
      assert.equal(activeFigure.values.height, 0.2);
      assert.equal(activeFigure.values.waistWidth, -0.15);
      assert.equal(activeFigure.values.gender, 0.3);

      // Customize synth_figure with body enabled and request 'high' (falls back to 'medium')
      const figHeightDef = figureDetail.parameters.find((p) => p.id === 'height')!;
      const figWaistDef = figureDetail.parameters.find((p) => p.id === 'waistWidth')!;
      const figGenderDef = figureDetail.parameters.find((p) => p.id === 'gender')!;
      sculptState = updateActiveSculptCustomization(sculptState, (curr) => {
        let next = pushSculptHistory(curr, {
          face: curr.face,
          body: curr.body,
          extra: curr.extraValues,
          values: curr.values,
        });
        next = setSculptParameterValue(next, figHeightDef, 0.45, figureDetail);
        next = setSculptParameterValue(next, figWaistDef, -0.35, figureDetail);
        next = setSculptParameterValue(next, figGenderDef, 0.65, figureDetail);
        return {
          ...next,
          resolution: 'high', // Not supported by synth_figure -> resolves cleanly to 'medium'
          appearance: { ...next.appearance, showBody: true },
        };
      });
      activeFigure = getActiveSculptCustomization(sculptState);

      const figureGenReq = buildModelGenerationRequest({
        modelId: sculptState.selectedModelId,
        modelDetail: figureDetail,
        parameterValues: activeFigure.values,
        face: activeFigure.face,
        body: activeFigure.body,
        extraValues: activeFigure.extraValues,
        appearance: activeFigure.appearance,
        resolution: activeFigure.resolution,
      });
      assert.ok(figureGenReq);
      assert.equal(figureGenReq.modelId, 'synth_figure');
      assert.equal(figureGenReq.resolution, 'medium');
      assert.deepEqual(figureGenReq.components, ['head', 'body']);
      assert.equal(figureGenReq.includeBody, true);
      assert.equal(figureGenReq.values.height, 0.45);
      assert.equal(figureGenReq.values.waistWidth, -0.35);
      assert.notEqual(
        buildGenerationCacheKey(bustGenReq),
        buildGenerationCacheKey(figureGenReq)
      );

      const figureDecoded = await generateModelMesh(figureGenReq);
      decodedMeshes.push(figureDecoded);
      assert.equal(figureDecoded.modelId, 'synth_figure');
      assert.equal(figureDecoded.modelVersion, '2.0.0');
      assert.equal(figureDecoded.includeBody, true);
      assert.ok(figureDecoded.components.body);
      assert.ok(figureDecoded.body?.torso);
      assert.ok(figureDecoded.vertexCount > bustDecoded.vertexCount);
      assert.ok(figureDecoded.triangleCount > bustDecoded.triangleCount);

      const figureCompat = validateDecodedModelCompatibility(figureDecoded, figureDetail);
      assert.equal(figureCompat.compatible, true);
      const figureBounds = computeDecodedModelBounds(figureDecoded);
      assert.equal(figureBounds.valid, true);
      assert.ok(
        figureBounds.groundY < bustBounds.groundY,
        'Full-body figure bounds must extend further down than head-only bust'
      );
      const figurePose = computeBoundsCameraPose(figureBounds, 'threeQuarter');
      assert.ok(
        figurePose.distance > bustPose.distance,
        'Full-body figure camera framing distance must adapt larger than bust'
      );

      // =====================================================================
      // 7. STATE RESTORATION (synth_figure -> synth_bust -> undo/redo -> synth_figure)
      // =====================================================================
      sculptState = selectSculptModel(sculptState, 'synth_bust', catalogState);
      assert.equal(sculptState.selectedModelId, 'synth_bust');
      let restoredBust = getActiveSculptCustomization(sculptState);
      assert.equal(restoredBust.values.gender, -0.55);
      assert.equal(restoredBust.values.earPoint, 0.72);
      assert.equal(restoredBust.appearance.showBody, false);
      assert.equal('height' in restoredBust.values, false);
      assert.equal(restoredBust.history.length, 1);

      // Undo and redo strictly on synth_bust
      sculptState = updateActiveSculptCustomization(sculptState, undoSculptHistory);
      restoredBust = getActiveSculptCustomization(sculptState);
      assert.equal(restoredBust.values.earPoint, 0.25);
      assert.equal(restoredBust.values.gender, -0.2);

      sculptState = updateActiveSculptCustomization(sculptState, redoSculptHistory);
      restoredBust = getActiveSculptCustomization(sculptState);
      assert.equal(restoredBust.values.earPoint, 0.72);
      assert.equal(restoredBust.values.gender, -0.55);

      // Live regeneration after restoration matches Step 5 geometry counts deterministically
      const restoredBustReq = buildModelGenerationRequest({
        modelId: 'synth_bust',
        modelDetail: bustDetail,
        parameterValues: restoredBust.values,
        face: restoredBust.face,
        body: restoredBust.body,
        extraValues: restoredBust.extraValues,
        appearance: restoredBust.appearance,
        resolution: restoredBust.resolution,
      })!;
      const restoredBustMesh = await generateModelMesh(restoredBustReq);
      decodedMeshes.push(restoredBustMesh);
      assert.equal(restoredBustMesh.vertexCount, bustDecoded.vertexCount);
      assert.equal(restoredBustMesh.triangleCount, bustDecoded.triangleCount);

      // Switch back to synth_figure and confirm its independent customization & history stayed intact
      sculptState = selectSculptModel(sculptState, 'synth_figure', catalogState);
      const restoredFigure = getActiveSculptCustomization(sculptState);
      assert.equal(restoredFigure.values.height, 0.45);
      assert.equal(restoredFigure.values.waistWidth, -0.35);
      assert.equal(restoredFigure.values.gender, 0.65);
      assert.equal(restoredFigure.appearance.showBody, true);
      assert.equal(restoredFigure.history.length, 1);
      assert.equal(restoredFigure.future.length, 0);

      // =====================================================================
      // 8. OBJ EXPORT (both synthetic models via live /stats & /export/obj)
      // =====================================================================
      const bustStatsReq = buildExportStatsRequest({
        modelId: 'synth_bust',
        modelDetail: bustDetail,
        resolution: 'low',
        selectedComponents: ['head'],
        parameterValues: restoredBust.values,
        face: restoredBust.face,
        body: restoredBust.body,
        extraValues: restoredBust.extraValues,
        includeBody: true, // Must be suppressed because synth_bust has fullBody: false
        includeEars: true,
        includeEyes: true,
        includeBrows: true,
        includeLashes: true,
      });
      assert.equal(bustStatsReq.includeBody, false);
      const bustEstimate = await estimateExportOnBackend(bustStatsReq);
      assert.ok(bustEstimate.vertices > 0 && bustEstimate.triangles > 0);

      const bustExportReq = buildModelExportRequest({
        modelId: 'synth_bust',
        modelDetail: bustDetail,
        resolution: 'low',
        selectedComponents: ['head'],
        parameterValues: restoredBust.values,
        face: restoredBust.face,
        body: restoredBust.body,
        extraValues: restoredBust.extraValues,
        includeBody: true,
        includeEars: true,
        includeEyes: true,
        includeBrows: true,
        includeLashes: true,
        includeMtl: true,
        filename: 'synth-bust-export.obj',
      });
      const bustExport = await exportObjOnBackend(bustExportReq);
      assert.equal(bustExport.filename, 'synth-bust-export.obj');
      assert.equal(bustExport.mtlFilename, 'synth-bust-export.mtl');
      assert.match(bustExport.objContent, /# Model: synth_bust v1\.2\.0/);
      assert.match(bustExport.objContent, /^o Head_Bust$/m);
      assert.doesNotMatch(bustExport.objContent, /^o Torso$/m);
      assert.match(bustExport.mtlContent ?? '', /^newmtl Skin_Sculpt$/m);

      const figureStatsReq = buildExportStatsRequest({
        modelId: 'synth_figure',
        modelDetail: figureDetail,
        resolution: 'high', // Falls back to 'medium'
        selectedComponents: ['head', 'body'],
        parameterValues: restoredFigure.values,
        face: restoredFigure.face,
        body: restoredFigure.body,
        extraValues: restoredFigure.extraValues,
        includeBody: true,
        includeEars: true,
        includeEyes: true,
        includeBrows: true,
        includeLashes: true,
      });
      assert.equal(figureStatsReq.resolution, 'medium');
      assert.equal(figureStatsReq.includeBody, true);
      const figureEstimate = await estimateExportOnBackend(figureStatsReq);
      assert.ok(figureEstimate.vertices > bustEstimate.vertices);

      const figureExportReq = buildModelExportRequest({
        modelId: 'synth_figure',
        modelDetail: figureDetail,
        resolution: 'high',
        selectedComponents: ['head', 'body'],
        parameterValues: restoredFigure.values,
        face: restoredFigure.face,
        body: restoredFigure.body,
        extraValues: restoredFigure.extraValues,
        includeBody: true,
        includeEars: true,
        includeEyes: true,
        includeBrows: true,
        includeLashes: true,
        includeMtl: true,
        filename: 'synth-figure-export.obj',
      });
      const figureExport = await exportObjOnBackend(figureExportReq);
      assert.equal(figureExport.filename, 'synth-figure-export.obj');
      assert.equal(figureExport.mtlFilename, 'synth-figure-export.mtl');
      assert.match(figureExport.objContent, /# Model: synth_figure v2\.0\.0/);
      assert.match(figureExport.objContent, /^o Head_Neck$/m);
      assert.match(figureExport.objContent, /^o Torso$/m);
      assert.match(figureExport.mtlContent ?? '', /^newmtl Skin_Sculpt$/m);
      assert.ok(figureExport.vertexCount > bustExport.vertexCount);

      // =====================================================================
      // 9. RECOVERY FROM AN UNAVAILABLE MODEL
      // =====================================================================
      // 9a. Unavailable-plugin model remains inspectable in metadata, while
      // generation and OBJ export fail cleanly without harming the server
      const unavailableDetail = await fetchModelDetail('synth_unavailable');
      assert.equal(unavailableDetail.modelId, 'synth_unavailable');
      assert.equal(unavailableDetail.plugin, 'missing_synth_family');

      await assert.rejects(
        () =>
          generateModelMesh({
            modelId: 'synth_unavailable',
            resolution: 'low',
            values: {},
          }),
        /plugin|missing_synth_family|unavailable|not registered/i
      );
      await assert.rejects(
        () =>
          exportObjOnBackend({
            modelId: 'synth_unavailable',
            resolution: 'low',
            values: {},
            includeMtl: false,
            filename: 'unavailable.obj',
          }),
        /plugin|missing_synth_family|unavailable|not registered/i
      );

      // 9b. Remove currently selected `synth_figure` at runtime and re-fetch live catalog
      assert.equal(sculptState.selectedModelId, 'synth_figure');
      fs.rmSync(path.join(modelsDir, 'synth_figure'), { recursive: true, force: true });

      const refreshedCatalog = await fetchModelCatalog();
      assert.deepEqual(
        refreshedCatalog.models.map((m) => m.modelId).sort(),
        ['synth_bust', 'synth_draft']
      );

      await assert.rejects(() => fetchModelDetail('synth_figure'), /not found|synth_figure/i);

      const refreshedCatalogState: ModelCatalogState = {
        models: refreshedCatalog.models,
        errors: refreshedCatalog.errors,
        loaded: true,
      };
      sculptState = reconcileSculptSelectionWithCatalog(sculptState, refreshedCatalogState);
      assert.equal(sculptState.selectedModelId, 'synth_figure');
      assert.equal(sculptState.error?.reason, 'missing');
      assert.match(sculptState.error?.message ?? '', /removed|no longer available/i);
      // In-memory customization for removed model stays intact (no crash / data loss)
      assert.equal(sculptState.byModelId.synth_figure.values.height, 0.45);

      // Verify ModelSelector and ExportModal surface recoverable alerts cleanly
      const selectorAlertHtml = renderToStaticMarkup(
        React.createElement(ModelSelector, {
          workspace: 'sculpt',
          models: refreshedCatalogState.models,
          catalogErrors: refreshedCatalogState.errors,
          selectedModelId: sculptState.selectedModelId,
          onSelectModel: () => {},
          selectionError: sculptState.error,
        })
      );
      assert.match(selectorAlertHtml, /role="alert"/);
      assert.match(selectorAlertHtml, /Synthetic Portrait Bust/);

      const exportBlockedHtml = renderToStaticMarkup(
        React.createElement(ExportModal, {
          open: true,
          onClose: () => {},
          selectedModelId: sculptState.selectedModelId,
          selectionError: sculptState.error,
          modelDetail: figureDetail,
          face: restoredFigure.face,
          body: restoredFigure.body,
          extraValues: restoredFigure.extraValues,
          parameterValues: restoredFigure.values,
          defaultResolution: 'medium',
          defaultIncludeBody: true,
          defaultIncludeEars: true,
          defaultIncludeEyes: true,
          defaultIncludeBrows: true,
          defaultIncludeLashes: true,
        })
      );
      assert.match(exportBlockedHtml, /role="alert"/);

      // 9c. Recover by switching back to available `synth_bust` and running live generate + export
      sculptState = selectSculptModel(sculptState, 'synth_bust', refreshedCatalogState);
      assert.equal(sculptState.selectedModelId, 'synth_bust');
      assert.equal(sculptState.error, null);

      const recoveredBust = getActiveSculptCustomization(sculptState);
      const recoveredGenReq = buildModelGenerationRequest({
        modelId: 'synth_bust',
        modelDetail: bustDetail,
        parameterValues: recoveredBust.values,
        face: recoveredBust.face,
        body: recoveredBust.body,
        extraValues: recoveredBust.extraValues,
        appearance: recoveredBust.appearance,
        resolution: recoveredBust.resolution,
      })!;
      const recoveredMesh = await generateModelMesh(recoveredGenReq);
      decodedMeshes.push(recoveredMesh);
      assert.equal(recoveredMesh.modelId, 'synth_bust');
      assert.equal(recoveredMesh.vertexCount, bustDecoded.vertexCount);

      const recoveredExport = await exportObjOnBackend(bustExportReq);
      assert.match(recoveredExport.objContent, /# Model: synth_bust v1\.2\.0/);
      assert.ok(recoveredExport.vertexCount > 0);
    } finally {
      globalThis.fetch = originalFetch;
      for (const mesh of decodedMeshes) {
        mesh.dispose();
      }
      if (proc && !proc.killed) {
        proc.kill('SIGTERM');
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
