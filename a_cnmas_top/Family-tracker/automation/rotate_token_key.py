#!/usr/bin/env python3
"""One-shot helper: re-encrypt the OneDrive refresh token under a new key.

Run from the "Rotate token key" workflow after the repository went public, so
the ciphertext left in the git history can no longer be decrypted. It reads the
current token with the existing TOKEN_ENC_KEY (or the plaintext fallback),
writes ONEDRIVE_REFRESH_TOKEN_ENC under a fresh Fernet key, then updates
TOKEN_ENC_KEY to that new key.

Secrets required in the environment: TOKEN_ENC_KEY (old), GH_PAT_SECRETS,
GITHUB_REPOSITORY, plus ONEDRIVE_REFRESH_TOKEN_ENC and/or
ONEDRIVE_REFRESH_TOKEN so the token can be loaded.
"""

import sys

import onedrive_token


def main():
    try:
        onedrive_token.rotate_key()
    except Exception as exc:  # noqa: BLE001
        print("ERROR: key rotation failed (%s)." % type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
