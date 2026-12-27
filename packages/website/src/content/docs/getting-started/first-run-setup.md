---
title: First-run setup
description: The three-step setup a workspace admin sees on a fresh TruePPM install — name the workspace, pick a planning style, and invite the team.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
First-run setup ships in 0.5. In the current release a fresh install opens
straight onto the app after the admin signs in, and you set the workspace name
and planning style from **Settings → General** and invite people from
**Settings → Members**.
:::

On a fresh install, the first workspace Admin or Owner to sign in will be taken
to a short setup flow before the app opens. It will ask for three things, each
of which you can change later in Settings.

## Who sees it, and when

Setup will open for a workspace **Admin** or **Owner** while the workspace has
not finished it. It will open after you sign in, whether with a password (the
admin account `create_admin` makes on install) or with
[single sign-on](/administration/single-sign-on/), and whenever you open the
app's front page.

- **A link you were following wins.** If you signed in to reach a particular
  page, such as a project link a colleague sent, you will land on that page,
  not on setup. Setup will wait until you next open the front page.
- **Members never see it.** Only Admins and Owners will be routed to setup.
- **Your place is kept on the server.** Reload the page, sign out, or switch
  browsers, and setup will reopen at the step you reached.

## The setup rail

Setup will fill the page. On a wide screen a dark rail on the left lists the
three steps and marks the one you are on. **Continue** moves on, **← Back** returns to an earlier step,
and the header has **Set up later** (see
[Leaving and coming back](#leaving-and-coming-back)).

### On a phone or a narrow window

The rail will become a strip at the top with one bar per step and a **Step 2 of
3** counter. The buttons will stay at the bottom of the screen while the step
scrolls above them. Every step works the same way, including the template list
and the schedule preview. While you set a start date, the finish date will show
just above **Create project**, and the full schedule will be below the form.

Setup needs a connection. If you go offline, it will say so, and what you typed
will stay on the page while you keep it open.

## Step 1: your workspace

**Set up your workspace** will ask for:

- **Workspace name.** It will start filled in with the current name; type over it.
- **How your team plans:** Agile, Waterfall, or Hybrid. This sets which views a
  new project starts with. Each project can still change its own.

**Continue** will save both before moving on. If the save fails, you will stay
on the step with an error and can try again.

## Step 2: your first project

**Start your first project** will offer four ways to begin. **Skip for now** will
move on without any of them.

- **Start from a template** (recommended). Pick a template, then set a name, a
  start date and a working calendar. You will see the schedule before anything
  is created: the planned finish, the critical path and each task's dates. The
  dates come from the server and follow your start date and calendar.
- **Explore with sample data.** Load one of the
  [sample projects](/getting-started/sample-projects/). This adds demo people to
  your workspace.
- **Import a file.** Bring in an MS Project XML file or a TruePPM export.
- **Start blank.** Name a project and add tasks yourself.

The template list can be filtered by where a template comes from: TruePPM, your
workspace, or a program.

**Your first forecast.** The templates that come with TruePPM will carry best,
likely and worst-case durations, so their preview will show a P80 finish date
first, with the P50 and the planned finish beside it. The likely duration is the
planned one, so the range changes the forecast and not the planned dates. These
are starting estimates to argue with, not measurements of your team.

A P80 is a finish date with a range behind it. A template published from a project
with single durations will show a planned finish and say why there is no P80.

If a template can't be applied, the empty project will be removed and your name,
start date and calendar will stay on the page so you can try again.

On a wide screen a **live preview** beside the form will show what you have typed
over an empty board, then your project's real board once it exists. When you
finish setup, TruePPM will open the project you made here. If you reload the page
after making it, setup will end on the app's front page instead, and the project
will be in your project list.

## Step 3: invite your team

**Invite your team** is optional.

- **Invite by email.** Type an email address and pick a role on each row, and
  use **+ Add another** for more rows, up to 20. The roles are workspace roles:
  Member for everyone, and Admin only when you are the Owner. Project roles are
  set per project later.
- **Invite link.** **Create invite link** will make a link you can paste into a
  chat, with **Copy** to copy it. Anyone who opens it will type their email
  address and receive an ordinary emailed invite at **Member**; the link itself
  never creates an account. It will last 7 days, will yield at most 50 invites,
  and creating a new link turns the old one off. See
  [Inviting several people, and the shareable invite link](/administration/workspace-settings/#inviting-several-people-and-the-shareable-invite-link)
  for the full rules.

**Open my workspace** will send the invites you typed and finish setup.
**Skip for now** will finish setup without sending anything you typed. Either
way, you can invite people later from **Settings → Members**.

## Leaving and coming back

**Set up later** will close setup and take you into the app without finishing
it. Setup will then stop opening on its own. To pick it up again, open
**Settings → General**, where a **Resume setup** card will reopen it at the step
you left.

Once setup is finished, it cannot be reopened. Everything it asked for stays
editable in Settings.

## Upgraded installs

An install upgraded to 0.5 that already holds a project or a program will be
treated as set up, so nobody is routed into setup on an install that is already
in use. See
[First-run setup on an upgraded install](/administration/workspace-settings/#first-run-setup-on-an-upgraded-install).
