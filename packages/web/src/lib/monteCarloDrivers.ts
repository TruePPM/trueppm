import type { McCriticality, McSensitivity } from '@/types';

/** A sensitivity row as the API sends it. The last three are absent on a run from before 0.5. */
export interface McSensitivityWire {
  task_id: string;
  index: number;
  criticality_index?: number | null;
  ssi?: number | null;
  cruciality?: number | null;
}

/** A row of the critical-path ranking as the API sends it. */
export interface McCriticalityWire {
  task_id: string;
  criticality_index: number;
}

/**
 * The two "what's holding the date" rankings of a Monte Carlo payload, live or stored.
 *
 * @param wire The payload's `sensitivity` and `criticality`, either of which may be absent.
 * @returns Both as client rows. `criticality` is `undefined`, not empty, for a run that did
 *   not measure it: an empty list says no task was ever critical.
 */
export function mapRiskDrivers(wire: {
  sensitivity?: McSensitivityWire[];
  criticality?: McCriticalityWire[];
}): { sensitivity: McSensitivity[]; criticality: McCriticality[] | undefined } {
  return {
    sensitivity: (wire.sensitivity ?? []).map((s) => ({
      taskId: s.task_id,
      index: s.index,
      criticalityIndex: s.criticality_index,
      ssi: s.ssi,
      cruciality: s.cruciality,
    })),
    criticality: wire.criticality?.map((c) => ({
      taskId: c.task_id,
      criticalityIndex: c.criticality_index,
    })),
  };
}
