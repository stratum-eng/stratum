### Added
- **Change an org member's role.** Org admins can make a member an admin or an admin a member with `PATCH /api/orgs/{slug}/members/{uid}`, the MCP tool `stratum_set_org_member_role`, or the new members page at `/orgs/{slug}/members` (linked from Settings under Organizations). Team memberships stay as they were, and each change is audited as `org.member.role_changed` with the old and new role.

### Fixed
- **An org always keeps an admin.** Demoting the last admin, including through `POST /api/orgs/{slug}/members`, is now refused with `409 LAST_ORG_ADMIN`.
