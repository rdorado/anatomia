import {
  ConfigurationPreviewApiError,
  type ConfigurationFieldSchema,
  type ConfigurationSectionSchema,
  type ModelConfigurationSchema,
  type ModelDetail,
  type ModelSummary,
  type UpdateDraftConfigurationRequest,
} from '../../api/backendClient';

export interface ConfigurationValidationState {
  valid: boolean;
  fieldErrors: Record<string, string>;
  dirtyPaths: string[];
  changedCount: number;
}

export interface ConfigurationConflictState {
  message: string;
  currentModelRevision: string | null;
  currentGeometryConfigRevision: string | null;
  currentUpdatedAt: string | null;
  currentConfigurationSchema: ModelConfigurationSchema | null;
}

export interface DraftConfigurationSubmissionGuard {
  tryAcquire: (modelId: string) => number | null;
  isCurrent: (token: number, modelId: string) => boolean;
  release: (token: number) => void;
  invalidate: () => void;
}

const NUMERIC_EPSILON = 1e-9;
const DEFAULT_MAX_EXPRESSION_LENGTH = 2048;

export function isExpressionConfigurationSection(
  section: ConfigurationSectionSchema
): boolean {
  if (section.kind === 'expressions') return true;
  return (
    Array.isArray(section.fields) &&
    section.fields.some((field) => field.editable && field.type === 'expression')
  );
}

export function isProfileConfigurationSection(
  section: ConfigurationSectionSchema
): boolean {
  return section.kind === 'profile' || section.targetFile === 'profiles.yaml';
}

export function getEditableConfigurationSections(
  schema: ModelConfigurationSchema | null | undefined
): ConfigurationSectionSchema[] {
  if (!schema || !schema.editable || !Array.isArray(schema.sections)) {
    return [];
  }
  return schema.sections.filter(
    (section) =>
      section.editable &&
      Array.isArray(section.fields) &&
      section.fields.some((field) => field.editable)
  );
}

export function getEditableNumericConfigurationSections(
  schema: ModelConfigurationSchema | null | undefined
): ConfigurationSectionSchema[] {
  return getEditableConfigurationSections(schema).filter(
    (section) =>
      !isExpressionConfigurationSection(section) &&
      !isProfileConfigurationSection(section)
  );
}

export function getEditableExpressionConfigurationSections(
  schema: ModelConfigurationSchema | null | undefined
): ConfigurationSectionSchema[] {
  return getEditableConfigurationSections(schema).filter((section) =>
    isExpressionConfigurationSection(section)
  );
}

export function getEditableProfileConfigurationSections(
  schema: ModelConfigurationSchema | null | undefined
): ConfigurationSectionSchema[] {
  return getEditableConfigurationSections(schema).filter((section) =>
    isProfileConfigurationSection(section)
  );
}

export function getReadOnlyConfigurationSections(
  schema: ModelConfigurationSchema | null | undefined
): ConfigurationSectionSchema[] {
  if (!schema || !Array.isArray(schema.sections)) {
    return [];
  }
  return schema.sections.filter((section) => !section.editable);
}

export function hasEditableConfigurationSchema(
  schema: ModelConfigurationSchema | null | undefined
): boolean {
  return getEditableConfigurationSections(schema).length > 0;
}

export function isDraftConfigurationEditable(
  summary: ModelSummary | null | undefined,
  detail: ModelDetail | null | undefined
): boolean {
  const origin = detail?.origin ?? summary?.origin;
  const status = detail?.status ?? summary?.status;
  return origin === 'user-defined' && status === 'draft';
}

export function getConfigurationFieldBaselineNumber(
  field: ConfigurationFieldSchema
): number | null {
  const raw = field.value !== undefined && field.value !== null ? field.value : field.default;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  return null;
}

export function getExpressionFieldBaselineString(
  field: ConfigurationFieldSchema
): string {
  const raw = field.value !== undefined && field.value !== null ? field.value : field.default;
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

export function formatConfigurationNumericValue(value: number): string {
  if (!Number.isFinite(value)) return '';
  return String(Number(value.toFixed(6)));
}

export function extractConfigurationDraftValues(
  schema: ModelConfigurationSchema | null | undefined
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const section of getEditableNumericConfigurationSections(schema)) {
    for (const field of section.fields) {
      if (!field.editable) continue;
      const num = getConfigurationFieldBaselineNumber(field);
      values[field.path] = num !== null ? formatConfigurationNumericValue(num) : '';
    }
  }
  return values;
}

