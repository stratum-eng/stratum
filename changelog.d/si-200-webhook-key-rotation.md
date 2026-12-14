### Fixed

- The daily `webhook-secret-seal` job no longer stalls behind webhooks whose secrets are sealed under a key that is no longer configured. It now reads only the rows it can open (plaintext, or sealed under `WEBHOOK_SECRET_KEY_PREVIOUS`) and counts the rest, logs how many rows a rotation has left, and logs `Webhook secret rotation complete` once nothing is left under the previous key. The deployment guide says to wait for that line before removing the previous key or rotating again.
