import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Eye,
  Layers,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
} from 'lucide-react';
import {
  ConfigurationPreviewApiError,
  type ConfigurationFieldSchema,
  type ConfigurationProfileStationMeta,
  type ConfigurationSectionSchema,
  type GeometryValidationReport,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type UpdateDraftConfigurationRequest,
  type UpdateDraftConfigurationResponse,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  CONFIGURATION_SUBSECTIONS,
  DEFAULT_CONFIGURATION_SUBSECTION,
  normalizeConfigurationSubSectionId,
  resolveNextConfigurationSubSectionKey,
  transferFocusOutOfHiddenPanels,
  type ConfigurationSubSectionId,
} from './DeveloperWorkspaceState';
import {
  buildConfigurationChangesPatch,
  buildExpressionChangesPatch,
  buildProfileChangesPatch,
  buildUpdateDraftConfigurationPayload,
  buildUpdateDraftExpressionsPayload,
  buildUpdateDraftProfilesPayload,
  createConfigurationConflictState,
  createDraftConfigurationSubmissionGuard,
  extractConfigurationDraftValues,
  extractExpressionDraftValues,
  extractProfileDraftValues,
  extractServerExpressionValue,
  extractServerNumericValue,
  formatConfigurationNumericValue,
  getConfigurationFieldBaselineNumber,
  getEditableExpressionConfigurationSections,
  getEditableNumericConfigurationSections,
  getEditableProfileConfigurationSections,
  getExpressionFieldBaselineString,
  getReadOnlyConfigurationSections,
  hasEditableConfigurationSchema,
  isConfigurationGeometryValidationError,
  isConfigurationRevisionConflictError,
  isDraftConfigurationEditable,
  validateConfigurationDraft,
  validateExpressionDraft,
  validateProfileDraft,
  type ConfigurationConflictState,
} from './draftConfiguration';

export interface ActiveConfigurationPreviewInfo {
  modelId: string;
  draftId: string | null;
  expectedModelRevision: string;
  candidateGeometryConfigRevision: string;
  validation: GeometryValidationReport;
}

export interface DraftConfigurationEditorProps {
  selectedModelId: string | null;
  summary: ModelSummary | null;
  detail: ModelDetail | null;
  catalogError: ModelCatalogError | null;
  selectionError: ModelSelectionError | null;
  loading: boolean;
  activePreview?: ActiveConfigurationPreviewInfo | null;
  onPreviewConfiguration?: (
    modelId: string,
    payload: {
      expectedModelRevision: string;
      changes: Record<string, Record<string, unknown>>;
    }
  ) => Promise<ActiveConfigurationPreviewInfo | null>;
  onClearConfigurationPreview?: () => void;
  onSaveConfiguration?: (
    modelId: string,
    payload: UpdateDraftConfigurationRequest
  ) => Promise<UpdateDraftConfigurationResponse>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
  /** Optional contextual subview requested externally (e.g. Validation diagnostic jump). */
  requestedSubSection?: ConfigurationSubSectionId | null;
  requestedSubSectionSeq?: number;
  /** Optional initial subview override (primarily for deterministic SSR tests). */
  initialSubSection?: ConfigurationSubSectionId;
}

