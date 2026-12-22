### Fixed
- Reads straight from storage now accept a fully qualified branch (`refs/heads/<name>`), a tag (`refs/tags/<name>`) and `HEAD`. Before, such a ref read as not found instead of the branch's or tag's contents.
