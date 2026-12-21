/**
 * `act()` warning ceilings per test file (#3443), measured on a full run.
 * Every other file has a ceiling of 0. These numbers only go DOWN: lower or
 * delete an entry when you fix warnings; `actWarningBaseline.test.ts` pins the
 * total so raising one is visible in the diff.
 */
export const ACT_WARNING_BASELINE: Readonly<Record<string, number>> = {
  'src/App.test.tsx': 10,
  // Count varies 18-20 with timing, so the ceiling keeps the observed maximum; drive-to-zero tracked in #5419.
  'src/features/auth/LoginPage.test.tsx': 20,
  'src/features/board/BacklogBand.test.tsx': 1,
  'src/features/board/BoardSearchControl.test.tsx': 1,
  'src/features/board/BoardView.test.tsx': 3,
  'src/features/board/MobileComposeBar.test.tsx': 1,
  'src/features/board/TaskFormModal/TaskFormModal.coverage.test.tsx': 1,
  'src/features/board/TaskFormModal/TaskFormModal.test.tsx': 6,
  'src/features/board/v2/Board2Page.test.tsx': 1,
  'src/features/calendar/CalendarGrid.test.tsx': 2,
  'src/features/keys/keyField.test.tsx': 5,
  'src/features/me/MyWorkSideColumn.test.tsx': 1,
  'src/features/people/LoadHeatMap.test.tsx': 1,
  'src/features/programs/backlog/components/mobile/MobileBacklogPage.test.tsx': 2,
  'src/features/programs/backlog/hooks/useBacklogController.test.tsx': 4,
  'src/features/project/ProjectOverviewPage.test.tsx': 1,
  'src/features/schedule/EstimatesTab.test.tsx': 9,
  'src/features/schedule/TaskScheduleStrip.test.tsx': 1,
  'src/features/schedule/UnscheduledGutter.test.tsx': 2,
  'src/features/schedule/buildMode/BlankOutlineDraftRow.test.tsx': 1,
  'src/features/schedule/export/useScheduleExport.test.ts': 2,
  'src/features/schedule/sections/OverviewSection.test.tsx': 2,
  'src/features/settings/SettingsShell.test.tsx': 9,
  'src/features/settings/members/InviteForm.test.tsx': 2,
  'src/features/settings/program/ProgramAgentsPage.test.tsx': 1,
  'src/features/settings/project/ProjectWorkflowPage.reorder.test.tsx': 1,
  'src/features/settings/workspace/WorkspaceAgentsPage.test.tsx': 1,
  'src/features/settings/workspace/WorkspaceFeedbackPage.test.tsx': 1,
  'src/features/shell/CreateDispatcher.test.tsx': 4,
  'src/features/shell/SyncStatusBadge.test.tsx': 1,
  'src/features/shell2/WorkPage.test.tsx': 1,
  'src/features/sprints/PriorRetroSection.test.tsx': 1,
  'src/hooks/useMonteCarloResult.test.ts': 1,
  'src/hooks/useRowHeight.test.ts': 3,
  'src/hooks/useScheduleTasks.test.ts': 5,
  'src/lib/featureFlags.test.ts': 1,
};