export default function DraftConfigurationEditor({
  selectedModelId,
  summary,
  detail,
  catalogError,
  selectionError,
  loading,
  activePreview = null,
  onPreviewConfiguration,
  onClearConfigurationPreview,
  onSaveConfiguration,
  onReloadDraft,
  onDirtyChange,
  requestedSubSection = null,
  requestedSubSectionSeq = 0,
  initialSubSection,
}: DraftConfigurationEditorProps) {
  const matchedDetail =
    detail && selectedModelId && detail.modelId === selectedModelId ? detail : null;
  const schema = matchedDetail?.configurationSchema ?? null;
  const numericSections = useMemo(
    () => getEditableNumericConfigurationSections(schema),
    [schema]
  );
  const expressionSections = useMemo(
    () => getEditableExpressionConfigurationSections(schema),
    [schema]
  );
  const profileSections = useMemo(
    () => getEditableProfileConfigurationSections(schema),
    [schema]
  );
  const readOnlySections = useMemo(
    () => getReadOnlyConfigurationSections(schema),
    [schema]
  );
  const canEditDraft = isDraftConfigurationEditable(summary, matchedDetail);
  const supportsEditableConfig = hasEditableConfigurationSchema(schema);
  const modelRevision =
    matchedDetail?.modelRevision ?? summary?.modelRevision ?? null;
  const geometryConfigRevision =
    matchedDetail?.geometryConfigRevision ?? summary?.geometryConfigRevision ?? null;

  const availableSubSections = useMemo<ConfigurationSubSectionId[]>(() => {
    const ids: ConfigurationSubSectionId[] = [];
    if (numericSections.length > 0) ids.push('coefficients');
    if (expressionSections.length > 0) ids.push('expressions');
    if (profileSections.length > 0) ids.push('profiles');
    if (readOnlySections.length > 0) ids.push('readonly');
    return ids;
  }, [numericSections.length, expressionSections.length, profileSections.length, readOnlySections.length]);

  const resolvePreferredSubSection = useCallback(
    (preferred?: ConfigurationSubSectionId | null): ConfigurationSubSectionId => {
      if (preferred && availableSubSections.includes(preferred)) {
        return preferred;
      }
      return availableSubSections[0] ?? DEFAULT_CONFIGURATION_SUBSECTION;
    },
    [availableSubSections]
  );

  // Contextual Configuration sub-navigation (Coefficients | Derived Metrics | Profile Stations | Read-only)
  const [activeSubSection, setActiveSubSection] = useState<ConfigurationSubSectionId>(() =>
    initialSubSection && availableSubSections.includes(initialSubSection)
      ? initialSubSection
      : availableSubSections[0] ?? DEFAULT_CONFIGURATION_SUBSECTION
  );
  const lastRequestedSubSeqRef = useRef<number>(requestedSubSectionSeq);

  // Numeric anatomical coefficient state
  const [selectedSectionId, setSelectedSectionId] = useState<string>('');
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});

  // Derived metric expression state (independent from numeric edits)
  const [selectedExprSectionId, setSelectedExprSectionId] = useState<string>('');
  const [selectedMetricKey, setSelectedMetricKey] = useState<string>('');
  const [exprValues, setExprValues] = useState<Record<string, string>>({});

  // Profile station shaping state (independent from coefficients & expressions)
  const [selectedProfileSectionId, setSelectedProfileSectionId] = useState<string>('');
  const [selectedStationIndex, setSelectedStationIndex] = useState<number>(0);
  const [profileValues, setProfileValues] = useState<Record<string, string>>({});

  // Shared preview / save / conflict / diagnostics state
  type EditorTarget = 'numeric' | 'expression' | 'profile';
  const [previewingTarget, setPreviewingTarget] = useState<EditorTarget | null>(null);
  const [savingTarget, setSavingTarget] = useState<EditorTarget | null>(null);
  const [reloading, setReloading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [serverFieldErrors, setServerFieldErrors] = useState<Record<string, string>>({});
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [validationReport, setValidationReport] =
    useState<GeometryValidationReport | null>(null);
  const [conflict, setConflict] = useState<ConfigurationConflictState | null>(null);
  const [conflictScope, setConflictScope] = useState<EditorTarget | null>(null);

  const submissionGuardRef = useRef(createDraftConfigurationSubmissionGuard());
  const prevModelIdRef = useRef<string | null>(null);
  const prevModelRevRef = useRef<string | null>(null);
  const prevGeomRevRef = useRef<string | null>(null);

  // Sync draft values when model switches or saved geometry revision changes.
  // Unbound asset imports or metadata/lifecycle edits advance modelRevision without
  // changing geometryConfigRevision, so preserve unsaved configuration edits in that case.
  useEffect(() => {
    const modelChanged = prevModelIdRef.current !== selectedModelId;
    const geomRevChanged = prevGeomRevRef.current !== geometryConfigRevision;

    if (modelChanged) {
      submissionGuardRef.current.invalidate();
      prevModelIdRef.current = selectedModelId;
      prevModelRevRef.current = modelRevision;
      prevGeomRevRef.current = geometryConfigRevision;
      setDraftValues(extractConfigurationDraftValues(schema));
      setExprValues(extractExpressionDraftValues(schema));
      setProfileValues(extractProfileDraftValues(schema));
      setSelectedSectionId(numericSections[0]?.id ?? '');
      setSelectedExprSectionId(expressionSections[0]?.id ?? '');
      setSelectedMetricKey(expressionSections[0]?.fields[0]?.key ?? '');
      setSelectedProfileSectionId(profileSections[0]?.id ?? '');
      setSelectedStationIndex(profileSections[0]?.stations?.[0]?.index ?? 0);
      setActiveSubSection(resolvePreferredSubSection(initialSubSection));
      setErrorMessage(null);
      setServerFieldErrors({});
      setStatusMessage(null);
      setValidationReport(null);
      setConflict(null);
      setConflictScope(null);
      setPreviewingTarget(null);
      setSavingTarget(null);
      return;
    }

    if (geomRevChanged && matchedDetail) {
      prevModelRevRef.current = modelRevision;
      prevGeomRevRef.current = geometryConfigRevision;
      if (!conflict) {
        setDraftValues(extractConfigurationDraftValues(schema));
        setExprValues(extractExpressionDraftValues(schema));
        setProfileValues(extractProfileDraftValues(schema));
      }
    } else if (prevModelRevRef.current !== modelRevision && matchedDetail) {
      prevModelRevRef.current = modelRevision;
    }
  }, [
    conflict,
    expressionSections,
    geometryConfigRevision,
    matchedDetail,
    modelRevision,
    numericSections,
    profileSections,
    schema,
    selectedModelId,
  ]);

  // Keep selected numeric section valid
  useEffect(() => {
    if (numericSections.length === 0) {
      if (selectedSectionId !== '') setSelectedSectionId('');
      return;
    }
    if (!numericSections.some((sec) => sec.id === selectedSectionId)) {
      setSelectedSectionId(numericSections[0].id);
    }
  }, [numericSections, selectedSectionId]);

  // Keep selected expression section and metric valid
  useEffect(() => {
    if (expressionSections.length === 0) {
      if (selectedExprSectionId !== '') setSelectedExprSectionId('');
      if (selectedMetricKey !== '') setSelectedMetricKey('');
      return;
    }
    const targetSec =
      expressionSections.find((sec) => sec.id === selectedExprSectionId) ??
      expressionSections[0];
    if (targetSec.id !== selectedExprSectionId) {
      setSelectedExprSectionId(targetSec.id);
    }
    if (!targetSec.fields.some((f) => f.key === selectedMetricKey)) {
      setSelectedMetricKey(targetSec.fields[0]?.key ?? '');
    }
  }, [expressionSections, selectedExprSectionId, selectedMetricKey]);

  // Keep selected profile section and station index valid
  useEffect(() => {
    if (profileSections.length === 0) {
      if (selectedProfileSectionId !== '') setSelectedProfileSectionId('');
      if (selectedStationIndex !== 0) setSelectedStationIndex(0);
      return;
    }
    const targetSec =
      profileSections.find((sec) => sec.id === selectedProfileSectionId) ??
      profileSections[0];
    if (targetSec.id !== selectedProfileSectionId) {
      setSelectedProfileSectionId(targetSec.id);
    }
    const stations = targetSec.stations ?? [];
    if (stations.length > 0 && !stations.some((st) => st.index === selectedStationIndex)) {
      setSelectedStationIndex(stations[0].index);
    }
  }, [profileSections, selectedProfileSectionId, selectedStationIndex]);

  // Keep activeSubSection valid when schema changes
  useEffect(() => {
    if (availableSubSections.length === 0) return;
    if (!availableSubSections.includes(activeSubSection)) {
      setActiveSubSection(availableSubSections[0]);
    }
  }, [activeSubSection, availableSubSections]);

  // Respond to external diagnostic jump requests (e.g. Validation -> Derived Metrics or Profile Stations)
  useEffect(() => {
    if (
      requestedSubSectionSeq > lastRequestedSubSeqRef.current &&
      requestedSubSection
    ) {
      lastRequestedSubSeqRef.current = requestedSubSectionSeq;
      const target = normalizeConfigurationSubSectionId(requestedSubSection);
      if (availableSubSections.includes(target)) {
        setActiveSubSection(target);
      }
    }
  }, [availableSubSections, requestedSubSection, requestedSubSectionSeq]);

  // Prevent focus from staying trapped inside a newly hidden configuration subpanel
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const inactiveSubPanels = availableSubSections
      .filter((id) => id !== activeSubSection)
      .map((id) => document.getElementById(`developer-config-subpanel-${id}`));
    const activeSubTab = document.getElementById(
      `developer-config-subtab-${activeSubSection}`
    );
    transferFocusOutOfHiddenPanels(
      inactiveSubPanels,
      activeSubTab,
      document.activeElement
    );
  }, [activeSubSection, availableSubSections]);

  const handleSubTabKeyDown = useCallback(
    (
      e: ReactKeyboardEvent<HTMLButtonElement>,
      currentId: ConfigurationSubSectionId
    ) => {
      const nextId = resolveNextConfigurationSubSectionKey(
        currentId,
        e.key,
        availableSubSections
      );
      if (!nextId) return;
      e.preventDefault();
      setActiveSubSection(nextId);
      if (typeof document !== 'undefined') {
        document.getElementById(`developer-config-subtab-${nextId}`)?.focus();
      }
    },
    [availableSubSections]
  );

  const numericValidation = useMemo(
    () => validateConfigurationDraft(schema, draftValues),
    [schema, draftValues]
  );
  const exprValidation = useMemo(
    () => validateExpressionDraft(schema, exprValues),
    [schema, exprValues]
  );
  const profileValidation = useMemo(
    () => validateProfileDraft(schema, profileValues),
    [schema, profileValues]
  );

  const isNumericDirty =
    canEditDraft && numericSections.length > 0 && numericValidation.changedCount > 0;
  const isExpressionDirty =
    canEditDraft && expressionSections.length > 0 && exprValidation.changedCount > 0;
  const isProfileDirty =
    canEditDraft && profileSections.length > 0 && profileValidation.changedCount > 0;
  const isAnyDirty = isNumericDirty || isExpressionDirty || isProfileDirty;

  const numericDirtySet = useMemo(
    () => new Set(numericValidation.dirtyPaths),
    [numericValidation.dirtyPaths]
  );
  const exprDirtySet = useMemo(
    () => new Set(exprValidation.dirtyPaths),
    [exprValidation.dirtyPaths]
  );
  const profileDirtySet = useMemo(
    () => new Set(profileValidation.dirtyPaths),
    [profileValidation.dirtyPaths]
  );

  useEffect(() => {
    onDirtyChange?.(isAnyDirty);
  }, [isAnyDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const activeNumericSection: ConfigurationSectionSchema | null = useMemo(() => {
    if (numericSections.length === 0) return null;
    return (
      numericSections.find((sec) => sec.id === selectedSectionId) ?? numericSections[0]
    );
  }, [numericSections, selectedSectionId]);

  const activeExprSection: ConfigurationSectionSchema | null = useMemo(() => {
    if (expressionSections.length === 0) return null;
    return (
      expressionSections.find((sec) => sec.id === selectedExprSectionId) ??
      expressionSections[0]
    );
  }, [expressionSections, selectedExprSectionId]);

  const activeMetricField: ConfigurationFieldSchema | null = useMemo(() => {
    if (!activeExprSection || activeExprSection.fields.length === 0) return null;
    return (
      activeExprSection.fields.find((f) => f.key === selectedMetricKey) ??
      activeExprSection.fields[0]
    );
  }, [activeExprSection, selectedMetricKey]);

  const activeProfileSection: ConfigurationSectionSchema | null = useMemo(() => {
    if (profileSections.length === 0) return null;
    return (
      profileSections.find((sec) => sec.id === selectedProfileSectionId) ??
      profileSections[0]
    );
  }, [profileSections, selectedProfileSectionId]);

  const activeProfileStations: ConfigurationProfileStationMeta[] = useMemo(
    () => activeProfileSection?.stations ?? [],
    [activeProfileSection]
  );

  const activeStationMeta: ConfigurationProfileStationMeta | null = useMemo(() => {
    if (activeProfileStations.length === 0) return null;
    return (
      activeProfileStations.find((st) => st.index === selectedStationIndex) ??
      activeProfileStations[0]
    );
  }, [activeProfileStations, selectedStationIndex]);

  const activeProfileScalarFields = useMemo(
    () =>
      (activeProfileSection?.fields ?? []).filter(
        (f) => f.stationIndex === undefined || f.stationIndex === null
      ),
    [activeProfileSection]
  );

  const activeStationFields = useMemo(() => {
    if (!activeProfileSection || !activeStationMeta) return [];
    return activeProfileSection.fields.filter(
      (f) => f.stationIndex === activeStationMeta.index
    );
  }, [activeProfileSection, activeStationMeta]);

  const activePreviewForModel =
    activePreview && activePreview.modelId === selectedModelId ? activePreview : null;
  const displayedValidation =
    validationReport ?? activePreviewForModel?.validation ?? null;

  const busy = previewingTarget !== null || savingTarget !== null || reloading;

  const handleFieldValueChange = useCallback((fieldPath: string, nextValue: string) => {
    setDraftValues((prev) => ({
      ...prev,
      [fieldPath]: nextValue,
    }));
    setStatusMessage(null);
    setErrorMessage(null);
    setServerFieldErrors((prev) => {
      if (!(fieldPath in prev)) return prev;
      const next = { ...prev };
      delete next[fieldPath];
      return next;
    });
  }, []);

  const handleExpressionValueChange = useCallback(
    (fieldPath: string, nextValue: string) => {
      setExprValues((prev) => ({
        ...prev,
        [fieldPath]: nextValue,
      }));
      setStatusMessage(null);
      setErrorMessage(null);
      setServerFieldErrors((prev) => {
        if (!(fieldPath in prev)) return prev;
        const next = { ...prev };
        delete next[fieldPath];
        return next;
      });
    },
    []
  );

  const handleProfileValueChange = useCallback(
    (fieldPath: string, nextValue: string) => {
      setProfileValues((prev) => ({
        ...prev,
        [fieldPath]: nextValue,
      }));
      setStatusMessage(null);
      setErrorMessage(null);
      setServerFieldErrors((prev) => {
        if (!(fieldPath in prev)) return prev;
        const next = { ...prev };
        delete next[fieldPath];
        return next;
      });
    },
    []
  );

  const handleDiscardNumeric = useCallback(() => {
    if (busy) return;
    setDraftValues(extractConfigurationDraftValues(schema));
    setErrorMessage(null);
    setServerFieldErrors({});
    setValidationReport(null);
    if (conflictScope === 'numeric') {
      setConflict(null);
      setConflictScope(null);
    }
    setStatusMessage('Unsaved anatomical coefficient changes discarded.');
    onClearConfigurationPreview?.();
  }, [busy, conflictScope, onClearConfigurationPreview, schema]);

  const handleDiscardExpressions = useCallback(() => {
    if (busy) return;
    setExprValues(extractExpressionDraftValues(schema));
    setErrorMessage(null);
    setServerFieldErrors({});
    setValidationReport(null);
    if (conflictScope === 'expression') {
      setConflict(null);
      setConflictScope(null);
    }
    setStatusMessage('Unsaved derived metric expression changes discarded.');
    onClearConfigurationPreview?.();
  }, [busy, conflictScope, onClearConfigurationPreview, schema]);

  const handleDiscardProfiles = useCallback(() => {
    if (busy) return;
    setProfileValues(extractProfileDraftValues(schema));
    setErrorMessage(null);
    setServerFieldErrors({});
    setValidationReport(null);
    if (conflictScope === 'profile') {
      setConflict(null);
      setConflictScope(null);
    }
    setStatusMessage('Unsaved profile shaping changes discarded.');
    onClearConfigurationPreview?.();
  }, [busy, conflictScope, onClearConfigurationPreview, schema]);

  const runPreview = useCallback(
    async (target: EditorTarget) => {
      const targetValidation =
        target === 'numeric'
          ? numericValidation
          : target === 'expression'
            ? exprValidation
            : profileValidation;
      if (
        !selectedModelId ||
        !canEditDraft ||
        !supportsEditableConfig ||
        !modelRevision ||
        !onPreviewConfiguration ||
        busy ||
        !targetValidation.valid ||
        targetValidation.changedCount === 0
      ) {
        return;
      }

      const token = submissionGuardRef.current.tryAcquire(selectedModelId);
      if (token === null) return;

      setPreviewingTarget(target);
      setErrorMessage(null);
      setServerFieldErrors({});
      setStatusMessage(null);
      setConflict(null);
      setConflictScope(null);

      try {
        const changes =
          target === 'numeric'
            ? buildConfigurationChangesPatch(schema, draftValues)
            : target === 'expression'
              ? buildExpressionChangesPatch(schema, exprValues)
              : buildProfileChangesPatch(schema, profileValues);
        const previewResult = await onPreviewConfiguration(selectedModelId, {
          expectedModelRevision: modelRevision,
          changes,
        });
        if (!submissionGuardRef.current.isCurrent(token, selectedModelId)) {
          return;
        }
        if (previewResult) {
          setValidationReport(previewResult.validation);
          setStatusMessage(
            target === 'expression'
              ? 'Previewing unsaved derived metric expression changes (low-res). Original saved draft is untouched.'
              : target === 'profile'
                ? 'Previewing unsaved profile shaping changes (low-res). Original saved draft is untouched.'
                : 'Previewing unsaved changes (low-res). Original saved draft is untouched.'
          );
        }
      } catch (err) {
        if (!submissionGuardRef.current.isCurrent(token, selectedModelId)) {
          return;
        }
        if (
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        if (isConfigurationRevisionConflictError(err)) {
          setConflict(createConfigurationConflictState(err as ConfigurationPreviewApiError));
          setConflictScope(target);
          setErrorMessage((err as Error).message);
        } else if (isConfigurationGeometryValidationError(err)) {
          const apiErr = err as ConfigurationPreviewApiError;
          setValidationReport(apiErr.validation ?? null);
          setErrorMessage(apiErr.message);
        } else if (err instanceof ConfigurationPreviewApiError) {
          if (err.fieldErrors) setServerFieldErrors(err.fieldErrors);
          if (err.validation) setValidationReport(err.validation);
          setErrorMessage(err.message);
        } else {
          setErrorMessage(
            err instanceof Error ? err.message : 'Unable to preview configuration changes.'
          );
        }
      } finally {
        submissionGuardRef.current.release(token);
        setPreviewingTarget(null);
      }
    },
    [
      busy,
      canEditDraft,
      draftValues,
      exprValidation,
      exprValues,
      modelRevision,
      numericValidation,
      onPreviewConfiguration,
      profileValidation,
      profileValues,
      schema,
      selectedModelId,
      supportsEditableConfig,
    ]
  );

  const executeSave = useCallback(
    async (target: EditorTarget, overrideExpectedModelRevision?: string) => {
      const revToUse = overrideExpectedModelRevision ?? modelRevision;
      const targetValidation =
        target === 'numeric'
          ? numericValidation
          : target === 'expression'
            ? exprValidation
            : profileValidation;
      if (
        !selectedModelId ||
        !canEditDraft ||
        !supportsEditableConfig ||
        !revToUse ||
        !onSaveConfiguration ||
        busy ||
        !targetValidation.valid ||
        targetValidation.changedCount === 0
      ) {
        return;
      }

      const token = submissionGuardRef.current.tryAcquire(selectedModelId);
      if (token === null) return;

      setSavingTarget(target);
      setErrorMessage(null);
      setServerFieldErrors({});
      setStatusMessage(null);

      try {
        const payload =
          target === 'numeric'
            ? buildUpdateDraftConfigurationPayload(schema, draftValues, revToUse)
            : target === 'expression'
              ? buildUpdateDraftExpressionsPayload(schema, exprValues, revToUse)
              : buildUpdateDraftProfilesPayload(schema, profileValues, revToUse);
        const saved = await onSaveConfiguration(selectedModelId, payload);
        if (!submissionGuardRef.current.isCurrent(token, selectedModelId)) {
          return;
        }
        setConflict(null);
        setConflictScope(null);
        setValidationReport(saved.validation ?? null);
        if (saved.model?.configurationSchema) {
          if (target === 'numeric') {
            setDraftValues(extractConfigurationDraftValues(saved.model.configurationSchema));
          } else if (target === 'expression') {
            setExprValues(extractExpressionDraftValues(saved.model.configurationSchema));
          } else {
            setProfileValues(extractProfileDraftValues(saved.model.configurationSchema));
          }
        }
        onClearConfigurationPreview?.();
        setStatusMessage(
          saved.noOp
            ? 'Configuration already matches saved draft (no changes required).'
            : target === 'expression'
              ? 'Derived metric expressions validated and saved.'
              : target === 'profile'
                ? 'Profile shaping changes validated and saved.'
                : 'Anatomical coefficients saved and validated.'
        );
      } catch (err) {
        if (!submissionGuardRef.current.isCurrent(token, selectedModelId)) {
          return;
        }
        if (isConfigurationRevisionConflictError(err)) {
          setConflict(createConfigurationConflictState(err as ConfigurationPreviewApiError));
          setConflictScope(target);
          setErrorMessage((err as Error).message);
        } else if (isConfigurationGeometryValidationError(err)) {
          const apiErr = err as ConfigurationPreviewApiError;
          setValidationReport(apiErr.validation ?? null);
          setErrorMessage(apiErr.message);
        } else if (err instanceof ConfigurationPreviewApiError) {
          if (err.fieldErrors) setServerFieldErrors(err.fieldErrors);
          if (err.validation) setValidationReport(err.validation);
          setErrorMessage(err.message);
        } else {
          setErrorMessage(
            err instanceof Error ? err.message : 'Unable to save configuration changes.'
          );
        }
      } finally {
        submissionGuardRef.current.release(token);
        setSavingTarget(null);
      }
    },
    [
      busy,
      canEditDraft,
      draftValues,
      exprValidation,
      exprValues,
      modelRevision,
      numericValidation,
      onClearConfigurationPreview,
      onSaveConfiguration,
      profileValidation,
      profileValues,
      schema,
      selectedModelId,
      supportsEditableConfig,
    ]
  );

  const handleReloadLatest = useCallback(async () => {
    if (!selectedModelId || !onReloadDraft || busy) return;
    setReloading(true);
    setErrorMessage(null);
    setServerFieldErrors({});
    try {
      const fresh = await onReloadDraft(selectedModelId);
      setConflict(null);
      setConflictScope(null);
      setValidationReport(null);
      onClearConfigurationPreview?.();
      if (fresh?.configurationSchema) {
        setDraftValues(extractConfigurationDraftValues(fresh.configurationSchema));
        setExprValues(extractExpressionDraftValues(fresh.configurationSchema));
        setProfileValues(extractProfileDraftValues(fresh.configurationSchema));
      }
      setStatusMessage('Reloaded latest draft configuration from server.');
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to reload latest draft.'
      );
    } finally {
      setReloading(false);
    }
  }, [busy, onClearConfigurationPreview, onReloadDraft, selectedModelId]);

  const handleRetrySaveWithCurrentRevision = useCallback(async () => {
    if (!conflict?.currentModelRevision) return;
    const target: EditorTarget =
      conflictScope ??
      (isProfileDirty ? 'profile' : isExpressionDirty ? 'expression' : 'numeric');
    await executeSave(target, conflict.currentModelRevision);
  }, [conflict, conflictScope, executeSave, isExpressionDirty, isProfileDirty]);

  const activeMetricServerExpr = useMemo(() => {
    if (!conflict?.currentConfigurationSchema || !activeMetricField) return null;
    return extractServerExpressionValue(
      conflict.currentConfigurationSchema,
      activeMetricField.path
    );
  }, [activeMetricField, conflict]);

  const conflictProfileServerEntries = useMemo(() => {
    if (
      conflictScope !== 'profile' ||
      !conflict?.currentConfigurationSchema ||
      profileValidation.dirtyPaths.length === 0
    ) {
      return [];
    }
    return profileValidation.dirtyPaths
      .slice(0, 6)
      .map((fpath) => ({
        path: fpath,
        localValue: profileValues[fpath] ?? '',
        serverValue: extractServerNumericValue(conflict.currentConfigurationSchema, fpath),
      }))
      .filter((item) => item.serverValue !== null);
  }, [conflict, conflictScope, profileValidation.dirtyPaths, profileValues]);

  if (!selectedModelId || catalogError || selectionError) {
    return null;
  }

  return (
    <section
      aria-label="Anatomical configuration editor"
      aria-busy={busy}
      data-config-editor="true"
      className="mb-5 border-b border-white/10 pb-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sliders className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
          <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-[#d98a5c]">
            Anatomical Configuration
          </h2>
        </div>
        {isAnyDirty && (
          <span
            data-config-dirty="true"
            className="rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
          >
            {numericValidation.changedCount +
              exprValidation.changedCount +
              profileValidation.changedCount}{' '}
            unsaved
          </span>
        )}
      </div>

      {loading && !matchedDetail && (
        <p className="mt-2 text-[11px] text-[#8c93a0]">
          Loading model configuration schema…
        </p>
      )}

      {matchedDetail && !supportsEditableConfig && (
        <div
          data-config-unsupported="true"
          className="mt-2.5 rounded-lg border border-white/10 bg-white/[0.02] p-3 text-[11px] leading-relaxed text-[#949aa6]"
        >
          This model family (
          <span className="font-mono text-[#cfd4de]">{matchedDetail.plugin}</span>) does not
          declare editable anatomical configuration coefficients or derived metrics.
        </div>
      )}

      {matchedDetail && supportsEditableConfig && (
        <div className="mt-2.5 space-y-3">
          {!canEditDraft && (
            <div
              data-config-readonly="true"
              className="flex items-start gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-2 text-[11px] text-[#a7adb9]"
            >
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8c93a0]" aria-hidden="true" />
              <span>
                Read-only {matchedDetail.origin === 'packaged' ? 'packaged' : matchedDetail.status}{' '}
                model. Create an editable draft to preview and save anatomical coefficient or
                derived metric expression changes.
              </span>
            </div>
          )}

          {geometryConfigRevision && (
            <div className="flex items-center justify-between gap-2 rounded border border-white/5 bg-white/[0.02] px-2 py-1 text-[10px] text-[#8c93a0]">
              <span>Geometry rev</span>
              <span
                data-geometry-config-revision={geometryConfigRevision}
                className="font-mono text-[#cfd4de]"
              >
                {geometryConfigRevision.slice(0, 19)}…
              </span>
            </div>
          )}

          {activePreviewForModel && (
            <div
              data-active-config-preview="true"
              className="flex items-center justify-between gap-2 rounded-lg border border-sky-400/35 bg-sky-500/12 px-2.5 py-1.5 text-[11px] text-sky-100"
            >
              <span className="flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5 shrink-0 text-sky-300" aria-hidden="true" />
                <span>Previewing unsaved changes (low-res)</span>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (isProfileDirty) handleDiscardProfiles();
                  if (isExpressionDirty) handleDiscardExpressions();
                  if (isNumericDirty || (!isExpressionDirty && !isProfileDirty))
                    handleDiscardNumeric();
                }}
                className="rounded border border-sky-300/30 px-1.5 py-0.5 text-[10px] font-medium text-sky-100 hover:bg-sky-400/20 cursor-pointer disabled:opacity-50"
              >
                Restore saved
              </button>
            </div>
          )}

          {/* Contextual Sub-Navigation Bar (Coefficients | Derived Metrics | Profile Stations | Read-only) */}
          {availableSubSections.length > 0 && (
            <div
              role="tablist"
              aria-label="Configuration subsections"
              data-config-subnav="true"
              className="flex flex-wrap gap-1 rounded-lg border border-white/10 bg-[#14161a]/80 p-1"
            >
              {CONFIGURATION_SUBSECTIONS.filter((sub) =>
                availableSubSections.includes(sub.id)
              ).map((sub) => {
                const isSelected = activeSubSection === sub.id;
                const dirtyCount =
                  sub.id === 'coefficients'
                    ? numericValidation.changedCount
                    : sub.id === 'expressions'
                      ? exprValidation.changedCount
                      : sub.id === 'profiles'
                        ? profileValidation.changedCount
                        : 0;
                const subCount =
                  sub.id === 'coefficients'
                    ? numericSections.length
                    : sub.id === 'expressions'
                      ? expressionSections.length
                      : sub.id === 'profiles'
                        ? profileSections.length
                        : readOnlySections.length;

                return (
                  <button
                    key={sub.id}
                    id={`developer-config-subtab-${sub.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls={`developer-config-subpanel-${sub.id}`}
                    tabIndex={isSelected ? 0 : -1}
                    data-config-subtab={sub.id}
                    data-config-subtab-dirty={dirtyCount > 0 ? 'true' : undefined}
                    title={sub.description}
                    onClick={() => setActiveSubSection(sub.id)}
                    onKeyDown={(e) => handleSubTabKeyDown(e, sub.id)}
                    className={`flex flex-1 min-w-[92px] items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#d98a5c] ${
                      isSelected
                        ? 'border-[#d98a5c]/50 bg-[#d98a5c]/16 text-[#f5d5c0]'
                        : 'border-transparent bg-transparent text-[#9aa1ae] hover:bg-white/[0.05] hover:text-[#eceef2]'
                    }`}
                  >
                    <span className="truncate">{sub.label}</span>
                    <span className="font-mono text-[9px] opacity-75">({subCount})</span>
                    {dirtyCount > 0 && (
                      <span
                        title={`${dirtyCount} unsaved`}
                        className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] font-semibold text-amber-200"
                      >
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-amber-300"
                        />
                        <span aria-hidden="true">*</span>
                        <span className="sr-only"> ({dirtyCount} unsaved)</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Subview 1: Numeric Anatomical Coefficient Editor (ANAT-224E.2B) */}
          {numericSections.length > 0 && (
            <div
              id="developer-config-subpanel-coefficients"
              role="tabpanel"
              aria-labelledby="developer-config-subtab-coefficients"
              data-config-subpanel="coefficients"
              hidden={activeSubSection !== 'coefficients'}
              aria-hidden={activeSubSection !== 'coefficients'}
              className={
                activeSubSection === 'coefficients'
                  ? 'space-y-2.5 rounded-lg border border-white/10 bg-white/[0.015] p-3'
                  : 'hidden'
              }
              data-numeric-config-section="true"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sliders className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
                  <h3 className="font-display text-[11px] font-semibold uppercase tracking-wider text-[#e2e5ec]">
                    Coefficients
                  </h3>
                </div>
                {canEditDraft && (
                  <span
                    data-numeric-action-state={
                      savingTarget === 'numeric'
                        ? 'saving'
                        : previewingTarget === 'numeric'
                          ? 'previewing'
                          : conflict && conflictScope === 'numeric'
                            ? 'conflict'
                            : isNumericDirty
                              ? 'unsaved'
                              : 'saved'
                    }
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      conflict && conflictScope === 'numeric'
                        ? 'border border-amber-400/40 bg-amber-500/15 text-amber-200'
                        : previewingTarget === 'numeric' || savingTarget === 'numeric'
                          ? 'border border-sky-400/35 bg-sky-500/15 text-sky-200'
                          : isNumericDirty
                            ? 'border border-[#d98a5c]/40 bg-[#d98a5c]/15 text-[#f1c4a8]'
                            : 'border border-emerald-400/25 bg-emerald-500/10 text-emerald-200'
                    }`}
                  >
                    {savingTarget === 'numeric'
                      ? 'Saving…'
                      : previewingTarget === 'numeric'
                        ? 'Previewing…'
                        : conflict && conflictScope === 'numeric'
                          ? 'Conflict'
                          : isNumericDirty
                            ? `${numericValidation.changedCount} unsaved`
                            : 'Saved'}
                  </span>
                )}
              </div>
              <div>
                <label
                  htmlFor="draft-config-section-select"
                  className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                >
                  Configuration Section
                </label>
                <select
                  id="draft-config-section-select"
                  aria-label="Configuration section"
                  value={activeNumericSection?.id ?? ''}
                  onChange={(e) => setSelectedSectionId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-white/10 bg-[#14161a] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
                >
                  {numericSections.map((sec) => {
                    const secModifiedCount = sec.fields.filter(
                      (f) => f.editable && numericDirtySet.has(f.path)
                    ).length;
                    return (
                      <option key={sec.id} value={sec.id}>
                        {sec.label}
                        {secModifiedCount > 0 ? ` (${secModifiedCount} modified)` : ''}
                      </option>
                    );
                  })}
                </select>
                {activeNumericSection?.description && (
                  <p className="mt-1 text-[11px] leading-snug text-[#8c93a0]">
                    {activeNumericSection.description}
                  </p>
                )}
              </div>

              {activeNumericSection && (
                <div className="space-y-2.5">
                  {activeNumericSection.fields.map((field: ConfigurationFieldSchema) => {
                    const baseline = getConfigurationFieldBaselineNumber(field);
                    const inputVal =
                      field.path in draftValues
                        ? draftValues[field.path]
                        : baseline !== null
                          ? formatConfigurationNumericValue(baseline)
                          : String(field.value ?? field.default ?? '');
                    const fieldErr =
                      numericValidation.fieldErrors[field.path] ||
                      serverFieldErrors[field.path] ||
                      null;
                    const isFieldDirty = numericDirtySet.has(field.path);
                    const numericForSlider =
                      Number.isFinite(Number(inputVal)) && inputVal.trim() !== ''
                        ? Number(inputVal)
                        : baseline ?? field.min ?? 0;

                    if (!field.editable) {
                      return (
                        <div
                          key={field.path}
                          data-config-field-readonly={field.path}
                          className="rounded-md border border-white/5 bg-white/[0.015] px-2.5 py-2 opacity-80"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-medium text-[#b5bcc9]">{field.label}</span>
                            <span className="font-mono text-[#8c93a0]">
                              {String(field.value ?? field.default ?? '—')}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[10px] text-[#7c8390]">
                            {field.readOnlyReason || 'Read-only topology or structural field.'}
                          </p>
                        </div>
                      );
                    }

                    const inputId = `cfg-${field.path.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                    return (
                      <div
                        key={field.path}
                        data-config-field={field.path}
                        className={`rounded-md border px-2.5 py-2 ${
                          fieldErr
                            ? 'border-red-400/45 bg-red-500/8'
                            : isFieldDirty
                              ? 'border-[#d98a5c]/40 bg-[#d98a5c]/8'
                              : 'border-white/8 bg-white/[0.02]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor={inputId}
                            className="text-[11px] font-medium text-[#e2e5ec]"
                          >
                            {field.label}
                            {field.unit ? (
                              <span className="ml-1 text-[10px] text-[#8c93a0]">
                                ({field.unit})
                              </span>
                            ) : null}
                          </label>
                          <span className="font-mono text-[10px] text-[#8c93a0]">
                            [{field.min ?? '−∞'}, {field.max ?? '+∞'}]
                          </span>
                        </div>

                        {field.description && (
                          <p className="mt-0.5 text-[10px] leading-snug text-[#8c93a0]">
                            {field.description}
                          </p>
                        )}

                        <div className="mt-1.5 flex items-center gap-2">
                          {typeof field.min === 'number' && typeof field.max === 'number' && (
                            <input
                              type="range"
                              aria-label={`${field.label} slider`}
                              disabled={!canEditDraft || busy}
                              min={field.min}
                              max={field.max}
                              step={field.step ?? 0.01}
                              value={Math.min(field.max, Math.max(field.min, numericForSlider))}
                              onChange={(e) => handleFieldValueChange(field.path, e.target.value)}
                              className="h-1.5 min-w-0 flex-1 accent-[#d98a5c] disabled:opacity-50"
                            />
                          )}
                          <input
                            id={inputId}
                            type="number"
                            aria-label={field.label}
                            disabled={!canEditDraft || busy}
                            min={field.min}
                            max={field.max}
                            step={field.step ?? 0.01}
                            value={inputVal}
                            onChange={(e) => handleFieldValueChange(field.path, e.target.value)}
                            className="w-20 rounded border border-white/15 bg-[#14161a] px-1.5 py-1 text-right font-mono text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none disabled:opacity-55"
                          />
                        </div>

                        {fieldErr && (
                          <p role="alert" className="mt-1 text-[10px] text-red-300">
                            {fieldErr}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {canEditDraft && (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-config-preview-btn="true"
                      disabled={
                        !isNumericDirty ||
                        !numericValidation.valid ||
                        busy ||
                        !onPreviewConfiguration
                      }
                      onClick={() => void runPreview('numeric')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-sky-400/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-medium text-sky-100 hover:bg-sky-500/25 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {previewingTarget === 'numeric' ? 'Previewing…' : 'Preview Changes'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-config-save-btn="true"
                      disabled={
                        !isNumericDirty ||
                        !numericValidation.valid ||
                        busy ||
                        !onSaveConfiguration
                      }
                      onClick={() => void executeSave('numeric')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/10 disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{savingTarget === 'numeric' ? 'Saving…' : 'Save'}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    data-config-discard-btn="true"
                    disabled={(!isNumericDirty && !activePreviewForModel) || busy}
                    onClick={handleDiscardNumeric}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-white/12 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Subview 2: Separate Derived Metrics Expression Editor (ANAT-224E.3B) */}
          {expressionSections.length > 0 && (
            <div
              id="developer-config-subpanel-expressions"
              role="tabpanel"
              aria-labelledby="developer-config-subtab-expressions"
              data-config-subpanel="expressions"
              hidden={activeSubSection !== 'expressions'}
              aria-hidden={activeSubSection !== 'expressions'}
              className={
                activeSubSection === 'expressions'
                  ? 'space-y-2.5 rounded-lg border border-white/10 bg-white/[0.015] p-3'
                  : 'hidden'
              }
            >
              <div id="developer-expression-editor" data-expression-editor="true" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Code2 className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
                  <h3 className="font-display text-[11px] font-semibold uppercase tracking-wider text-[#e2e5ec]">
                    Derived Metrics
                  </h3>
                </div>
                {isExpressionDirty && (
                  <span
                    data-expression-dirty="true"
                    className="rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                  >
                    {exprValidation.changedCount} modified
                  </span>
                )}
              </div>

              <div>
                <label
                  htmlFor="draft-expr-section-select"
                  className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                >
                  Expression Section
                </label>
                <select
                  id="draft-expr-section-select"
                  aria-label="Expression section"
                  value={activeExprSection?.id ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSelectedExprSectionId(nextId);
                    const nextSec = expressionSections.find((s) => s.id === nextId);
                    setSelectedMetricKey(nextSec?.fields[0]?.key ?? '');
                  }}
                  className="mt-1 w-full rounded-md border border-white/10 bg-[#14161a] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
                >
                  {expressionSections.map((sec) => {
                    const modCount = sec.fields.filter((f) => exprDirtySet.has(f.path)).length;
                    return (
                      <option key={sec.id} value={sec.id}>
                        {sec.label} ({sec.fields.length})
                        {modCount > 0 ? ` · ${modCount} modified` : ''}
                      </option>
                    );
                  })}
                </select>
                {activeExprSection?.description && (
                  <p className="mt-1 text-[10px] leading-snug text-[#8c93a0]">
                    {activeExprSection.description}
                  </p>
                )}
              </div>

              {activeExprSection && activeExprSection.fields.length > 0 && (
                <div>
                  <label
                    htmlFor="draft-expr-metric-select"
                    className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                  >
                    Derived Metric ({activeExprSection.fields.length})
                  </label>
                  <select
                    id="draft-expr-metric-select"
                    aria-label="Derived metric"
                    value={activeMetricField?.key ?? ''}
                    onChange={(e) => setSelectedMetricKey(e.target.value)}
                    className="mt-1 w-full rounded-md border border-white/10 bg-[#14161a] px-2.5 py-1.5 font-mono text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
                  >
                    {activeExprSection.fields.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.key} — {m.label}
                        {exprDirtySet.has(m.path) ? ' *' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {activeMetricField && activeExprSection && (
                <div className="space-y-2 rounded-md border border-white/8 bg-[#14161a]/70 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase tracking-wide text-[#8c93a0]">
                        Metric ID (read-only)
                      </span>
                      <p
                        data-expression-metric-id={activeMetricField.key}
                        className="truncate font-mono text-xs font-semibold text-[#eceef2]"
                      >
                        {activeMetricField.key}
                      </p>
                    </div>
                    {activeMetricField.requiredOutput && (
                      <span className="shrink-0 rounded border border-white/15 bg-white/[0.04] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[#b5bcc9]">
                        Required output
                      </span>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="draft-expr-formula-input"
                      className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                    >
                      Formula ({activeMetricField.label})
                    </label>
                    <textarea
                      id="draft-expr-formula-input"
                      data-expression-input="true"
                      aria-label={`Formula for ${activeMetricField.key}`}
                      rows={3}
                      readOnly={!canEditDraft}
                      disabled={!canEditDraft || busy}
                      value={
                        activeMetricField.path in exprValues
                          ? exprValues[activeMetricField.path]
                          : getExpressionFieldBaselineString(activeMetricField)
                      }
                      onChange={(e) =>
                        handleExpressionValueChange(activeMetricField.path, e.target.value)
                      }
                      className="mt-1 w-full rounded-md border border-white/15 bg-[#101216] px-2 py-1.5 font-mono text-[11px] leading-relaxed text-[#eceef2] focus:border-[#d98a5c] focus:outline-none disabled:opacity-60"
                    />
                    {(exprValidation.fieldErrors[activeMetricField.path] ||
                      serverFieldErrors[activeMetricField.path]) && (
                      <p
                        role="alert"
                        data-expression-field-error="true"
                        className="mt-1 text-[10px] leading-snug text-red-300"
                      >
                        {exprValidation.fieldErrors[activeMetricField.path] ||
                          serverFieldErrors[activeMetricField.path]}
                      </p>
                    )}
                  </div>

                  {/* Referenced parameters & derived metrics */}
                  <div className="space-y-1.5 pt-0.5 text-[10px]">
                    <div data-expression-ref-params="true">
                      <span className="text-[#8c93a0]">Referenced parameters: </span>
                      {activeMetricField.referencedParameters &&
                      activeMetricField.referencedParameters.length > 0 ? (
                        <span className="font-mono text-[#d98a5c]">
                          {activeMetricField.referencedParameters.join(', ')}
                        </span>
                      ) : (
                        <span className="text-[#7c8390]">None (constant or metric-derived)</span>
                      )}
                    </div>
                    <div data-expression-ref-metrics="true">
                      <span className="text-[#8c93a0]">Referenced metrics: </span>
                      {activeMetricField.referencedMetrics &&
                      activeMetricField.referencedMetrics.length > 0 ? (
                        <span className="font-mono text-sky-300">
                          {activeMetricField.referencedMetrics.join(', ')}
                        </span>
                      ) : (
                        <span className="text-[#7c8390]">None</span>
                      )}
                    </div>
                    {activeExprSection.allowedFunctions &&
                      activeExprSection.allowedFunctions.length > 0 && (
                        <p className="text-[10px] leading-snug text-[#7c8390]">
                          Allowed functions:{' '}
                          <span className="font-mono text-[#9ea6b5]">
                            {activeExprSection.allowedFunctions.join(', ')}
                          </span>
                        </p>
                      )}
                  </div>
                </div>
              )}

              {canEditDraft && (
                <div className="space-y-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-expression-preview-btn="true"
                      disabled={
                        !isExpressionDirty ||
                        !exprValidation.valid ||
                        busy ||
                        !onPreviewConfiguration
                      }
                      onClick={() => void runPreview('expression')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-sky-400/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-medium text-sky-100 hover:bg-sky-500/25 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {previewingTarget === 'expression' ? 'Previewing…' : 'Preview Changes'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-expression-save-btn="true"
                      disabled={
                        !isExpressionDirty ||
                        !exprValidation.valid ||
                        busy ||
                        !onSaveConfiguration
                      }
                      onClick={() => void executeSave('expression')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/10 disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{savingTarget === 'expression' ? 'Saving…' : 'Save'}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    data-expression-discard-btn="true"
                    disabled={(!isExpressionDirty && !activePreviewForModel) || busy}
                    onClick={handleDiscardExpressions}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-white/12 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              )}
              </div>
            </div>
          )}

          {/* Subview 3: Separate Profile Station Shaping Editor (ANAT-224E.4B) */}
          {profileSections.length > 0 && (
            <div
              id="developer-config-subpanel-profiles"
              role="tabpanel"
              aria-labelledby="developer-config-subtab-profiles"
              data-config-subpanel="profiles"
              hidden={activeSubSection !== 'profiles'}
              aria-hidden={activeSubSection !== 'profiles'}
              className={
                activeSubSection === 'profiles'
                  ? 'space-y-2.5 rounded-lg border border-white/10 bg-white/[0.015] p-3'
                  : 'hidden'
              }
            >
              <div id="developer-profile-editor" data-profile-editor="true" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
                  <h3 className="font-display text-[11px] font-semibold uppercase tracking-wider text-[#e2e5ec]">
                    Profile Stations
                  </h3>
                </div>
                {isProfileDirty && (
                  <span
                    data-profile-dirty="true"
                    className="rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                  >
                    {profileValidation.changedCount} modified
                  </span>
                )}
              </div>

              <div>
                <label
                  htmlFor="draft-profile-section-select"
                  className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                >
                  Profile Group
                </label>
                <select
                  id="draft-profile-section-select"
                  aria-label="Profile group"
                  value={activeProfileSection?.id ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSelectedProfileSectionId(nextId);
                    const nextSec = profileSections.find((s) => s.id === nextId);
                    setSelectedStationIndex(nextSec?.stations?.[0]?.index ?? 0);
                  }}
                  className="mt-1 w-full rounded-md border border-white/10 bg-[#14161a] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
                >
                  {profileSections.map((sec) => {
                    const modCount = sec.fields.filter(
                      (f) => f.editable && profileDirtySet.has(f.path)
                    ).length;
                    const stCountText =
                      typeof sec.stationCount === 'number'
                        ? ` (${sec.stationCount} stations)`
                        : '';
                    return (
                      <option key={sec.id} value={sec.id}>
                        {sec.label}
                        {stCountText}
                        {modCount > 0 ? ` · ${modCount} modified` : ''}
                      </option>
                    );
                  })}
                </select>
                {activeProfileSection?.description && (
                  <p className="mt-1 text-[10px] leading-snug text-[#8c93a0]">
                    {activeProfileSection.description}
                  </p>
                )}
              </div>

              {/* Section-level scalars & read-only structural metadata */}
              {activeProfileScalarFields.length > 0 && (
                <details
                  open={activeProfileStations.length === 0}
                  className="rounded-md border border-white/8 bg-[#14161a]/50 px-2.5 py-2"
                >
                  <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-[#cfd4de]">
                    Profile Scalars &amp; Invariants ({activeProfileScalarFields.length})
                  </summary>
                  <div className="mt-2 max-h-56 space-y-2 overflow-y-auto pr-1 studio-scroll">
                    {activeProfileScalarFields.map((field) => {
                      if (!field.editable) {
                        return (
                          <div
                            key={field.path}
                            data-profile-field-readonly={field.path}
                            className="rounded border border-white/5 bg-white/[0.015] px-2 py-1.5 opacity-80"
                          >
                            <div className="flex items-center justify-between gap-2 text-[10px]">
                              <span className="font-medium text-[#b5bcc9]">{field.label}</span>
                              <span className="font-mono text-[#8c93a0]">
                                {String(field.value ?? field.default ?? '—')}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[9px] text-[#7c8390]">
                              {field.readOnlyReason || 'Read-only structural profile field.'}
                            </p>
                          </div>
                        );
                      }
                      const baseline = getConfigurationFieldBaselineNumber(field);
                      const inputVal =
                        field.path in profileValues
                          ? profileValues[field.path]
                          : baseline !== null
                            ? formatConfigurationNumericValue(baseline)
                            : '';
                      const fieldErr =
                        profileValidation.fieldErrors[field.path] ||
                        serverFieldErrors[field.path] ||
                        null;
                      const isFieldDirty = profileDirtySet.has(field.path);
                      const numericForSlider =
                        Number.isFinite(Number(inputVal)) && inputVal.trim() !== ''
                          ? Number(inputVal)
                          : baseline ?? field.min ?? 0;
                      const inputId = `prof-${field.path.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                      return (
                        <div
                          key={field.path}
                          data-profile-field={field.path}
                          className={`rounded border px-2 py-1.5 ${
                            fieldErr
                              ? 'border-red-400/45 bg-red-500/8'
                              : isFieldDirty
                                ? 'border-[#d98a5c]/40 bg-[#d98a5c]/8'
                                : 'border-white/8 bg-white/[0.02]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={inputId}
                              className="text-[10px] font-medium text-[#e2e5ec]"
                            >
                              {field.label}
                              {field.unit ? (
                                <span className="ml-1 text-[9px] text-[#8c93a0]">
                                  ({field.unit})
                                </span>
                              ) : null}
                            </label>
                            <span className="font-mono text-[9px] text-[#8c93a0]">
                              [{field.min ?? '−∞'}, {field.max ?? '+∞'}]
                            </span>
                          </div>
                          {field.description && (
                            <p className="mt-0.5 text-[9px] leading-snug text-[#8c93a0]">
                              {field.description}
                            </p>
                          )}
                          <div className="mt-1 flex items-center gap-2">
                            {typeof field.min === 'number' && typeof field.max === 'number' && (
                              <input
                                type="range"
                                aria-label={`${field.label} slider`}
                                disabled={!canEditDraft || busy}
                                min={field.min}
                                max={field.max}
                                step={field.step ?? 0.01}
                                value={Math.min(field.max, Math.max(field.min, numericForSlider))}
                                onChange={(e) =>
                                  handleProfileValueChange(field.path, e.target.value)
                                }
                                className="h-1.5 min-w-0 flex-1 accent-[#d98a5c] disabled:opacity-50"
                              />
                            )}
                            <input
                              id={inputId}
                              type="number"
                              aria-label={field.label}
                              disabled={!canEditDraft || busy}
                              min={field.min}
                              max={field.max}
                              step={field.step ?? 0.01}
                              value={inputVal}
                              onChange={(e) =>
                                handleProfileValueChange(field.path, e.target.value)
                              }
                              className="w-20 rounded border border-white/15 bg-[#14161a] px-1.5 py-0.5 text-right font-mono text-[10px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none disabled:opacity-55"
                            />
                          </div>
                          {fieldErr && (
                            <p role="alert" className="mt-1 text-[10px] text-red-300">
                              {fieldErr}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </details>
              )}

              {/* Indexed station selector & station numeric fields */}
              {activeProfileStations.length > 0 && (
                <div className="space-y-2">
                  <div>
                    <label
                      htmlFor="draft-profile-station-select"
                      className="block text-[10px] font-medium uppercase tracking-wide text-[#8c93a0]"
                    >
                      Station ({activeProfileStations.length} fixed)
                    </label>
                    <select
                      id="draft-profile-station-select"
                      aria-label="Profile station"
                      value={activeStationMeta?.index ?? 0}
                      onChange={(e) => setSelectedStationIndex(Number(e.target.value))}
                      className="mt-1 w-full rounded-md border border-white/10 bg-[#14161a] px-2.5 py-1.5 font-mono text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
                    >
                      {activeProfileStations.map((st) => {
                        const stDirty = (activeProfileSection?.fields ?? []).some(
                          (f) =>
                            f.stationIndex === st.index &&
                            f.editable &&
                            profileDirtySet.has(f.path)
                        );
                        return (
                          <option key={st.index} value={st.index}>
                            {st.label}
                            {stDirty ? ' *' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  {activeStationMeta && (
                    <div
                      data-profile-station-readonly="true"
                      className="rounded border border-white/8 bg-[#14161a]/70 px-2.5 py-1.5 text-[10px] text-[#9aa1ae]"
                    >
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                        <span>
                          Index:{' '}
                          <strong className="font-mono text-[#eceef2]">
                            {activeStationMeta.index}
                          </strong>
                        </span>
                        {Object.entries(activeStationMeta.readOnlyIdentifiers ?? {}).map(
                          ([k, v]) => (
                            <span key={k}>
                              {k}:{' '}
                              <strong className="font-mono text-[#cfd4de]">
                                {typeof v === 'number' ? v.toFixed(3) : String(v)}
                              </strong>
                            </span>
                          )
                        )}
                      </div>
                      <p className="mt-0.5 text-[9px] text-[#7c8390]">
                        Station index, s position, and symbolic landmark/multiplier tags are
                        read-only.
                      </p>
                    </div>
                  )}

                  <div className="space-y-2">
                    {activeStationFields.map((field) => {
                      if (!field.editable) {
                        return (
                          <div
                            key={field.path}
                            data-profile-field-readonly={field.path}
                            className="rounded border border-white/5 bg-white/[0.015] px-2.5 py-1.5 opacity-80"
                          >
                            <div className="flex items-center justify-between gap-2 text-[10px]">
                              <span className="font-medium text-[#b5bcc9]">{field.label}</span>
                              <span className="font-mono text-[#8c93a0]">
                                {String(field.value ?? field.default ?? '—')}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[9px] text-[#7c8390]">
                              {field.readOnlyReason || 'Read-only structural station field.'}
                            </p>
                          </div>
                        );
                      }

                      const baseline = getConfigurationFieldBaselineNumber(field);
                      const inputVal =
                        field.path in profileValues
                          ? profileValues[field.path]
                          : baseline !== null
                            ? formatConfigurationNumericValue(baseline)
                            : '';
                      const fieldErr =
                        profileValidation.fieldErrors[field.path] ||
                        serverFieldErrors[field.path] ||
                        null;
                      const isFieldDirty = profileDirtySet.has(field.path);
                      const numericForSlider =
                        Number.isFinite(Number(inputVal)) && inputVal.trim() !== ''
                          ? Number(inputVal)
                          : baseline ?? field.min ?? 0;
                      const inputId = `prof-${field.path.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

                      return (
                        <div
                          key={field.path}
                          data-profile-field={field.path}
                          className={`rounded-md border px-2.5 py-2 ${
                            fieldErr
                              ? 'border-red-400/45 bg-red-500/8'
                              : isFieldDirty
                                ? 'border-[#d98a5c]/40 bg-[#d98a5c]/8'
                                : 'border-white/8 bg-white/[0.02]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={inputId}
                              className="text-[11px] font-medium text-[#e2e5ec]"
                            >
                              {field.label}
                              {field.unit ? (
                                <span className="ml-1 text-[10px] text-[#8c93a0]">
                                  ({field.unit})
                                </span>
                              ) : null}
                            </label>
                            <span className="font-mono text-[10px] text-[#8c93a0]">
                              [{field.min ?? '−∞'}, {field.max ?? '+∞'}]
                            </span>
                          </div>
                          {field.description && (
                            <p className="mt-0.5 text-[10px] leading-snug text-[#8c93a0]">
                              {field.description}
                            </p>
                          )}
                          <div className="mt-1.5 flex items-center gap-2">
                            {typeof field.min === 'number' && typeof field.max === 'number' && (
                              <input
                                type="range"
                                aria-label={`${field.label} slider`}
                                disabled={!canEditDraft || busy}
                                min={field.min}
                                max={field.max}
                                step={field.step ?? 0.01}
                                value={Math.min(field.max, Math.max(field.min, numericForSlider))}
                                onChange={(e) =>
                                  handleProfileValueChange(field.path, e.target.value)
                                }
                                className="h-1.5 min-w-0 flex-1 accent-[#d98a5c] disabled:opacity-50"
                              />
                            )}
                            <input
                              id={inputId}
                              type="number"
                              aria-label={field.label}
                              disabled={!canEditDraft || busy}
                              min={field.min}
                              max={field.max}
                              step={field.step ?? 0.01}
                              value={inputVal}
                              onChange={(e) =>
                                handleProfileValueChange(field.path, e.target.value)
                              }
                              className="w-20 rounded border border-white/15 bg-[#14161a] px-1.5 py-1 text-right font-mono text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none disabled:opacity-55"
                            />
                          </div>
                          {fieldErr && (
                            <p role="alert" className="mt-1 text-[10px] text-red-300">
                              {fieldErr}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {canEditDraft && (
                <div className="space-y-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-profile-preview-btn="true"
                      disabled={
                        !isProfileDirty ||
                        !profileValidation.valid ||
                        busy ||
                        !onPreviewConfiguration
                      }
                      onClick={() => void runPreview('profile')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-sky-400/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-medium text-sky-100 hover:bg-sky-500/25 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {previewingTarget === 'profile' ? 'Previewing…' : 'Preview Changes'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-profile-save-btn="true"
                      disabled={
                        !isProfileDirty ||
                        !profileValidation.valid ||
                        busy ||
                        !onSaveConfiguration
                      }
                      onClick={() => void executeSave('profile')}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/10 disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{savingTarget === 'profile' ? 'Saving…' : 'Save'}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    data-profile-discard-btn="true"
                    disabled={(!isProfileDirty && !activePreviewForModel) || busy}
                    onClick={handleDiscardProfiles}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-white/12 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              )}
              </div>
            </div>
          )}

          {/* Subview 4: Read-only Configuration Sections */}
          {readOnlySections.length > 0 && (
            <div
              id="developer-config-subpanel-readonly"
              role="tabpanel"
              aria-labelledby="developer-config-subtab-readonly"
              data-config-subpanel="readonly"
              data-config-readonly-subpanel="true"
              hidden={activeSubSection !== 'readonly'}
              aria-hidden={activeSubSection !== 'readonly'}
              className={
                activeSubSection === 'readonly'
                  ? 'space-y-2 rounded-lg border border-white/10 bg-white/[0.015] p-3'
                  : 'hidden'
              }
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-[#8c93a0]" aria-hidden="true" />
                  <h3 className="font-display text-[11px] font-semibold uppercase tracking-wider text-[#cfd4de]">
                    Read-only configuration sections ({readOnlySections.length})
                  </h3>
                </div>
                <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[#949aa6]">
                  Protected
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-[#8c93a0]">
                Topology counts, structural profile anchors, materials, component definitions, and plugin-private keys remain read-only.
              </p>
              <ul className="space-y-1.5 text-[11px] text-[#8c93a0]">
                {readOnlySections.map((ro) => (
                  <li
                    key={ro.id}
                    className="rounded-md border border-white/8 bg-[#14161a]/65 px-2.5 py-2 leading-snug"
                  >
                    <span className="font-medium text-[#cfd4de]">{ro.label}:</span>{' '}
                    {ro.readOnlyReason || 'Read-only in this release.'}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* HTTP 409 revision conflict recovery */}
          {conflict && (
            <div
              role="alert"
              data-config-conflict="true"
              className="rounded-lg border border-amber-400/40 bg-amber-500/12 p-2.5 text-[11px] text-amber-100"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-amber-200">Draft revision conflict</p>
                  <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
                  {conflict.currentModelRevision && (
                    <p className="mt-1 font-mono text-[10px] text-amber-200/80">
                      Latest model rev: {conflict.currentModelRevision.slice(0, 20)}…
                    </p>
                  )}
                  {conflictScope === 'expression' &&
                    activeMetricField &&
                    activeMetricServerExpr !== null && (
                      <div
                        data-conflict-server-expression="true"
                        className="mt-1.5 rounded border border-amber-300/25 bg-[#141518]/60 p-1.5 text-[10px]"
                      >
                        <span className="text-amber-200/90">
                          Latest server formula ({activeMetricField.key}):
                        </span>
                        <p className="mt-0.5 break-all font-mono text-amber-100">
                          {activeMetricServerExpr}
                        </p>
                      </div>
                    )}
                  {conflictScope === 'profile' &&
                    conflictProfileServerEntries.length > 0 && (
                      <div
                        data-conflict-server-profile="true"
                        className="mt-1.5 space-y-1 rounded border border-amber-300/25 bg-[#141518]/60 p-1.5 text-[10px]"
                      >
                        <span className="text-amber-200/90">Latest server profile values:</span>
                        {conflictProfileServerEntries.map((entry) => (
                          <p
                            key={entry.path}
                            className="break-all font-mono text-amber-100"
                          >
                            {entry.path}: server={entry.serverValue} (yours={entry.localValue})
                          </p>
                        ))}
                      </div>
                    )}
                </div>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy || !onReloadDraft}
                  onClick={() => void handleReloadLatest()}
                  className="flex flex-1 items-center justify-center gap-1 rounded border border-white/20 bg-white/10 px-2 py-1 text-[10px] font-medium text-[#eceef2] hover:bg-white/20 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
                </button>
                {conflict.currentModelRevision && (
                  <button
                    type="button"
                    disabled={
                      busy ||
                      !onSaveConfiguration ||
                      (conflictScope === 'expression'
                        ? !exprValidation.valid
                        : conflictScope === 'profile'
                          ? !profileValidation.valid
                          : !numericValidation.valid)
                    }
                    onClick={() => void handleRetrySaveWithCurrentRevision()}
                    className="flex-1 rounded bg-amber-400/90 px-2 py-1 text-[10px] font-semibold text-[#141518] hover:bg-amber-300 cursor-pointer disabled:opacity-50"
                  >
                    Retry with my edits
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Error banner */}
          {errorMessage && !conflict && (
            <div
              role="alert"
              data-config-error="true"
              className="rounded-lg border border-red-400/35 bg-red-500/12 px-2.5 py-2 text-[11px] text-red-200"
            >
              {errorMessage}
            </div>
          )}

          {/* Status banner */}
          {statusMessage && !errorMessage && !conflict && (
            <div
              role="status"
              data-config-status="true"
              className="flex items-start gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-200"
            >
              <CheckCircle2
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300"
                aria-hidden="true"
              />
              <span>{statusMessage}</span>
            </div>
          )}

          {/* Tier A/B/C geometry validation diagnostics */}
          {displayedValidation && (
            <div
              data-config-diagnostics="true"
              className="rounded-lg border border-white/10 bg-white/[0.02] p-2.5 text-[11px]"
            >
              <div className="flex items-center justify-between gap-2 text-[10px] text-[#9aa1ae]">
                <span className="font-semibold uppercase tracking-wide text-[#cfd4de]">
                  Geometry Validation
                </span>
                <span className="font-mono">
                  {displayedValidation.summary.vertexCount.toLocaleString()} v ·{' '}
                  {displayedValidation.summary.triangleCount.toLocaleString()} t
                </span>
              </div>

              {displayedValidation.errors.length > 0 && (
                <ul className="mt-1.5 space-y-1 text-red-200" aria-label="Validation errors">
                  {displayedValidation.errors.map((issue, idx) => (
                    <li key={`${issue.code}-${idx}`} className="text-[10px] leading-snug">
                      <span className="font-semibold">Error:</span> {issue.message}
                    </li>
                  ))}
                </ul>
              )}

              {displayedValidation.warnings.length > 0 && (
                <ul className="mt-1.5 space-y-1 text-amber-200" aria-label="Validation warnings">
                  {displayedValidation.warnings.map((issue, idx) => (
                    <li key={`${issue.code}-${idx}`} className="text-[10px] leading-snug">
                      <span className="font-semibold">Warning:</span> {issue.message}
                    </li>
                  ))}
                </ul>
              )}

              {displayedValidation.errors.length === 0 &&
                displayedValidation.warnings.length === 0 && (
                  <p className="mt-1 text-[10px] text-emerald-300">
                    All mesh, finite-coordinate, budget, and attachment checks passed.
                  </p>
                )}
            </div>
          )}

        </div>
      )}
    </section>
  );
}
