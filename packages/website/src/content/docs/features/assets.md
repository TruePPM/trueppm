---
title: Assets
description: A single Assets surface that aggregates every task's files and external links across a project — or across a program's projects — into one newest-first, filterable feed. Answer "what specs, PRs, and reference docs exist here?" without opening tasks one at a time.
documentedFor: "0.5"
---

**Assets** is for a PM, Scrum Master, or anyone on the team who needs to find
reference material without hunting through tasks one by one. Reference material for
a project lives scattered across individual tasks — a spec attached here, a
pull-request link there, a design doc on a third task. The **Assets** tab gathers
all of it into one place. It is a read-only, newest-first feed that unifies two
things every task can carry:

- **Files** — attachments uploaded to a task (or an external file URL pinned to
  it), from the [task collaboration](/features/task-collaboration) attachment grid.
- **Links** — the git and cloud-file [external links](/features/connected-accounts)
  on a task (GitHub/GitLab pull requests, Google Drive / Dropbox / Box / OneDrive
  files, or any URL), with their live status and labels.

Both appear as one chronological stream so a PM can answer *"what specs, PRs, and
reference docs exist across this work?"* in a single glance, instead of opening
tasks one at a time.

From 0.5, a deleted task's files and links will not be listed in any Assets feed,
and no new download links will be issued for its attachments. A signed URL issued
earlier will keep working until it expires (15 minutes by default for S3; the
download action never issues more than 60). Restoring the task will bring them
back.

## Where to find it

- **Project Assets** — **More → Assets** in the header of any project. It aggregates
  every task in that project.
- **Program Assets** — **More → Assets** in the header of any program. It aggregates every task
  across the program's projects **that you can read** — a project you are not a
  member of contributes nothing to the feed, and never leaks its assets.

Program Assets is deliberately scoped to a single program's projects. Rolling
assets up *across* programs, at the portfolio level, is an Enterprise concern and
is out of scope for the community edition.

:::note[Ships in 0.5]
The header tabs and the **More** menu ship in 0.5. In the current release, a project's **Assets** tab is in the **Track** group of the left rail, and a program's is one of its rail entries.
:::

## My Assets

**My Assets** (`/me/assets`) lists the files and links on tasks assigned to you,
across every project you can read. It shows only your own tasks' assets; there
is no way to open another person's list.

:::note[Ships in 0.5]
In the current release, open it from **My Assets** in the sidebar. From 0.5 you
can also get there two more ways, which work whether or not your shell has that
sidebar entry:

- the **My Assets** link in the header of [My Work](/features/my-work/), on a
  phone or a desktop;
- the [command palette](/features/interface/#the-command-palette-k): search for
  **My Assets**, or for *files*, *links*, *attachments* or *documents*.
:::

## Reading the feed

Each row shows, at a glance:

![The project Assets feed listing attached files with their task, uploader, and age, filtered by provider](../../../assets/screenshots/assets.webp)

- a **provider glyph** (🐙 GitHub, 🦊 GitLab, 📂 Drive, a 📎 for a file, …);
- the **title** — the file name or the link's custom title, linking straight to
  the file download or the external URL;
- a **status badge** for a git link (open · draft · merged · closed) or a
  **type chip** for a cloud file, or a neutral **File** chip for an attachment;
- the owning **task**, who added it, and when;
- any **labels** on a link.

Files never expose where they're actually stored — clicking a file generates a
temporary, secure download link on the spot, the same way the task drawer does.

## Filtering and search

The feed is filterable without leaving the page:

- **Kind** — show everything, only **Files**, or only **Links**.
- **Provider** — narrow links to a single source (GitHub, GitLab, Drive, …).
- **Label** — narrow to links carrying a given label.
- **Search** — matches your text anywhere in a title or URL, across both files
  and links, so a search term never misses one side of the feed.

A **Group by task** toggle switches from the flat chronological list to a
task-grouped view when you want to see everything attached to one task together.
Long feeds page in with **Load more** — every asset is reachable, with nothing
silently truncated.

## Permissions

Assets are read-only here and inherit the visibility of the task they hang off:
any project member (Viewer and above) can browse a project's Assets, and a program
member sees only the assets of the program projects they can already read. There
is no separate asset-level permission — if you can open the task, you can see its
assets in the feed. Adding, editing, and removing files and links still happens on
the task itself, in the [task detail drawer](/features/task-collaboration).
