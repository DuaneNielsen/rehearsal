# authorization

MCP authorization (spec 2026-07-28) as the user and the agent experience it. Authorization is
optional and applies to HTTP transports only. The `authorize` step replays the client's flow: the
401 `WWW-Authenticate` challenge, RFC 9728 protected-resource metadata, authorization-server
metadata, client registration (pre-registration, then Client ID Metadata Documents, then Dynamic
Client Registration, then asking the user), the OAuth 2.1 code flow with PKCE and the RFC 8707
`resource` parameter, the RFC 9207 `iss` check, and the token kept per issuer. A 403
`insufficient_scope` challenge is a step-up. The user sees the browser sign-in; the agent sees
nothing, and the HTTP exchange is under the collapsed "MCP wire".

A step that breaks a MUST (no `resource`, reused credentials, a mismatched `iss`, DCR without
`application_type`, no PKCE S256) flags the problem on the event and warns in the replay. One scene
uses a stdio server, which is flagged: it takes credentials from `start(s, { env })`.

The auth extensions and token refresh are opt-in `authorize()` options, described in the package README
under "Authorization extensions and token refresh"; this example does not use them.
