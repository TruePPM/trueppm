---
title: Install TruePPM on your phone
description: Add TruePPM to your iPhone or Android Home Screen as an installable web app, and what the installed app caches.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The installable app ships in **0.5**. On the current release, TruePPM runs in your
phone's browser like any other web page: there is no Home Screen app, and nothing
works without a connection.
:::

TruePPM will be installable from your phone's browser. There is no app store download:
the installed app is the same TruePPM your team uses in a desktop browser, opened
full-screen from your Home Screen, with your own server's address. It is TruePPM's mobile
app through 1.0.

## iPhone and iPad

Safari on iOS has no install button, so you add TruePPM from the Share menu:

1. Open your TruePPM address in **Safari** and sign in.
2. Tap the **Share** button (the square with an arrow pointing up) in Safari's toolbar.
3. Scroll down and tap **Add to Home Screen**.
4. Keep the name **TruePPM** and tap **Add**.

The TruePPM icon appears on your Home Screen. Open it from there: it launches
full-screen, without Safari's address bar, and shows a short "restoring session" screen
while it signs you back in.

When you use TruePPM in Safari on an iPhone or iPad, a small **Install TruePPM** card
offers these steps; tap **Show me how** to see them. Tap **Not now** and it stays away for
30 days; tap it a second time and it does not come back. It never appears inside the
installed app, on Android, on a computer, or while you are offline.

Use Safari for these steps. Chrome, Firefox and the browsers built into other apps (for
example, a link opened from a chat app) either lack **Add to Home Screen** or install the
page into a different browser.

## Android

Open your TruePPM address in **Chrome** and sign in. Chrome offers **Install app** in its
menu (⋮), and may show an install banner on its own. Tap it and confirm.

## Without a signal

The installed app starts with no connection. What works offline is deliberately narrow:

- **My Work** shows the copy saved on this device the last time your work list loaded
  while connected (on **My Work**, or on **Home** when it lists your tasks), with the
  time it was saved. It refreshes as soon as you reconnect.
- **Opening the app** from your Home Screen without a connection goes straight to that
  copy.
- **Timesheet** shows the weeks you last opened while connected, with the time each was
  saved. You can type hours into it, and into a week this device has no copy of: the page
  then says that time you already logged is not shown.
- **Boards** you opened while connected keep their last state, as in a browser tab.
- **Every other page** says **This view isn't cached**, with a way back to My Work and a
  **Retry connection** button. The full schedule needs a connection.

"Without a connection" here means your phone reports itself offline, as in airplane
mode. On a connection too weak to reach your server that the phone still reports as
online (one bar of signal, or a hotel or airport Wi-Fi that wants you to sign in first),
the app cannot tell the difference from a signed-out session: it asks you to sign in
again, and does not show the saved My Work copy. Switching on airplane mode lets it open
offline as described above.

The status pill at the top right says when you are offline and how many changes are
waiting: **Offline · 2 changes pending**, then **Syncing 2…**, then **Synced**. In the
previous layout the same states appear as a banner.

These changes are saved on the device and sent when you reconnect, even if you close the
app first: **logging time**, **changing or clearing hours in your timesheet**, and
**checking off or changing the status of a task** on My Work (or on the task list on
**Home**).
While offline, My Work shows **You can still work** with a **Log time · saves offline**
button for logging time to one of your saved tasks, and a task with a change waiting to be
sent shows **Pending**. When the change reaches the server the task shows **Synced** for a
moment. Time logged from the quick-log button or the command palette is saved the same way.
Each entry gets its own id on your device and the server accepts an id only once, so time
is never logged twice, even if the connection drops while it is being sent. **Undo** on a
saved time entry deletes it, from the server too if it was already sent.

Some offline changes cannot be applied when they are sent, and wait for you under **Offline
changes that weren't saved** on My Work, and on Home when it lists your tasks. The status
pill counts them while you are online; select it to open My Work:

- someone else changed the task's status first: their change stands, and you can discard
  yours;
- the server refused the change, for example because your role on the project changed:
  **Try again** or **Discard**. A timesheet cell shows the same reason;
- a time entry you changed offline was changed somewhere else first: **Use mine** or **Keep
  theirs**;
