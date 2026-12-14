/**
 * The handle to an in-flight async program import (#3803). The server builds the
 * program in the background, and the job id is the only way back to it, so it is
 * persisted to survive navigation and reload. Cleared once its outcome is read.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface ProgramImportHandle {
  programId: string;
  jobId: string;
}

interface State {
  job: ProgramImportHandle | null;
  setJob: (job: ProgramImportHandle | null) => void;
}

export const useImportJobStore = create<State>()(
  persist(
    (set) => ({
      job: null,
      setJob: (job) => set({ job }),
    }),
    { name: 'trueppm.program-import' },
  ),
);
