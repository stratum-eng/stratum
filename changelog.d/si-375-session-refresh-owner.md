### Security
- **Session refresh only extends the caller's own session.** `POST /auth/sessions/refresh`
  now checks that the session named by the `stratum_session` cookie belongs to the
  authenticated user. A request signed with one user's API key and carrying another
  user's session cookie no longer extends that session; it gets the same
  "Session not found" answer as a cookie that names no session.
