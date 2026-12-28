import { useId, useState, type InputHTMLAttributes } from 'react';
import { jobRolesInUse } from '@/features/people/jobRoles';
import { useRateRows } from '@/features/people/rates/useRates';

/**
 * A free-text job role input that suggests the roles already in use (#5591), so one
 * role is not spelled two ways in cost by role. Any new value still saves.
 *
 * The suggestions need the whole catalog, not one page of it, so it is read only
 * once someone focuses the input.
 */
export function JobRoleInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const listId = useId();
  const [wanted, setWanted] = useState(false);
  const { data } = useRateRows(false, wanted);
  const roles = jobRolesInUse(data ?? []);

  return (
    <>
      <input
        {...props}
        type="text"
        list={roles.length > 0 ? listId : undefined}
        onFocus={() => setWanted(true)}
      />
      {roles.length > 0 && (
        <datalist id={listId}>
          {roles.map((role) => (
            <option key={role} value={role} />
          ))}
        </datalist>
      )}
    </>
  );
}
