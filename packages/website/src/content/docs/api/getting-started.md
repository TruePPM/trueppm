---
title: Your first hour with the API
description: The order to read the API pages in, from a token and a first call through errors, idempotency, webhooks and stability.
---

This page is for developers who will call a running TruePPM instance from a script or
an integration. Read these in order.

1. **Get a token.** [Personal access tokens](/features/personal-access-tokens/) let a
   script act as you. [Authentication](/api/reference/authentication/) covers every
   way to authenticate.
2. **Make a first call.** [Build a project via the API](/getting-started/quickstart/#route-b--build-a-project-via-the-api)
   creates tasks and a dependency, runs the schedule, and reads the result back.
3. **Handle errors.** [API errors](/api/errors/) describes the error shapes and codes.
4. **Retry safely.** [Idempotency keys](/api/idempotency/) explains how to resend a
   request without doing it twice.
5. **Receive events.** [Webhooks](/features/webhooks/) covers registration, signing
   and delivery retries.
6. **Know what can change.** [API stability](/api/stability/) says what you can rely
   on across releases.

Then use the [API reference](/api/reference/) for individual endpoints.
