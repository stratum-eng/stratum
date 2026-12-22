### Changed
- **New project webhooks must use `https://`.** An `http://` URL is refused with "Must use https", so a delivery's payload and signature never cross the network unencrypted. Webhooks added with `http://` before this release keep delivering; to move one to `https://`, add a new webhook and delete the old one.