export function extractExpressionDraftValues(
  schema: ModelConfigurationSchema | null | undefined
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const section of getEditableExpressionConfigurationSections(schema)) {
    for (const field of section.fields) {
      if (!field.editable) continue;
      values[field.path] = getExpressionFieldBaselineString(field);
    }
  }
  return values;
}

export function extractProfileDraftValues(
  schema: ModelConfigurationSchema | null | undefined
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const section of getEditableProfileConfigurationSections(schema)) {
    for (const field of section.fields) {
      if (!field.editable) continue;
      const num = getConfigurationFieldBaselineNumber(field);
      values[field.path] = num !== null ? formatConfigurationNumericValue(num) : '';
    }
  }
  return values;
}

export function extractServerNumericValue(
  schema: ModelConfigurationSchema | null | undefined,
  fieldPath: string
): string | null {
  if (!schema || !Array.isArray(schema.sections)) return null;
  for (const section of schema.sections) {
    for (const field of section.fields ?? []) {
      if (field.path === fieldPath) {
        const num = getConfigurationFieldBaselineNumber(field);
        return num !== null ? formatConfigurationNumericValue(num) : null;
      }
    }
  }
  return null;
}

export function extractServerExpressionValue(
  schema: ModelConfigurationSchema | null | undefined,
  fieldPath: string
): string | null {
  if (!schema || !Array.isArray(schema.sections)) return null;
  for (const section of schema.sections) {
    for (const field of section.fields ?? []) {
      if (field.path === fieldPath) {
        return getExpressionFieldBaselineString(field);
      }
    }
  }
  return null;
}

function parseStrictNumericInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

export function validateConfigurationFieldInput(
  field: ConfigurationFieldSchema,
  rawInput: string
): { valid: boolean; numericValue: number | null; error: string | null } {
  if (!field.editable) {
    return {
      valid: false,
      numericValue: null,
      error: field.readOnlyReason || `Field '${field.label}' is read-only.`,
    };
  }

  const parsed = parseStrictNumericInput(rawInput);
  if (parsed === null) {
    return {
      valid: false,
      numericValue: null,
      error: `${field.label} must be a finite number.`,
    };
  }

  if (field.type === 'integer' && !Number.isInteger(parsed)) {
    return {
      valid: false,
      numericValue: null,
      error: `${field.label} must be an integer.`,
    };
  }

  if (field.strictlyPositive && parsed <= 0) {
    return {
      valid: false,
      numericValue: null,
      error: `${field.label} must be strictly positive (> 0).`,
    };
  }

  if (typeof field.min === 'number' && parsed < field.min) {
    return {
      valid: false,
      numericValue: null,
      error: `${field.label} must be at least ${field.min}.`,
    };
  }

  if (typeof field.max === 'number' && parsed > field.max) {
    return {
      valid: false,
      numericValue: null,
      error: `${field.label} must be at most ${field.max}.`,
    };
  }

  return {
    valid: true,
    numericValue: parsed,
    error: null,
  };
}

export function validateExpressionFieldInput(
  field: ConfigurationFieldSchema,
  rawInput: string,
  section?: ConfigurationSectionSchema | null
): { valid: boolean; cleanedValue: string; error: string | null } {
  if (!field.editable) {
    return {
      valid: false,
      cleanedValue: '',
      error: field.readOnlyReason || `Metric '${field.key}' is read-only.`,
    };
  }

  const cleaned = rawInput.trim();
  if (!cleaned) {
    return {
      valid: false,
      cleanedValue: '',
      error: `Expression for '${field.key}' cannot be empty.`,
    };
  }

  const maxLen =
    section?.constraints?.maxExpressionLength ?? DEFAULT_MAX_EXPRESSION_LENGTH;
  if (cleaned.length > maxLen) {
    return {
      valid: false,
      cleanedValue: cleaned,
      error: `Expression for '${field.key}' exceeds maximum length (${maxLen} characters).`,
    };
  }

  if (/[\r\n;]/.test(cleaned)) {
    return {
      valid: false,
      cleanedValue: cleaned,
      error: `Expression for '${field.key}' must be a single arithmetic formula.`,
    };
  }

  // Basic parenthesis balance check; backend AST + boundary validation remains authoritative
  let depth = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        return {
          valid: false,
          cleanedValue: cleaned,
          error: `Expression for '${field.key}' has an unmatched closing parenthesis.`,
        };
      }
    }
  }
  if (depth !== 0) {
    return {
      valid: false,
      cleanedValue: cleaned,
      error: `Expression for '${field.key}' has an unclosed parenthesis.`,
    };
  }

  return {
    valid: true,
    cleanedValue: cleaned,
    error: null,
  };
}

