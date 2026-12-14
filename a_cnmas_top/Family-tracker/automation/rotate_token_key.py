#!/usr/bin/env python3
"""One-shot helper: re-encrypt the OneDrive refresh token under a new key.

Run from the "Rotate token key" workflow after the repository went public, so
the ciphertext left in the git history can no longer be decrypted. It reads the
current token from ONEDRIVE_REFRESH_TOKEN_ENC (or, while migrating, the rt.enc
recovered from git history, or the plaintext fallback), writes
ONEDRIVE_REFRESH_TOKEN_ENC under a fresh Fernet key, then updates TOKEN_ENC_KEY
to that new key.

Secrets required in the environment: TOKEN_ENC_KEY (old), GH_PAT_SECRETS,
GITHUB_REPOSITORY.
"""

import os
import subprocess
import sys
import tempfile

try:
    import onedrive_token
except ModuleNotFoundError:  # running from the automation/ package root
    from automation import onedrive_token

RT_ENC_RELATIVE = "a_cnmas_top/Family-tracker/automation/rt.enc"


def legacy_from_history(dest):
    """Materialise the deleted rt.enc from the newest commit that still has it."""
    log = subprocess.run(
        ["git", "log", "--all", "--format=%H", "--", RT_ENC_RELATIVE],
        capture_output=True, text=True, check=False)
    for commit in log.stdout.split():
        blob = subprocess.run(
            ["git", "show", "%s:%s" % (commit, RT_ENC_RELATIVE)],
            capture_output=True, check=False)
        if blob.returncode == 0 and blob.stdout:
            with open(dest, "wb") as handle:
                handle.write(blob.stdout)
            return True
    return False


def main():
    legacy_path = None
    temp_path = None
    if not os.environ.get(onedrive_token.ENC_ENV, "").strip():
        temp_path = os.path.join(tempfile.mkdtemp(), "rt.enc")
        if legacy_from_history(temp_path):
            legacy_path = temp_path
    try:
        onedrive_token.rotate_key(legacy_path=legacy_path)
    except Exception as exc:  # noqa: BLE001
        print("ERROR: key rotation failed (%s)." % type(exc).__name__, file=sys.stderr)
        return 1
    finally:
        if temp_path and os.path.exists(temp_path):
            os.remove(temp_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
