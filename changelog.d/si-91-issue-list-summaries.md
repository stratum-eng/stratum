### Added
- **Issue listings can come as short summaries, and say when there is another page.** `GET /api/projects/{namespace}/{slug}/issues` takes `fields=summary`, which returns each issue's number, title, status, labels, assignee, linked change, dates and a one-line excerpt instead of its whole body. Every listing now also returns `hasMore` and `nextOffset`, so a client can tell it has not seen every issue. The default reply is unchanged apart from those two fields.

### Changed
- **`stratum_list_issues` returns summaries by default and pages.** An agent gets at most 50 issues per call (`limit`, up to 100), follows `nextOffset` while `hasMore` is true, and can filter by `assignee` and a text `query` over title and body. `include_body: true` returns full issues. Listing a large backlog no longer overflows an agent's tool output. Agents connected before the deploy see the new arguments after they reconnect.
