/**
 * Settings controls that search deliberately does not offer on their own, each
 * with the reason. `settingsFields.test.ts` fails on any control that is neither
 * anchored to a registry row nor listed here, and on a stale entry.
 *
 * Keys are paths relative to `features/settings`. A `FILE` entry covers every
 * control in the file; a `CONTROLS` entry names one control as the scan reports
 * it (`<tag> name`) or one unsearchable anchor (`<anchor> label`).
 */
const DIALOG =
  'opens in a dialog, drawer or form the user has to launch; the section is the way in';
const PRIMITIVE = 'shared control; each place that renders it is checked instead';
const ROW = 'repeats per member, token, group or item; represented by its section or list heading';
const CHROME = 'settings navigation, not a setting';
const FILTER = 'filters a list; not a setting';
const SAVED_STATE =
  'rendered only for some saved choice; its words are keywords on the control above';
const ANCHORS_ITSELF = 'the component stamps its own registered anchor';
const UNDER_CARD = 'rendered inside or by a registered row or card, which is the anchor';
const HOSTED = 'only a hosted workspace renders it, so search cannot promise it';
const READ_ONLY = 'read-only diagnostic row, not a setting';

const SNIPPET_PICKER = 'picks which setup snippet is shown; nothing is saved';

export const FILE_EXCLUSIONS: Readonly<Record<string, string>> = {
  '../../components/EntitySelectCombobox.tsx': PRIMITIVE,
  '../../components/import/ImportProjectModal.tsx': DIALOG,
  '../auth/passwordReset/passwordFields.tsx':
    'shows or hides what is typed on the public invite page; nothing is saved',
  '../me/ExternalSourceConnectDialog.tsx': DIALOG,
  '../me/LandingChoiceRadioGroup.tsx': PRIMITIVE,
  '../me/RoleContextRadioGroup.tsx': PRIMITIVE,
  '../programs/AddProjectToProgramModal.tsx': DIALOG,
  '../programs/MethodologyFilter.tsx': FILTER,
  '../programs/ProgramOverviewPage.tsx': 'the program overview, not a settings page',
  '../programs/cadence/CeremonyModal.tsx': DIALOG,
  '../programs/cadence/PhaseGateConfigPanel.tsx': DIALOG,
  '../programs/members/ProgramInviteForm.tsx': DIALOG,
  '../programs/members/ProgramRoleTitle.tsx': ROW,
  '../schedule/ChangesetSheet.tsx': DIALOG,
  '../schedule/RebaselineImpact.tsx': DIALOG,
  '../share/ShareViewDialog.tsx': DIALOG,
  '../shell/NewProjectModal.tsx': DIALOG,
  'ExportEncryptionFields.tsx': 'options of an export action; the export card is the anchor',
  'SettingsContextSwitcher.tsx': CHROME,
  'SettingsShell.tsx': CHROME,
  'components/AttachmentTypesChecklist.tsx': PRIMITIVE,
  'components/BulkFieldsMatrix.tsx': ROW,
  'components/FiscalYearStartField.tsx': PRIMITIVE,
  'components/InheritableIterationLabelField.tsx': PRIMITIVE,
  'components/InheritableMultiSelectField.tsx': PRIMITIVE,
  'components/InheritableNumberField.tsx': PRIMITIVE,
  'components/InheritableSelectField.tsx': PRIMITIVE,
  'components/InheritableToggleField.tsx': PRIMITIVE,
  'components/MemberPicker.tsx': PRIMITIVE,
  'components/MoveProgramDialog.tsx': DIALOG,
  'components/OverridePolicyRadioGroup.tsx': PRIMITIVE,
  'components/SplitProgramDialog.tsx': DIALOG,
  'components/Toggle.tsx': PRIMITIVE,
  'components/TransferOwnershipDialog.tsx': DIALOG,
  'components/integrations/McpConnectPanel.tsx': DIALOG,
  'components/integrations/WebhookEditorModal.tsx': DIALOG,
  'members/InviteForm.tsx': DIALOG,
  'members/MemberRow.tsx': ROW,
  'members/MentionGroupCreateForm.tsx': DIALOG,
  'members/MentionGroupRow.tsx': ROW,
  'members/RolePicker.tsx': PRIMITIVE,
  'program/StakeholderEditRow.tsx': ROW,
  'project/AddCalendarPicker.tsx': DIALOG,
  'project/IterationLabelField.tsx': PRIMITIVE,
  'project/PublishTemplateSheet.tsx': DIALOG,
  'signalPrivacy/CeilingVoteControl.tsx':
    'a team vote on a proposal that is only there while one is open, not a setting',
  'signalPrivacy/RaiseCeilingDialog.tsx': DIALOG,
  'signalPrivacy/SignalLadder.tsx': ROW,
  'team/FacetToggle.tsx': PRIMITIVE,
  'team/TeamMemberRow.tsx': ROW,
  'workspace/GroupManageDrawer.tsx': DIALOG,
  'workspace/InviteAcceptPage.tsx': 'the public invite page, not a settings page',
  'workspace/SsoProviderPanel.tsx': DIALOG,
  'workspace/systemHealth/DeadLetterActionDialog.tsx': DIALOG,
  'workspace/systemHealth/DeadLetterInspectorPage.tsx': FILTER,
};

