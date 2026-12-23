### Fixed
- **An org invite whose sender's account is disabled admits no one.** When SCIM deactivated a member, invites they had sent could still be accepted, because the member keeps their org membership while disabled. Now an invite admits only while its sender is in the org and their account is enabled; reactivating the account makes their open invites work again.
