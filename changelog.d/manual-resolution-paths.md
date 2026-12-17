### Fixed
- **Manual conflict resolutions refuse paths inside `.git`.** A resolution or commit file whose path has a `.git` segment, in any case, is now refused with `422`, as the workspace commit route already did. A path ending in a `..` segment, such as `dir/..`, is refused the same way.
