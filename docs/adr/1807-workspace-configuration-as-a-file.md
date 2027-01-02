# ADR-1807: The workspace configuration as a file

- **Status:** Accepted
- **Date:** 2027-01-01
- **Issue:** #2660 (step 3)
- **Relates to:** ADR-1762 (sources and the composed project read), ADR-0087 (workspace
  settings), ADR-0157 (audit log), ADR-0173 (retention), ADR-0213 (SMTP), ADR-0678 (agent-read
  opt-out), ADR-1460 (area switches), ADR-1767 (diagnostics file)

## Context

Settings stored in the database have no export. Bringing staging in line with production means
opening every settings page. Helm values cover only what the deployment owns.

## Decision

Two management commands, `dump_workspace_config` and `load_workspace_config`. No endpoint, no UI.

### 1. Scope: workspace settings and retention

Loaded: the workspace settings row, retention overrides, and the purge schedule.

**Programs and projects are out.** Their names are not unique, and their ids exist only on one
install, so nothing in a file could say which project on the other side it means. Matching by name
would write one project's settings to another. The composed read (ADR-1762) does not help: it is
relative to the caller, costs about 36 queries a project, and carries members and webhooks.

### 2. An allow list, checked by a test

`EXPORTED` names each field. `NOT_EXPORTED` names each field left out, with the reason. A test
compares both with the models and the serializers and fails when a field is in neither. Another
does the same for tables: any singleton, or any model with a foreign key to the workspace.

The list is a second list of names, which the serializer's own `fields` could have replaced. It is
kept because the two failures differ. A field missing from an allow list is missing from a file. A
field missing from a deny list may be a credential in a git repository. Formats and validation are
not repeated: each value is rendered and validated by its serializer field.

A value can also be unsafe in a safe field. A feedback link with user info, a query or a fragment
is left out and named under `withheld`, and refused on load without being printed. A token in the
link's path is not detected: it cannot be told from an ordinary path.

### 3. Values the deployment owns are shown, never applied

They are under `read_only.environment`, by variable name. A load reports a difference and applies
nothing, so a file cannot lift `TRUEPPM_MCP_ENABLED=false` or
`TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED=false`.

### 4. Email is shown, never loaded

Saving email settings opens a connection to the named host with the stored password (ADR-0213). If
a load did that, a file from staging would send production's password to staging's relay, and a dry
run would do it too. The file also cannot carry the password, so a load into a new install could
not succeed.

### 5. Loading is the API's write path

`PATCH /workspace/` is split. `workspace.settings_write` now holds the lock, the area-switch
confirmation, the save, the audit rows, the notices, the webhook signal, the broadcasts and the
calendar recompute. The view keeps the role check and the refusal of API tokens. Retention goes
through `apply_retention_update`, and the load adds an audit row, which the endpoint does not write.

- **The actor is required and checked.** Workspace Admin for the workspace section, superuser for
  retention, as the endpoints require.
- **A dry run is the real run, rolled back.** It reports what would happen, normalization and
  refusals included, and cannot drift from the apply. Work registered for commit is discarded.
  `capabilities_changed` receivers do run, inside the transaction that is rolled back; their
  contract is already that they commit or roll back with the switch.
- **Only differences are sent.** Loading a file twice writes nothing the second time. It also keeps
  a re-sent, unchanged methodology from being recorded as a choice (ADR-1721). An apply that
  leaves every setting as it was is rolled back like a dry run.
- **Nothing is removed.** A retention override that the file does not list stays. When the file
  has a `retention.policies` section, a note names each one.
- **Turning off an area that holds data** needs `--confirm-workspace NAME`, for any area and not
  only Agile. This is the command's form of ADR-1460's typed name and counts echo; the file can
  hold neither. The counts are printed in the refusal, or as a note when the name came with the
  first run. That is weaker than the echo, which proves the counts came first. It is accepted
  because the default is a dry run, and because switching an area off hides data and deletes none.

### 6. Schema version

Starts at 1 and is raised when a key is removed, renamed or changes meaning. A new key does not
raise it. An unknown key is refused by name, not skipped, because skipping reports success for a
setting that was not applied.

## Edition

OSS. One operator exporting the configuration of one install is part of running it, the same as
Helm values. Distributing a configuration to many installs, or enforcing one as policy, is
org-level governance and Enterprise.

## Alternatives considered

- **Derive the list from the serializer and drop write-only fields.** One list fewer, but the next
  secret served by mistake would be exported.
- **Match calendars by name.** Names are not unique. The id is refused when it does not exist.
- **YAML.** It reads better beside Helm values, but it has more than one way to write a value.
  JSON output is valid YAML.
- **Put it in the `workspace` app.** That app may not import retention, which is a layer above it.
  The code is in `observability`, beside the diagnostics file.

## Consequences

- A new workspace setting fails the test until someone decides whether it is exported.
- The refactor means a change to how settings are saved reaches the API and the command together.
- Comparing overrides across projects, and copying settings between projects (ADR-0242), are
  separate features and are not built here.
- A table of which projects override each inheritable setting is not built here either
  (Refs #5692).
