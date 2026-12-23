### Security
- **Organizations keep their owner and at least one admin, and removal takes
  people off the org's teams.** An org admin can no longer remove the
  organization's owner (`409 OWNER_CANNOT_BE_REMOVED`) or make the owner a
  member (`409 OWNER_CANNOT_BE_DEMOTED`); only the owner can change their own
  role. Removing the org's last admin, including an admin leaving, is refused
  with `409 LAST_ORG_ADMIN`, the same as demoting them. Removing someone from an
  organization now also removes them from all of its teams, so adding them back
  later gives them plain member access. Only members of an organization can be
  added to its teams (`400 NOT_ORG_MEMBER`). Team places left behind by earlier
  removals give no access while the person is outside the organization, and
  are dropped when they join it again.