- time that waited on the device for more than 7 days is not sent on its own: **Send
  anyway** or **Discard**. Each entry in the list says how much is already logged for that
  task and day. Time saved by an app version from before entry ids waits only one day,
  because sending it later could log it twice.

Moving a card on a board and flagging a task blocked are also saved on the device and sent
when you reconnect. Starting a timer needs a connection. Every other change made offline
waits in memory while the app stays open and is lost if you close it.

## What the installed app keeps on your device

The installed app stores the application itself (its code, fonts and icons) so it can
start without a connection. In the browser's on-device database (IndexedDB) TruePPM also
keeps, in the installed app and a browser tab alike:

- the saved copy of your My Work list;
- up to six timesheet weeks, as they were when you last opened them;
- the last state of each board you opened while connected;
- time entries, timesheet changes and task status changes made offline that have not been sent
  yet, or that wait for you to send or discard them;
- board card moves and blocker flags made offline that have not been sent yet.

It does **not** store responses from your TruePPM server in the browser's cache, and it
never stores your sign-in token.

Signing out, and anyone signing in on this device, deletes the saved My Work copy
and the saved timesheet weeks.
Signing out also deletes any unsent time entries and status changes. Signing back in
after your session expired keeps them, and they are sent as you; if someone else signs
in instead, they are deleted before anything is sent. Before sending, the app asks the
server whose session it holds and sends each change only with a sign-in confirmed to be
yours, so a change is never sent as someone else, even when another tab signs in as a
different user. A copy older than seven days is never shown, and is deleted the next time the app
opens My Work; until then, or until the next sign-out or sign-in, it stays on the device.

The saved boards and unsent board and blocker changes are **not** deleted when you sign
out. An unsent change is removed once it is sent; a saved board stays until the next time
that board loads while connected replaces it. On a shared device, clear TruePPM's site
data in the browser's settings to remove them.

## For operators

The installable app needs no configuration. The web image serves `manifest.webmanifest`
and a service worker at `/sw.js`, both from the same origin as the app, and the existing
content security policy already permits them. Every nginx configuration TruePPM ships
(the web image, the Helm chart and the Docker Compose templates) serves both with
`Cache-Control: no-cache`, like `index.html`, so browsers check for a new copy each time.
If a CDN or proxy sits in front, do not let it cache them longer, or updates and the off
switch below reach browsers late.

**Updates.** Each release ships a new service worker. An open app picks it up on its next
page load and checks for one hourly. It never reloads a page on its own, so an update
cannot interrupt someone mid-edit.

**Emergency off switch.** If a service-worker problem ever needs to be cleared from every
browser, make your API responses carry the header `X-TruePPM-Service-Worker: disable`.
Where you add it depends on what serves `/api/` in your install:

- **Helm chart.** The chart's default ingress sends `/api` straight to the API Service,
  past the web pod, so a header set in the web container's nginx never reaches those
  responses. Add the header at your ingress controller or the reverse proxy in front of
  it, using its own way of adding a response header.
- **Web container's nginx** (Docker Compose, or an ingress that sends every path to the
  web pod). Add it to the `location /api/` block of the web image's `nginx.conf`, and
  copy the four security `add_header` lines from that file's `server` block into the
  same block. nginx's `add_header` replaces the headers a block inherits instead of
  adding to them, so the kill-switch line on its own would strip `X-Frame-Options`,
  `X-Content-Type-Options`, `Referrer-Policy` and `Content-Security-Policy` from every
  API response:

  ```nginx
  location /api/ {
      add_header X-TruePPM-Service-Worker "disable" always;
      # Repeat the server block's security headers, copied exactly:
      add_header X-Frame-Options        "DENY" always;
      add_header X-Content-Type-Options "nosniff" always;
      add_header Referrer-Policy        "strict-origin-when-cross-origin" always;
      add_header Content-Security-Policy "<the server block's value>" always;
      # ...the block's existing proxy settings, unchanged
  }
  ```

The next time a signed-in browser reaches the API, it unregisters the worker and deletes
its caches. From then on that browser registers no worker when a page loads, even before
its first API call, until an API response arrives without the header. Remove the header
to allow the worker again: each browser registers it on the page load after its first
response without the header.
