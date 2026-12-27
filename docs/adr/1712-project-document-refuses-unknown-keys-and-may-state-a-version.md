# ADR-1712: The project document refuses unknown keys and may state a version

- **Status:** Accepted
- **Date:** 2026-12-26
- **Issues:** #5029, #5028
- **Relates to:** ADR-0599 (the `children_map` carrier in the same document), ADR-1573
  (the Rust engine is retired after the 0.5 tag)

## Context

The project document is the JSON that `Project.from_json` reads and `Project.to_json`
writes. It had no written rule for a key the format does not define, and the readers
disagreed. `Task.from_dict` refused one. `Project`, `Dependency`, `Calendar` and
`DateRange` dropped it, so a misspelled `lag` on a link gave a wrong schedule with no
warning. The Rust engine refuses an unknown key on every object
(`deny_unknown_fields`).

The document also had no version, so a key added by a newer producer looked the same as a
typing error.

## Decision

The project owner chose the strict policy on 2026-12-26.

1. **An unknown key is refused on every object**: project, task, dependency, calendar and
   calendar exception. The error is `InvalidScheduleInput` and names the key and the
   object. The known keys come from the dataclass fields, the same source as
   `project.schema.json`, which now says `additionalProperties: false` on every object.
2. **Everything `to_dict()` writes is known**, computed fields such as `early_start`
   included. The round trip stays an identity.
3. **`format_version` is an optional key of the project object.** Absent means 1. The only
   accepted value is the integer 1 (`PROJECT_FORMAT_VERSION`). Another value is refused
   before the keys are checked, because the version explains the new keys.
4. **`to_dict()` and `to_json()` do not write `format_version` while the version is 1.**
   The Monte Carlo default seed and the `input_hash` of an API answer are derived from the
   document, so a new key would move both on upgrade for an unchanged project. The Rust
   engine would refuse the document as well. Version 2, if there is one, is written.
5. **Adding an optional key does not bump the version.** An older reader refuses the key
   by name, which is the safe result. The version is bumped when an existing key changes
   its meaning, because no reader could see that.
6. **Both engines follow rule 1.** The fixtures `*_unknown_key.json` under
   `packages/wasm-scheduler/fixtures/parse_rejects/` hold them to it, one for each object
   type. The Rust engine is not taught `format_version`: it refuses a document that
   states one. Nothing writes the key, and the crate takes no new features before its
   removal (ADR-1573).

## Alternatives

- **Accept and drop, everywhere.** Keeps every old document loading, and keeps the silent
  wrong schedule that started this.
- **Accept and warn.** A warning in a server log or a batch job is not read, and the
  library has no warning channel in its result.
- **Write `format_version: 1` always.** Clearer to a reader of the file, but it moves
  seeds and hashes for no change in the input.

## Consequences

- This is a breaking input change in 0.5. A document with extra keys of its own has to
  drop them before loading. The upgrade guide and the changelog say so.
- A producer on a newer release gets a refusal from an older one, not a schedule that
  ignores part of the input.
- A key can no longer be used as a comment.
