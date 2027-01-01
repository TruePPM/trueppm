---
title: Configuration as a File
description: Write the workspace settings that live in the database to a JSON file, compare two installs, and load the differences, with what the file never contains.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
`dump_workspace_config` and `load_workspace_config` will ship in 0.5. In the current release,
compare two installs by opening each settings page.
:::

Helm values and environment variables describe the deployment. The rest of an install's
configuration, such as the default methodology, the area switches and the retention windows,
is set in the app and stored in the database. Two management commands will put that part in a
file, so you can:

- keep it in version control beside your Helm values, and see what changed in a diff;
- compare staging with production;
- bring a new install to the same settings.

It is **not a backup**. It holds no projects, people or passwords. For those, see
[Backup & Restore](/administration/backup-restore/).

## Write the file

```bash
docker compose exec -T api python manage.py dump_workspace_config > workspace-config.json
```

On Kubernetes:

```bash
kubectl exec deploy/<release>-api -- python manage.py dump_workspace_config > workspace-config.json
```

The command only reads. Two dumps of the same settings are identical, with keys in
alphabetical order and no date, so a diff shows only real changes. A warning about a setting
that was left out goes to standard error, not into the file.

## What is in it

| Key | Contents | Loaded? |
|---|---|---|
| `format`, `schema_version`, `product_version` | What wrote the file | Checked |
| `settings.workspace` | **Settings → Workspace**: name, time zone, fiscal year, work week, sharing, labels, forecast history, methodology, estimation scale, attachments, area switches, feedback link, currency, default calendar, and whether programs and projects may override each default | Yes |
| `settings.retention.policies` | Retention windows someone has changed. A window you have never changed is not listed, because it follows the deployment's default | Yes |
| `settings.retention.schedule` | When the purge runs | Yes |
| `read_only.environment` | Values the deployment owns: the instance switches for agent access and public sharing, and the default retention windows | **Never** |
| `read_only.email` | The outgoing mail settings, without the user name or the password | **Never** |
| `withheld` | Settings that were left out because of their value, and why | No |

`read_only.environment` is there so a diff shows it. To change one of those, change the
environment variable. Loading a file cannot turn on agent access or public sharing that the
operator has turned off.

Email is never loaded, because saving it opens a connection to the mail server with the stored
password. A file from another install could otherwise send this install's password to that
install's server. Change it under **Settings → Email**.

## What is never in it

- **Passwords, tokens and keys**: the SMTP user name and password, webhook URLs and secrets,
  single sign-on client secrets, API tokens, integration credentials, share links, invite
  tokens, and `SECRET_KEY` and the other signing and encryption keys.
- **The feedback link, if it has a user name, a query or a fragment**, because those can carry a
  credential. It is then listed under `withheld`. **A token in the path of the link is not
  detected**, so such a link is written to the file as it is.
- **People**: members, roles, groups and invites.
- **Single sign-on providers.** Each install registers its own client with the provider.
- **The workspace logo**, and the working calendars themselves.
- **Program and project settings.** Names are not unique, and ids differ between installs, so
  there is no safe way to match a program or project in the file with one in another install.
  To read one project's configuration, use
  [`GET /api/v1/projects/{id}/settings/`](/api/reference/projects/).

The command exports a fixed list of settings. A setting added in a later release is left out
until it is added to that list.

Read the file before you commit it. It does contain names your organization chose, such as the
workspace name and the sender address, and the mail server's host name.

## Compare and load a file

```bash
# Show what would change. Writes nothing.
docker compose exec -T api python manage.py load_workspace_config - --actor ada < workspace-config.json

# Save it.
docker compose exec -T api python manage.py load_workspace_config - --actor ada --apply < workspace-config.json
```

```text
settings.workspace.currency: "USD" -> "EUR"
settings.workspace.near_critical_threshold_days: 10 -> 5
2 setting(s) differ. Run again with --apply to save.
```

| Flag | Meaning |
|---|---|
| `path` | The file, or `-` for standard input |
| `--actor USERNAME` | Required. The person the change is made as. They must be a workspace **Admin**, and a superuser if the file changes retention |
| `--apply` | Save. Without it the command only reports |
| `--confirm-workspace NAME` | The workspace's exact current name. Needed when the file turns off an [area](/administration/workspace-areas/) that holds data. The command says what will be hidden, in a dry run too |

- **It is all or nothing.** One refused value means nothing is saved.
- **The same rules apply as in the app**, because the same code saves it: the same limits, the
  same schedule recalculation when the default calendar changes, the same notices to teams, and
  an [audit log](/administration/audit-log/) entry naming the actor.
- **It never removes anything.** A setting the file leaves out is not touched, so you can keep a
  file with only the settings you care about. A retention window you changed on this install, but
  that is not in the file, stays changed. If the file has a `retention.policies` section, the
  command prints a note for each such window.
- **Unknown keys are refused**, and so is a file with another `schema_version`. A newer release
  may write a key that an older one does not know.

:::caution[Shorter retention windows]
A shorter window makes the next purge delete more rows, and that cannot be undone. The command
prints a note for each window that gets shorter.
:::

### The default calendar

`settings.workspace.calendar` is the calendar's id. It matches on the same install, or on a copy
restored from its backup. On any other install the load is refused until you remove the key or
replace it with the id of a calendar that exists there.
