### Added
- **Set labels when opening an issue.** `POST /api/projects/{namespace}/{slug}/issues`
  and the `stratum_create_issue` MCP tool take `labels`, so a labelled issue no
  longer needs a second call. Labelling still needs a user credential with write
  access: a reader or an agent token that passes labels is refused and nothing is
  created, while opening an issue without labels stays open to readers and
  agents. The created issue's reply now always includes `labels`.
