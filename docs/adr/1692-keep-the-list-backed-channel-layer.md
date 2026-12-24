# ADR-1692: Keep `RedisChannelLayer` for WebSocket fan-out

## Status

Proposed (0.5, #3854). The maintainer accepts or rejects it.

## Context

`settings/base.py` uses `channels_redis.core.RedisChannelLayer`, which stores messages
in Valkey for each receiver to pop. `channels_redis.pubsub.RedisPubSubChannelLayer`
publishes once and stores nothing. No ADR recorded the choice, and #3854 and #4468
raised two concerns about the current one:

- a broadcast costs time in proportion to the browsers watching a project, on the
  request worker that served the write;
- it stores one payload copy per browser in the `noeviction` Valkey that is also the
  Celery broker.

### What `channels_redis` 4.3.0 does

Read from the installed source (`core.py`, `pubsub.py`):

| | `RedisChannelLayer` | `RedisPubSubChannelLayer` |
|---|---|---|
| Work per `group_send` | Four round trips, whatever the group size: expire members, read members, expire old messages, one Lua write | One `PUBLISH` |
| Copies stored | **One per API process** with a member. Sockets of one process share a Valkey key, and the message carries the list of their channel names | None |
| Stalled receiver | Messages wait up to `expiry` (10 s) and `capacity` (1500), then drop | Held in an unbounded `asyncio.Queue` in the API process. `capacity` and `expiry` are accepted and ignored |
| Receiver's connection lost | Messages wait in Valkey and are read after the reconnect | Messages published in between are lost. Valkey also closes a subscriber that falls behind (`client-output-buffer-limit pubsub 32mb 8mb 60`), which drops them for every socket of that process |
| Sentinel | Yes, through the same `create_pool` | Yes, through the same `create_pool` |
| Dead process | Group membership ages out (`group_expiry`, 180 s) | Subscription ends with the connection |

So the second concern is wrong as stated for this version, and the first mostly is.
Both costs follow API processes. Group size adds only the channel names.

### Measurement

One laptop, `valkey/valkey:8` in a container, one project group. Each simulated API
process is its own layer instance; sockets are spread evenly across them. Valkey memory
is `used_memory` growth per message that nobody has read yet.

| Payload | API processes | Sockets | List-backed, KB | Pub/sub, KB |
|---|---|---|---|---|
| 300 B | 1 | 10 / 50 / 200 | 4 / 5 / 16 | 0 |
| 300 B | 8 | 10 / 50 / 200 | 6 / 9 / 21 | 0 |
| 160 KB | 1 | 10 / 50 / 200 | 160 / 173 / 173 | 0 |
| 160 KB | 8 | 10 / 50 / 200 | 1153 / 1153 / 1217 | 0 |

Time to complete one `group_send` with a 300 B payload, median of 40, in two runs:

| API processes | Sockets | List-backed, ms | Pub/sub, ms |
|---|---|---|---|
| 1 | 10 | 8 and 10 | 2 and 4 |
| 1 | 200 | 17 and 20 | 4 and 4 |
| 8 | 10 | 22 and 17 | 6 and 6 |
| 8 | 200 | 19 and 23 | 2 and 6 |

**Treat the times as rough.** The laptop was busy with other work (load average about
50 in the second run), and with 160 KB payloads the second run did not even rank the
two backends consistently. What the times support: pub/sub was several times faster on
small messages, and 20 times the sockets cost the list-backed layer about twice the
time or less. The memory figures do not depend on load.

Loss: with 200 messages sent and the receiver's connection killed at message 50, the
list-backed layer delivered 200 and pub/sub 199.

### Does replay cover the loss?

`BoardEvent` replay (ADR-0236) with per-project sequence numbers (ADR-1285) lets a
client recover a persisted event it missed. That covers the project page, which detects
a gap in `seq` and re-fetches. It does not cover:

- **The program schedule page.** It opens one socket per member project
  (`ProgramScheduleLiveSync.tsx`) and has no sequence tracking, so a lost frame leaves a
  stale chart until the next one.
- **`connection.evict`.** Removing a member closes their open socket through the channel
  layer. It has no `seq` and no replay. A lost evict leaves a removed person receiving
  updates.
- **Unpersisted events**: presence, `task_run_*` and the `program_*` lifecycle events.
- **The last event before a quiet period.** A gap shows only when the next event arrives.

## Decision

1. **Keep `RedisChannelLayer`**, with `capacity` 1500, `expiry` 10 s and `group_expiry`
   180 s unchanged.
2. **Do not add a setting to choose the backend.** Pub/sub would be a second delivery
   guarantee to support, and the evict gap makes it a security difference, not a tuning
   choice.
3. **Bound the memory instead.** A schedule delta larger than
   `TRUEPPM_WS_MAX_DELTA_BYTES` (256 KiB) is sent as the existing `float_truncated` or
   `truncated` form (#4468).
4. **Do not add a separate channel-layer URL.** ADR-0716 rejected per-role URLs, and its
   reason still holds: they cannot express Sentinel, and every consumer gains its own
   topology to configure. With one copy per process and a byte cap, the peak is a few
   tens of megabytes at the documented sizes. An eviction policy is not an alternative,
   because it applies to the whole instance and would evict queued Celery tasks.

### When to revisit

Reopen this if a real deployment shows `group_send` as a large share of write latency,
or runs enough API processes that the per-process copies matter. Moving to pub/sub
would first need: an evict that does not depend on delivery (re-check membership on the
30-second presence tick, for example), sequence tracking on the program schedule page,
and a bound on the in-process queue.

## Consequences

- A broadcast keeps costing four round trips on the worker that served the write.
- A brief Valkey reconnect keeps losing nothing.
- Valkey needs headroom for live updates. The sizing page says how much.
- Sharding and reconnect storms stay with #2339. They are independent of this choice.

## Alternatives considered

| Option | Why not |
|---|---|
| Switch to pub/sub | Faster, and stores nothing. Loses messages on a reconnect, and replay does not cover the cases above |
| Opt-in pub/sub setting | Two delivery guarantees to test and document, for a gain nobody has measured in a deployment |
| Separate Valkey for the channel layer | Removes the shared-memory risk, at the cost of a second datastore to run, secure and make highly available |
