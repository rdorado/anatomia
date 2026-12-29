import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import {
  DraftMetadataApiError,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type UpdateDraftMetadataRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  MAX_DRAFT_DESCRIPTION_LENGTH,
  MAX_DRAFT_NAME_LENGTH,
  MAX_DRAFT_TAGS,
  MAX_TAG_LENGTH,
  addDraftMetadataTag,
  buildUpdateDraftMetadataPayload,
  createDraftMetadataConflict,
  createDraftMetadataSubmissionGuard,
  extractDraftMetadataRevision,
  extractDraftMetadataValues,
  getMetadataReadOnlyReason,
  hasDraftMetadataChanges,
  isDraftMetadataEditable,
  isRevisionConflictError,
  removeDraftMetadataTag,
  validateDraftMetadata,
  type DraftMetadataConflict,
  type DraftMetadataFieldErrors,
  type DraftMetadataValues,
} from './draftMetadata';

export interface DraftMetadataEditorProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  onSaveMetadata?: (
    modelId: string,
    payload: UpdateDraftMetadataRequest
  ) => Promise<ModelSummary>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
}

export default function DraftMetadataEditor({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  onSaveMetadata,
  onReloadDraft,
  onDirtyChange,
}: DraftMetadataEditorProps) {
  const editable = isDraftMetadataEditable({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });

  const readOnlyReason = !editable
    ? getMetadataReadOnlyReason({
        selectedModelId,
        summary,
        detail,
        catalogError,
        selectionError,
      })
    : null;

  const baseline = useMemo(
    () => extractDraftMetadataValues(summary, detail),
    [
      detail?.label,
      detail?.name,
      detail?.description,
      detail?.tags?.join('\u0000'),
      summary?.label,
      summary?.name,
      summary?.description,
      summary?.tags?.join('\u0000'),
    ]
  );

  const loadedRevision = useMemo(
    () => extractDraftMetadataRevision(summary, detail),
    [detail?.revision, summary?.revision]
  );

  const baselineSignature = useMemo(
    () =>
      `${selectedModelId ?? ''}\u0001${loadedRevision ?? ''}\u0001${baseline.name}\u0001${baseline.description}\u0001${baseline.tags.join('\u0000')}`,
    [selectedModelId, loadedRevision, baseline]
  );

  const [formValues, setFormValues] = useState<DraftMetadataValues>(baseline);
  const [tagInput, setTagInput] = useState('');
  const [tagInputError, setTagInputError] = useState<string | null>(null);
  const [serverFieldErrors, setServerFieldErrors] = useState<DraftMetadataFieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [conflict, setConflict] = useState<DraftMetadataConflict | null>(null);

  const guardRef = useRef(createDraftMetadataSubmissionGuard());
  const selectedModelIdRef = useRef<string | null>(selectedModelId);
  selectedModelIdRef.current = selectedModelId;
  const lastModelIdRef = useRef<string | null>(selectedModelId);
  const conflictRef = useRef<DraftMetadataConflict | null>(conflict);
  conflictRef.current = conflict;
  const dirtyRef = useRef<boolean>(false);

  const validation = useMemo(() => validateDraftMetadata(formValues), [formValues]);
  const isDirty = editable && (Boolean(conflict) || hasDraftMetadataChanges(baseline, formValues));
  dirtyRef.current = isDirty;

  // Reset form cleanly when switching models or when persisted metadata updates cleanly
  // without discarding active unsaved edits or an unresolved conflict banner.
  useEffect(() => {
    const modelChanged = lastModelIdRef.current !== selectedModelId;
    lastModelIdRef.current = selectedModelId;
    if (modelChanged) {
      setFormValues(baseline);
      setTagInput('');
      setTagInputError(null);
      setServerFieldErrors({});
      setSaveError(null);
      setSaveSuccess(null);
      setConflict(null);
      setReloading(false);
      return;
    }
    if (!conflictRef.current && !dirtyRef.current) {
      setFormValues(baseline);
      setTagInput('');
      setTagInputError(null);
      setServerFieldErrors({});
    }
  }, [baselineSignature, selectedModelId]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  if (!selectedModelId) {
    return null;
  }

  if (loading && !summary && !detail) {
    return null;
  }

  if (!editable) {
    if (!readOnlyReason) return null;
    return (
      <section
        aria-label="Draft metadata protection"
        className="border-b border-white/10 pb-4 mb-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
            Draft Metadata
          </h2>
          <span className="inline-flex items-center gap-1 text-[11px] text-[#8c93a0]">
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>Read-only</span>
          </span>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-[#949aa6]">
          {readOnlyReason}
        </p>
      </section>
    );
  }

  const busy = saving || reloading;
  const nameError =
    serverFieldErrors.name ??
    (isDirty || formValues.name.trim() === '' ? validation.fieldErrors.name : undefined);
  const descriptionError =
    serverFieldErrors.description ?? validation.fieldErrors.description;
  const tagsError = tagInputError ?? serverFieldErrors.tags ?? validation.fieldErrors.tags;
  const canSave =
    Boolean(onSaveMetadata) &&
    Boolean(loadedRevision) &&
    !conflict &&
    isDirty &&
    validation.valid &&
    !busy;
  const canDiscard = !conflict && isDirty && !busy;
  const canOverwriteConflict =
    Boolean(conflict) &&
    Boolean(conflict?.currentRevision) &&
    Boolean(onSaveMetadata) &&
    validation.valid &&
    !busy;

  const handleAddTag = () => {
    if (busy) return;
    const res = addDraftMetadataTag(formValues.tags, tagInput);
    if (!res.added) {
      setTagInputError(res.error);
      return;
    }
    setFormValues((prev) => ({ ...prev, tags: res.tags }));
    setTagInput('');
    setTagInputError(null);
    setServerFieldErrors((prev) => ({ ...prev, tags: undefined }));
    setSaveError(null);
    setSaveSuccess(null);
  };

  const handleTagKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleAddTag();
    }
  };

  const handleRemoveTag = (tag: string) => {
    if (busy) return;
    setFormValues((prev) => ({
      ...prev,
      tags: removeDraftMetadataTag(prev.tags, tag),
    }));
    setTagInputError(null);
    setServerFieldErrors((prev) => ({ ...prev, tags: undefined }));
    setSaveError(null);
    setSaveSuccess(null);
  };

  const handleDiscard = () => {
    if (!canDiscard) return;
    setFormValues(baseline);
    setTagInput('');
    setTagInputError(null);
    setServerFieldErrors({});
    setSaveError(null);
    setSaveSuccess(null);
    setConflict(null);
  };

  const executeSave = async (expectedRevision: string | null) => {
    if (!selectedModelId || !onSaveMetadata) return;

    const currentValidation = validateDraftMetadata(formValues);
    if (!currentValidation.valid) {
      setServerFieldErrors(currentValidation.fieldErrors);
      setSaveError(currentValidation.summaryError);
      setSaveSuccess(null);
      return;
    }

    let payload: UpdateDraftMetadataRequest;
    try {
      payload = buildUpdateDraftMetadataPayload(formValues, expectedRevision);
    } catch (err) {
      setSaveError(
        err instanceof Error
          ? err.message
          : 'Draft revision token is missing. Reload the draft before saving.'
      );
      setSaveSuccess(null);
      return;
    }

    const token = guardRef.current.tryAcquire(selectedModelId);
    if (token === null) return;

    setSaving(true);
    setSaveError(null);
    setSaveSuccess(null);
    setServerFieldErrors({});
    setTagInputError(null);

    try {
      const targetModelId = selectedModelId;
      await onSaveMetadata(targetModelId, payload);

      if (
        guardRef.current.isCurrent(token, targetModelId) &&
        selectedModelIdRef.current === targetModelId
      ) {
        setConflict(null);
        setFormValues(currentValidation.normalized);
        setTagInput('');
        setSaveSuccess('Draft metadata saved.');
      }
    } catch (err) {
      if (
        guardRef.current.isCurrent(token, selectedModelId) &&
        selectedModelIdRef.current === selectedModelId
      ) {
        if (isRevisionConflictError(err)) {
          setConflict(createDraftMetadataConflict(err, formValues));
          setSaveError(null);
          setSaveSuccess(null);
        } else {
          if (err instanceof DraftMetadataApiError && err.fieldErrors) {
            setServerFieldErrors({
              name: err.fieldErrors.name,
              description: err.fieldErrors.description,
              tags: err.fieldErrors.tags,
            });
          }
          setSaveError(
            err instanceof Error ? err.message : 'Failed to save draft metadata.'
          );
        }
      }
    } finally {
      guardRef.current.release(token);
      setSaving(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isDirty || conflict) return;
    await executeSave(loadedRevision);
  };

  const handleReloadLatest = async () => {
    if (!selectedModelId || busy) return;
    const targetModelId = selectedModelId;
    setReloading(true);
    setSaveError(null);
    setSaveSuccess(null);
    setServerFieldErrors({});
    setTagInputError(null);

    try {
      let latestValues: DraftMetadataValues | null = null;
      if (onReloadDraft) {
        const refreshed = await onReloadDraft(targetModelId);
        if (selectedModelIdRef.current !== targetModelId) return;
        if (refreshed) {
          latestValues = extractDraftMetadataValues(null, refreshed);
        }
      }
      if (!latestValues && conflict?.currentMetadata) {
        latestValues = extractDraftMetadataValues(conflict.currentMetadata, null);
      }
      if (latestValues) {
        setFormValues(latestValues);
      } else {
        setFormValues(baseline);
      }
      setTagInput('');
      setConflict(null);
      setSaveSuccess('Loaded latest draft metadata.');
    } catch (err) {
      if (selectedModelIdRef.current === targetModelId) {
        setSaveError(
          err instanceof Error ? err.message : 'Failed to reload latest draft metadata.'
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const handleOverwriteWithMyEdits = async () => {
    if (!conflict || !conflict.currentRevision || busy) return;
    await executeSave(conflict.currentRevision);
  };

  const latestConflictMeta = conflict?.currentMetadata ?? null;

  return (
    <section
      aria-label="Draft metadata editor"
      aria-busy={busy}
      className="border-b border-white/10 pb-4 mb-4"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
          Draft Metadata
        </h2>
        <span
          className={`text-[11px] ${
            conflict
              ? 'font-medium text-amber-300'
              : isDirty
                ? 'font-medium text-[#f1c4a8]'
                : 'text-[#8c93a0]'
          }`}
        >
          {saving
            ? 'Saving…'
            : reloading
              ? 'Reloading…'
              : conflict
                ? 'Conflict detected'
                : isDirty
                  ? 'Unsaved changes'
                  : 'Saved'}
        </span>
      </div>

      <form onSubmit={handleSubmit} noValidate className="mt-3 space-y-3">
        {/* Display Name */}
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label
              htmlFor="draft-metadata-name"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Display Name <span className="text-[#d98a5c]" aria-hidden="true">*</span>
            </label>
            <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
              {formValues.name.trim().length}/{MAX_DRAFT_NAME_LENGTH}
            </span>
          </div>
          <input
            id="draft-metadata-name"
            name="name"
            type="text"
            value={formValues.name}
            disabled={busy}
            maxLength={MAX_DRAFT_NAME_LENGTH + 16}
            required
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? 'draft-metadata-name-error' : undefined}
            onChange={(e) => {
              setFormValues((prev) => ({ ...prev, name: e.target.value }));
              setServerFieldErrors((prev) => ({ ...prev, name: undefined }));
              setSaveError(null);
              setSaveSuccess(null);
            }}
            placeholder="Enter draft display name"
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          />
          {nameError && (
            <p
              id="draft-metadata-name-error"
              role="alert"
              className="mt-1 text-[11px] text-red-300"
            >
              {nameError}
            </p>
          )}
        </div>

        {/* Description */}
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label
              htmlFor="draft-metadata-description"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Description
            </label>
            <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
              {formValues.description.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().length}/
              {MAX_DRAFT_DESCRIPTION_LENGTH}
            </span>
          </div>
          <textarea
            id="draft-metadata-description"
            name="description"
            rows={3}
            value={formValues.description}
            disabled={busy}
            aria-invalid={Boolean(descriptionError)}
            aria-describedby={
              descriptionError ? 'draft-metadata-description-error' : undefined
            }
            onChange={(e) => {
              setFormValues((prev) => ({ ...prev, description: e.target.value }));
              setServerFieldErrors((prev) => ({ ...prev, description: undefined }));
              setSaveError(null);
              setSaveSuccess(null);
            }}
            placeholder="Describe this draft model (optional)"
            className="mt-1 w-full resize-y rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs leading-relaxed text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          />
          {descriptionError && (
            <p
              id="draft-metadata-description-error"
              role="alert"
              className="mt-1 text-[11px] text-red-300"
            >
              {descriptionError}
            </p>
          )}
        </div>

        {/* Optional Tags */}
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label
              htmlFor="draft-metadata-tag-input"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Tags
            </label>
            <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
              {formValues.tags.length}/{MAX_DRAFT_TAGS}
            </span>
          </div>

          <div className="mt-1 flex items-center gap-1.5">
            <input
              id="draft-metadata-tag-input"
              type="text"
              value={tagInput}
              disabled={busy || formValues.tags.length >= MAX_DRAFT_TAGS}
              maxLength={MAX_TAG_LENGTH + 8}
              aria-invalid={Boolean(tagsError)}
              aria-describedby={tagsError ? 'draft-metadata-tags-error' : undefined}
              onChange={(e) => {
                setTagInput(e.target.value);
                setTagInputError(null);
                setServerFieldErrors((prev) => ({ ...prev, tags: undefined }));
                setSaveSuccess(null);
              }}
              onKeyDown={handleTagKeyDown}
              placeholder={
                formValues.tags.length >= MAX_DRAFT_TAGS
                  ? `Maximum ${MAX_DRAFT_TAGS} tags reached`
                  : 'Add a tag and press Enter'
              }
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              disabled={busy || !tagInput.trim() || formValues.tags.length >= MAX_DRAFT_TAGS}
              onClick={handleAddTag}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-[#dce0e8] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add</span>
            </button>
          </div>

          {formValues.tags.length > 0 && (
            <ul
              aria-label="Draft tags"
              className="mt-2 flex flex-wrap gap-1.5"
            >
              {formValues.tags.map((tag) => (
                <li
                  key={tag}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-[#dce0e8]"
                >
                  <span>{tag}</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Remove tag ${tag}`}
                    onClick={() => handleRemoveTag(tag)}
                    className="rounded p-0.5 text-[#8c93a0] hover:text-[#eceef2] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {tagsError && (
            <p
              id="draft-metadata-tags-error"
              role="alert"
              className="mt-1 text-[11px] text-red-300"
            >
              {tagsError}
            </p>
          )}
        </div>

        {/* Optimistic Concurrency Conflict Recovery Panel */}
        {conflict && (
          <div
            role="alert"
            aria-label="Draft metadata conflict"
            className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-100"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-amber-200">
                  Draft updated elsewhere
                </p>
                <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
              </div>
            </div>

            {latestConflictMeta && (
              <div className="mt-2.5 rounded-md border border-white/10 bg-[#121418]/80 px-2.5 py-2 text-[10px] text-[#cfd4de]">
                <p className="font-semibold uppercase tracking-wide text-[#949aa6]">
                  Latest saved version
                </p>
                <p className="mt-1">
                  <span className="text-[#8c93a0]">Name: </span>
                  <span className="font-medium text-[#eceef2]">
                    {latestConflictMeta.label || latestConflictMeta.name || '—'}
                  </span>
                </p>
                <p className="mt-0.5">
                  <span className="text-[#8c93a0]">Description: </span>
                  <span>
                    {latestConflictMeta.description
                      ? latestConflictMeta.description
                      : 'None'}
                  </span>
                </p>
                <p className="mt-0.5">
                  <span className="text-[#8c93a0]">Tags: </span>
                  <span>
                    {Array.isArray(latestConflictMeta.tags) &&
                    latestConflictMeta.tags.length > 0
                      ? latestConflictMeta.tags.join(', ')
                      : 'None'}
                  </span>
                </p>
              </div>
            )}

            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={handleReloadLatest}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-amber-300/35 bg-amber-400/15 px-2.5 py-1.5 text-[11px] font-medium text-amber-100 hover:bg-amber-400/25 disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
              </button>

              <button
                type="button"
                disabled={!canOverwriteConflict}
                aria-disabled={!canOverwriteConflict}
                onClick={handleOverwriteWithMyEdits}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <Save className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{saving ? 'Saving…' : 'Overwrite with my edits'}</span>
              </button>
            </div>
          </div>
        )}

        {/* General Error Feedback */}
        {saveError && !conflict && (
          <div
            role="alert"
            className="rounded-lg border border-red-400/30 bg-[#26181b]/80 px-2.5 py-2 text-[11px] leading-relaxed text-red-200"
          >
            {saveError}
          </div>
        )}

        {saveSuccess && !isDirty && !conflict && (
          <div
            role="status"
            className="flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
          >
            <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{saveSuccess}</span>
          </div>
        )}

        {/* Save / Discard Actions */}
        <div className="flex items-center gap-2 pt-1">
          <button
            type="submit"
            disabled={!canSave}
            aria-disabled={!canSave}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#d98a5c] px-3 py-1.5 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{saving ? 'Saving…' : 'Save'}</span>
          </button>

          <button
            type="button"
            disabled={!canDiscard}
            aria-disabled={!canDiscard}
            onClick={handleDiscard}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Discard</span>
          </button>
        </div>

        <p className="text-[10px] leading-relaxed text-[#7c8390]">
          Identifiers, version, plugin, lifecycle status, provenance, and schema definitions are immutable.
        </p>
      </form>
    </section>
  );
}
