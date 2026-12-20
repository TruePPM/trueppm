/**
 * Shared editable-dialog/drawer commit/discard primitives (web-rule 217).
 *
 * Compose these on any surface that edits existing information or collects new
 * information so the Save/Cancel + dirty-state + unsaved-changes-guard contract
 * is inherited rather than re-decided:
 *  - `useDirtyDraft`          — draft/baseline/dirty state + revert + re-snapshot
 *  - `DialogFooter`           — Save (primary) + Cancel (secondary) footer
 *  - `useUnsavedChangesGuard` — the dismiss-guard decision + prompt state
 *  - `UnsavedChangesDialog`   — the focus-trapped discard prompt
 *  - `RefusalAlert`           — the `role="alert"` presentation of a refused save
 */
export { useDirtyDraft } from './useDirtyDraft';
export { DialogFooter } from './DialogFooter';
export { useUnsavedChangesGuard } from './useUnsavedChangesGuard';
export { UnsavedChangesDialog } from './UnsavedChangesDialog';
export { UnsavedDot } from './UnsavedDot';
export { RefusalAlert } from './RefusalAlert';
