import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { settleFieldWrite } from '@/lib/fieldWrites';

/**
 * Answer a field's commit the way `useUpdateTask` would, for a suite that mocks that hook.
 * `payload` is whatever the mocked `mutate` received. Wrap in `act` when a component that
 * shows the field is mounted.
 */
export function refuseFieldWrite(payload: unknown, error: unknown): void {
  settleFieldWrite(payload as UpdateTaskPayload, { kind: 'refused', error, mutate: () => {} });
}

/** The success half of {@link refuseFieldWrite}. */
export function landFieldWrite(payload: unknown): void {
  settleFieldWrite(payload as UpdateTaskPayload, { kind: 'saved' });
}
