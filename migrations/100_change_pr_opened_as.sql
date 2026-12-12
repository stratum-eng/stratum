-- Who a promoted pull request was opened as on GitHub (SI-50).
--
-- Promotion opens the pull request as the promoter's own GitHub account when
-- they have connected one, and as the Stratum app otherwise. The change page
-- says which, and why it fell back to the app.
--
-- github_pr_opened_as: 'user' or 'app'.
-- github_pr_author: the pull request's author login as GitHub reported it.
-- github_pr_opened_as_app_because: why it was the app, when there was a choice
--   (see AppAuthorReason in src/services/github-pr-author.ts).
--
-- Nullable: NULL means not recorded, as for every change promoted before this
-- column existed, and the page then says nothing about it.
ALTER TABLE changes ADD COLUMN github_pr_opened_as TEXT;
ALTER TABLE changes ADD COLUMN github_pr_author TEXT;
ALTER TABLE changes ADD COLUMN github_pr_opened_as_app_because TEXT;
