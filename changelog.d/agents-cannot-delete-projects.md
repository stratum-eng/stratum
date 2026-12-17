### Changed
- **Agents can no longer delete projects.** `DELETE /api/projects/{namespace}/{slug}` and its form alias now answer an agent token, or an OAuth grant bound to an agent, with `403` and code `AGENT_NOT_ALLOWED`, even when the agent's owner owns the project. A delete can't be undone, so the project's owner deletes it while signed in, as a move already requires.
