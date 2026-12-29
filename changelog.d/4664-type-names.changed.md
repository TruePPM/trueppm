- **Generated type names are frozen** for clients built from the OpenAPI schema: 55
  components change name. A doubled `RequestRequest` suffix and a leading underscore are
  dropped (`SyncUploadRequestRequest` is now `SyncUploadRequest`, `_UserSummary` is now
  `UserSummary`), and eight enums that were published twice keep one name. Request and
  response bodies are unchanged. Regenerate your client and update the type names; the
  full list is in the API stability page (#4664).
