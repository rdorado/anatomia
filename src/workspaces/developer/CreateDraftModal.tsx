import { useEffect, useRef, useState } from 'react';
import { CopyPlus, Loader2, X } from 'lucide-react';
import type { CreateDraftResponse, ModelSummary } from '../../api/backendClient';
import {
  MAX_DRAFT_NAME_LENGTH,
  createSubmissionGuard,
  getSuggestedDraftName,
  validateDraftName,
} from './createDraftWorkflow';

export interface CreateDraftModalProps {
  open: boolean;
  sourceModelId: string | null;
  sourceSummary: ModelSummary | null;
  onClose: () => void;
  onCreateDraft: (sourceModelId: string, name: string) => Promise<CreateDraftResponse>;
}

export default function CreateDraftModal({
  open,
  sourceModelId,
  sourceSummary,
  onClose,
  onCreateDraft,
}: CreateDraftModalProps) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const submissionGuardRef = useRef(createSubmissionGuard());

  // Reset form state whenever the dialog opens for a source model
  useEffect(() => {
    if (!open) return;
    setName(getSuggestedDraftName(sourceSummary, sourceModelId));
    setError(null);
    setIsSubmitting(false);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, sourceModelId, sourceSummary]);

  // Allow Escape key to dismiss dialog when no request is in flight
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submissionGuardRef.current.isInFlight()) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || !sourceModelId) return null;

  const sourceLabel =
    sourceSummary?.label?.trim() ||
    sourceSummary?.name?.trim() ||
    sourceModelId;
  const sourceVersion = sourceSummary?.modelVersion || null;

  const handleRequestClose = () => {
    if (submissionGuardRef.current.isInFlight() || isSubmitting) return;
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submissionGuardRef.current.isInFlight() || isSubmitting) return;

    const validation = validateDraftName(name);
    if (!validation.valid) {
      setError(validation.error);
      return;
    }

    setError(null);
    setIsSubmitting(true);
    try {
      const outcome = await submissionGuardRef.current.run(() =>
        onCreateDraft(sourceModelId, validation.trimmed)
      );
      if (!outcome.skipped) {
        onClose();
      }
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : 'Unable to create draft from the selected model.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const canSubmit = !isSubmitting && name.trim().length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 px-4 pointer-events-auto"
      onClick={handleRequestClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-draft-modal-title"
    >
      <div
        className="w-full max-w-md rounded-xl border border-white/12 bg-[#1a1c21] shadow-[0_24px_80px_rgba(0,0,0,0.7)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4">
          <div className="min-w-0">
            <h2
              id="create-draft-modal-title"
              className="font-display text-base font-semibold text-[#eceef2]"
            >
              Create Model Draft
            </h2>
            <p className="mt-0.5 truncate text-[11px] text-[#89909e]">
              Based on {sourceLabel}
              {sourceVersion ? ` · v${sourceVersion}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={handleRequestClose}
            disabled={isSubmitting}
            aria-label="Close create draft dialog"
            className="rounded-md p-1 text-[#89909e] hover:text-[#eceef2] hover:bg-white/[0.06] disabled:opacity-50 transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4 px-5 py-5">
          <p className="text-xs leading-relaxed text-[#9ea4b0]">
            Creates an independent editable draft copy in your local draft storage. The source
            model will not be modified, and drafts remain hidden from Sculpt Mode.
          </p>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="create-draft-name-input" className="text-xs text-[#9ea4b0]">
              Draft name
            </label>
            <input
              ref={inputRef}
              id="create-draft-name-input"
              type="text"
              value={name}
              maxLength={MAX_DRAFT_NAME_LENGTH}
              disabled={isSubmitting}
              onChange={(e) => {
                setError(null);
                setName(e.target.value);
              }}
              placeholder="e.g. My Custom Human"
              className="w-full rounded-lg border border-white/12 bg-[#121418] px-3 py-2 text-sm text-[#eceef2] placeholder:text-[#666d7a] focus:border-[#d98a5c] focus:outline-none disabled:opacity-50"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200"
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={handleRequestClose}
              disabled={isSubmitting}
              className="rounded-lg px-4 py-2 text-xs font-medium text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.06] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="flex items-center gap-2 rounded-lg bg-[#d98a5c] px-4 py-2 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
            >
              {isSubmitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CopyPlus className="h-3.5 w-3.5" />
              )}
              <span>{isSubmitting ? 'Creating…' : 'Create Draft'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
