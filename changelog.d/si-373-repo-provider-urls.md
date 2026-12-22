### Security
- **Bulk import takes `https://` repository URLs only**, the same rule as single import. An `http://` or SSH URL in a batch now refuses the request with `400` instead of importing over an unencrypted connection.
- **Credentials in provider clone URLs are percent-encoded**, so a token or app password containing `@`, `:` or `/` can no longer change where a clone goes. A Bitbucket access token is now used for clones (as `x-token-auth`) when one is configured, ahead of an app password.
- **An unrecognised repository URL is logged by host only**, so a token or password in its userinfo stays out of the logs.