export function validateConfigurationDraft(
  schema: ModelConfigurationSchema | null | undefined,
  draftValues: Record<string, string>
): ConfigurationValidationState {
  const fieldErrors: Record<string, string> = {};
  const dirtyPaths: string[] = [];

  for (const section of getEditableNumericConfigurationSections(schema)) {
    for (const field of section.fields) {
      if (!field.editable) continue;
      const baseline = getConfigurationFieldBaselineNumber(field);
      const raw =
        field.path in draftValues
          ? draftValues[field.path]
          : baseline !== null
            ? formatConfigurationNumericValue(baseline)
            : '';

      const result = validateConfigurationFieldInput(field, raw);
      if (!result.valid) {
        fieldErrors[field.path] = result.error || 'Invalid numeric value.';
        dirtyPaths.push(field.path);
        continue;
      }

      if (
        baseline === null ||
        result.numericValue === null ||
        Math.abs(result.numericValue - baseline) > NUMERIC_EPSILON
      ) {
        dirtyPaths.push(field.path);
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    dirtyPaths,
    changedCount: dirtyPaths.length,
  };
}

export function validateExpressionDraft(
  schema: ModelConfigurationSchema | null | undefined,
  exprValues: Record<string, string>
): ConfigurationValidationState {
  const fieldErrors: Record<string, string> = {};
  const dirtyPaths: string[] = [];

  for (const section of getEditableExpressionConfigurationSections(schema)) {
    for (const field of section.fields) {
      if (!field.editable) continue;
      const baseline = getExpressionFieldBaselineString(field);
      const raw = field.path in exprValues ? exprValues[field.path] : baseline;
      const result = validateExpressionFieldInput(field, raw, section);
      if (!result.valid) {
        fieldErrors[field.path] = result.error || 'Invalid expression.';
        dirtyPaths.push(field.path);
        continue;
      }
      if (result.cleanedValue !== baseline) {
        dirtyPaths.push(field.path);
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    dirtyPaths,
    changedCount: dirtyPaths.length,
  };
}

export function validateProfileDraft(
  schema: ModelConfigurationSchema | null | undefined,
  profileValues: Record<string, string>
): ConfigurationValidationState {
  const fieldErrors: Record<string, string> = {};
  const dirtyPaths: string[] = [];

  for (const section of getEditableProfileConfigurationSections(schema)) {
    const parsedScalars: Record<string, { path: string; val: number }> = {};
    const stationParsed: Record<number, Record<string, { path: string; val: number }>> = {};

    for (const field of section.fields) {
      if (!field.editable) continue;
      const baseline = getConfigurationFieldBaselineNumber(field);
      const raw =
        field.path in profileValues
          ? profileValues[field.path]
          : baseline !== null
            ? formatConfigurationNumericValue(baseline)
            : '';

      const result = validateConfigurationFieldInput(field, raw);
      if (!result.valid) {
        fieldErrors[field.path] = result.error || 'Invalid numeric value.';
        dirtyPaths.push(field.path);
        continue;
      }

      if (result.numericValue !== null) {
        if (field.stationIndex === undefined || field.stationIndex === null) {
          parsedScalars[field.key] = { path: field.path, val: result.numericValue };
        } else {
          if (!stationParsed[field.stationIndex]) {
            stationParsed[field.stationIndex] = {};
          }
          stationParsed[field.stationIndex][field.key] = {
            path: field.path,
            val: result.numericValue,
          };
        }
      }

      if (
        baseline === null ||
        result.numericValue === null ||
        Math.abs(result.numericValue - baseline) > NUMERIC_EPSILON
      ) {
        dirtyPaths.push(field.path);
      }
    }

    // Validate plugin-declared monotonic ratio sequences (e.g. chestRatio < ribsRatio < ...)
    for (const seq of section.monotonicSequences ?? []) {
      let prevKey: string | null = null;
      let prevVal: number | null = null;
      for (const rkey of seq.keys) {
        const entry = parsedScalars[rkey];
        if (!entry) {
          prevKey = null;
          prevVal = null;
          continue;
        }
        if (typeof seq.strictMin === 'number' && entry.val <= seq.strictMin) {
          fieldErrors[entry.path] = `${rkey} must be strictly greater than ${seq.strictMin}.`;
        } else if (
          typeof seq.maxInclusive === 'number' &&
          entry.val > seq.maxInclusive + NUMERIC_EPSILON
        ) {
          fieldErrors[entry.path] = `${rkey} must be at most ${seq.maxInclusive}.`;
        } else if (
          prevVal !== null &&
          prevKey !== null &&
          entry.val <= prevVal + NUMERIC_EPSILON
        ) {
          fieldErrors[entry.path] = `${prevKey} (${prevVal}) must be strictly less than ${rkey} (${entry.val}).`;
        }
        prevKey = rkey;
        prevVal = entry.val;
      }
    }

    // Validate per-station relational bounds (rxMin < rxMax) when present
    for (const stMap of Object.values(stationParsed)) {
      if (stMap.rxMin && stMap.rxMax && stMap.rxMin.val >= stMap.rxMax.val) {
        fieldErrors[stMap.rxMin.path] = `rxMin (${stMap.rxMin.val}) must be strictly less than rxMax (${stMap.rxMax.val}).`;
      }
    }
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    dirtyPaths,
    changedCount: dirtyPaths.length,
  };
}

function insertSectionPatch(
  patch: Record<string, Record<string, unknown>>,
  sectionId: string,
  sectionChanges: Record<string, unknown>
): void {
  const dotIndex = sectionId.indexOf('.');
  if (dotIndex > 0 && dotIndex < sectionId.length - 1) {
    const domain = sectionId.slice(0, dotIndex);
    const childSection = sectionId.slice(dotIndex + 1);
    if (!patch[domain] || typeof patch[domain] !== 'object') {
      patch[domain] = {};
    }
    patch[domain][childSection] = sectionChanges;
  } else {
    patch[sectionId] = sectionChanges;
  }
}

/**
 * Builds a schema-driven nested configuration patch (`{ [domain]: { [sectionKey]: { [fieldKey]: val } } }`)
 * strictly from modified editable numeric fields without hardcoding human section or field names.
 */
export function buildConfigurationChangesPatch(
  schema: ModelConfigurationSchema | null | undefined,
  draftValues: Record<string, string>
): Record<string, Record<string, unknown>> {
  const patch: Record<string, Record<string, unknown>> = {};

  for (const section of getEditableNumericConfigurationSections(schema)) {
    const sectionChanges: Record<string, number> = {};
    for (const field of section.fields) {
      if (!field.editable) continue;
      const baseline = getConfigurationFieldBaselineNumber(field);
      if (!(field.path in draftValues)) continue;
      const validated = validateConfigurationFieldInput(field, draftValues[field.path]);
      if (!validated.valid || validated.numericValue === null) continue;
      if (baseline !== null && Math.abs(validated.numericValue - baseline) <= NUMERIC_EPSILON) {
        continue;
      }
      sectionChanges[field.key] = validated.numericValue;
    }

    if (Object.keys(sectionChanges).length > 0) {
      insertSectionPatch(patch, section.id, sectionChanges);
    }
  }

  return patch;
}

/**
 * Builds a schema-driven nested configuration patch strictly from modified
 * derived metric expression formulas without hardcoding human section or metric names.
 */
export function buildExpressionChangesPatch(
  schema: ModelConfigurationSchema | null | undefined,
  exprValues: Record<string, string>
): Record<string, Record<string, unknown>> {
  const patch: Record<string, Record<string, unknown>> = {};

  for (const section of getEditableExpressionConfigurationSections(schema)) {
    const sectionChanges: Record<string, string> = {};
    for (const field of section.fields) {
      if (!field.editable) continue;
      const baseline = getExpressionFieldBaselineString(field);
      if (!(field.path in exprValues)) continue;
      const validated = validateExpressionFieldInput(field, exprValues[field.path], section);
      if (!validated.valid) continue;
      if (validated.cleanedValue === baseline) continue;
      sectionChanges[field.key] = validated.cleanedValue;
    }

    if (Object.keys(sectionChanges).length > 0) {
      insertSectionPatch(patch, section.id, sectionChanges);
    }
  }

  return patch;
}

function insertNestedPathPatch(
  root: Record<string, unknown>,
  pathSegments: string[],
  leafChanges: Record<string, unknown>
): void {
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < pathSegments.length - 1; i += 1) {
    const seg = pathSegments[i];
    const existing = cursor[seg];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const lastSeg = pathSegments[pathSegments.length - 1];
  cursor[lastSeg] = leafChanges;
}

/**
 * Builds a schema-driven canonical nested profile patch
 * (e.g. `{ profiles: { head: { yOffset: 0.25, stations: { "4": { rx: 0.72 } } } } }`
 * or `{ profiles: { body: { torso: { chestRatio: 0.25, stations: { "2": { rxScale: 1.05 } } } } } }`)
 * strictly from modified editable numeric profile fields without hardcoding human names.
 */
export function buildProfileChangesPatch(
  schema: ModelConfigurationSchema | null | undefined,
  profileValues: Record<string, string>
): Record<string, Record<string, unknown>> {
  const patch: Record<string, Record<string, unknown>> = {};

  for (const section of getEditableProfileConfigurationSections(schema)) {
    const scalarChanges: Record<string, number> = {};
    const stationChanges: Record<string, Record<string, number>> = {};

    for (const field of section.fields) {
      if (!field.editable) continue;
      if (!(field.path in profileValues)) continue;
      const baseline = getConfigurationFieldBaselineNumber(field);
      const validated = validateConfigurationFieldInput(field, profileValues[field.path]);
      if (!validated.valid || validated.numericValue === null) continue;
      if (baseline !== null && Math.abs(validated.numericValue - baseline) <= NUMERIC_EPSILON) {
        continue;
      }

      if (field.stationIndex === undefined || field.stationIndex === null) {
        scalarChanges[field.key] = validated.numericValue;
      } else {
        const idxKey = String(field.stationIndex);
        if (!stationChanges[idxKey]) {
          stationChanges[idxKey] = {};
        }
        stationChanges[idxKey][field.key] = validated.numericValue;
      }
    }

    const sectionChanges: Record<string, unknown> = { ...scalarChanges };
    if (Object.keys(stationChanges).length > 0) {
      sectionChanges.stations = stationChanges;
    }

    if (Object.keys(sectionChanges).length > 0) {
      const segments = section.id.split('.').filter(Boolean);
      if (segments.length >= 2) {
        insertNestedPathPatch(patch as Record<string, unknown>, segments, sectionChanges);
      } else {
        patch[section.id] = sectionChanges;
      }
    }
  }

  return patch;
}

export function buildUpdateDraftConfigurationPayload(
  schema: ModelConfigurationSchema | null | undefined,
  draftValues: Record<string, string>,
  expectedModelRevision: string
): UpdateDraftConfigurationRequest {
  return {
    expectedModelRevision,
    changes: buildConfigurationChangesPatch(schema, draftValues),
  };
}

export function buildUpdateDraftExpressionsPayload(
  schema: ModelConfigurationSchema | null | undefined,
  exprValues: Record<string, string>,
  expectedModelRevision: string
): UpdateDraftConfigurationRequest {
  return {
    expectedModelRevision,
    changes: buildExpressionChangesPatch(schema, exprValues),
  };
}

export function buildUpdateDraftProfilesPayload(
  schema: ModelConfigurationSchema | null | undefined,
  profileValues: Record<string, string>,
  expectedModelRevision: string
): UpdateDraftConfigurationRequest {
  return {
    expectedModelRevision,
    changes: buildProfileChangesPatch(schema, profileValues),
  };
}

export function isConfigurationRevisionConflictError(err: unknown): boolean {
  return (
    err instanceof ConfigurationPreviewApiError &&
    err.status === 409 &&
    err.code === 'revision_conflict'
  );
}

export function isConfigurationGeometryValidationError(err: unknown): boolean {
  return (
    err instanceof ConfigurationPreviewApiError &&
    err.status === 422 &&
    err.code === 'geometry_validation_failed'
  );
}

export function createConfigurationConflictState(
  err: ConfigurationPreviewApiError
): ConfigurationConflictState {
  return {
    message:
      err.message ||
      'Draft was modified since you loaded it. Reload the latest version before saving.',
    currentModelRevision:
      err.currentModelRevision ?? err.currentMetadata?.modelRevision ?? null,
    currentGeometryConfigRevision:
      err.currentGeometryConfigRevision ??
      err.currentMetadata?.geometryConfigRevision ??
      null,
    currentUpdatedAt: err.currentMetadata?.updatedAt ?? null,
    currentConfigurationSchema: err.currentConfigurationSchema ?? null,
  };
}

export function createDraftConfigurationSubmissionGuard(): DraftConfigurationSubmissionGuard {
  let seq = 0;
  let activeToken: number | null = null;
  let activeModelId: string | null = null;

  return {
    tryAcquire(modelId: string): number | null {
      if (activeToken !== null) {
        return null;
      }
      seq += 1;
      activeToken = seq;
      activeModelId = modelId;
      return seq;
    },
    isCurrent(token: number, modelId: string): boolean {
      return activeToken === token && activeModelId === modelId;
    },
    release(token: number): void {
      if (activeToken === token) {
        activeToken = null;
        activeModelId = null;
      }
    },
    invalidate(): void {
      seq += 1;
      activeToken = null;
      activeModelId = null;
    },
  };
}