export const CONTROL_EXCLUSIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  '../me/ConnectedAccountsPage.tsx': {
    '<input> password': ROW,
    '<input> url': ROW,
    '<BackgroundPollToggle>': ROW,
    '<Toggle> {`Check ${sourceName} for new items automatically`}': ROW,
    '<ReadTimeToggle>': ANCHORS_ITSELF,
  },
  '../me/MyGeneralPreferencesPage.tsx': {
    '<RmHomeToggle>': ANCHORS_ITSELF,
  },
  '../me/NotificationPreferencesPage.tsx': {
    '<Toggle> {`${channelLabel} notifications for ${eventLabel}, always on`}': ROW,
    '<button> {`${channelLabel} notifications for ${eventLabel}`}': ROW,
    '<PreferenceToggle>': ROW,
    '<select> digest-weekday': SAVED_STATE,
    '<select> digest-hour': SAVED_STATE,
  },
  '../me/PersonalAccessTokensPage.tsx': {
    '<input> text': DIALOG,
    '<input> date': DIALOG,
    '<input> {inputId}': DIALOG,
    '<input> New personal access token': DIALOG,
  },
  'components/LifecycleCard.tsx': {
    '<anchor> {title}': PRIMITIVE,
  },
  'components/integrations/ApiTokensManager.tsx': {
    '<input> api-token-name': DIALOG,
    '<TokenScopePicker>': DIALOG,
    '<input> date': DIALOG,
    '<input> {inputId}': DIALOG,
    '<input> New API token': DIALOG,
  },
  'components/integrations/GitAutomationManager.tsx': {
    '<Toggle> Enable Git-event automation': UNDER_CARD,
    '<input> git-webhook-url': UNDER_CARD,
    '<input> New webhook secret': UNDER_CARD,
  },
  'program/ProgramAccessPage.tsx': {
    '<RolePicker> {`Role for ${user_detail.username}`}': ROW,
  },
  'program/ProgramArchivePage.tsx': {
    '<input> {closeConfirmId}': DIALOG,
  },
  'program/ProgramCadencePage.tsx': {
    "<Toggle> {`${ceremony.enabled ? 'Disable' : 'Enable'} ${ceremony.name}`}": ROW,
  },
  'program/ProgramCalendarPage.tsx': {
    '<select> Working calendar override': UNDER_CARD,
    '<button> {displayCalendarId === null}': UNDER_CARD,
  },
  'project/ProjectArchivePage.tsx': {
    '<input> {archiveConfirmId}': DIALOG,
  },
  'project/ProjectCalendarsPage.tsx': {
    '<AddCalendarPicker>': DIALOG,
    '<button> {inherited}':
      'the Inherit choice beside the registered override select, which is the anchor',
  },
  'project/ProjectGuardrailsPage.tsx': {
    "<button> {aria['aria-label']}": UNDER_CARD,
  },
  'project/ProjectLabelsPage.tsx': {
    '<div> Label color': ROW,
    '<input> {`Label name (${label.name})`}': ROW,
    '<select> Project to copy labels from': ROW,
  },
  'project/ProjectNotificationsPage.tsx': {
    "<Toggle> {`${evt.label} via ${label}${dead ? ', not delivered yet' : ''}`}": ROW,
    '<select> {label}': ROW,
  },
  'project/ProjectWorkflowPage.tsx': {
    '<input> {renameAriaLabel}': ROW,
    '<input> {`Age limit in days for ${label}`}': ROW,
    '<button> {column.visible}': ROW,
    '<ColorSwatchToggle> {`Change color for ${phase.name}`}': ROW,
    '<SwatchPicker>': ROW,
    '<ColorSwatchToggle> {`Change color for ${column.label}`}': ROW,
    '<input> {`Rename lane ${lane.label} in ${column.label}`}': ROW,
    '<Toggle> {`Show ${f.name} on board cards`}': ROW,
    '<input>': ROW,
    '<select>': ROW,
    '<input> checkbox': ROW,
    '<Toggle> Show on card': ROW,
    '<input> {`Option ${i + 1} value`}': ROW,
    '<input> {`Option ${i + 1} label`}': ROW,
  },
  'workspace/WorkspaceAreasPage.tsx': {
    '<input> {inputId}': DIALOG,
  },
  'workspace/WorkspaceEmailPage.tsx': {
    '<anchor> Host': SAVED_STATE,
    '<input> SMTP host': SAVED_STATE,
    '<anchor> Port': SAVED_STATE,
    '<input> {portId}': SAVED_STATE,
    '<select> {securityId}': SAVED_STATE,
    '<anchor> Username': SAVED_STATE,
    '<input> SMTP username': SAVED_STATE,
    '<anchor> Region': SAVED_STATE,
    '<select> {regionId}': SAVED_STATE,
    '<anchor> SMTP username': SAVED_STATE,
    '<input> SES SMTP username': SAVED_STATE,
    '<input> {credentialLabel}': SAVED_STATE,
  },
  'workspace/WorkspaceGeneralPage.tsx': {
    '<anchor> Subdomain': HOSTED,
  },
  'workspace/WorkspaceGroupsPage.tsx': {
    '<input> {nameId}': DIALOG,
    '<input> {descId}': DIALOG,
  },
  'workspace/WorkspaceLogoField.tsx': {
    '<input> Workspace logo': UNDER_CARD,
  },
  'workspace/WorkspaceMembersPage.tsx': {
    '<input> {`${baseId}-pct`}': ROW,
    '<input> {`${baseId}-from`}': ROW,
    '<input> {`${baseId}-to`}': ROW,
    '<input> {`${baseId}-notes`}': ROW,
    '<select> {`Role for ${m.name}`}': ROW,
  },
  'workspace/systemHealth/RequestSecurityCard.tsx': {
    '<anchor> Client address check': READ_ONLY,
    '<anchor> Your address, as limited': READ_ONLY,
    '<anchor> Immediate peer': READ_ONLY,
    '<anchor> X-Forwarded-For': READ_ONLY,
    '<anchor> TRUEPPM_NUM_PROXIES': READ_ONLY,
  },
  'workspace/systemHealth/TelemetryCard.tsx': {
    '<button> {active}': PRIMITIVE,
    '<Segmented> {b.label}': SNIPPET_PICKER,
    '<Segmented> Env vars': SNIPPET_PICKER,
    '<Segmented> Helm values': SNIPPET_PICKER,
  },
  'workspace/systemHealth/RetentionPurgePage.tsx': {
    '<select> {dowId}': SAVED_STATE,
  },
  'workspace/systemHealth/SystemHealthOverviewPage.tsx': {
    '<anchor> {entry.label}': READ_ONLY,
  },
};
