- **Sign-in applies the same request checks as session refresh and sign-out**: `POST
  /api/v1/auth/token/` answers `403` when the browser reports that the request comes from
  another site. Scripts, servers and mobile clients that send neither `Origin` nor
  `Sec-Fetch-Site` need no change. The sign-in page
  now shows the server's reason when sign-in is refused, including when password sign-in is
  disabled by policy. If you open TruePPM over plain HTTP, at an address other than `localhost`,
  on a port other than 80, add that origin to `CSRF_TRUSTED_ORIGINS`. See
  [If sign-in answers 403](https://docs.trueppm.com/administration/configuration/storage-and-networking/#if-sign-in-answers-403-cross-site-request-refused).
