#!/usr/bin/env python3
"""Shared OneDrive refresh-token handling for the automation scripts.

The rolling refresh token no longer lives in the repository. It is stored as a
Fernet-encrypted GitHub Actions Secret (``ONEDRIVE_REFRESH_TOKEN_ENC``) and the
rotated value is written back through the GitHub Secrets API using the
``GH_PAT_SECRETS`` PAT (the same PAT the PDF scan workflow already uses).

Load order while migrating:
  1. ``ONEDRIVE_REFRESH_TOKEN_ENC`` (encrypted with ``TOKEN_ENC_KEY``)
  2. legacy ``rt.enc`` file, if it still exists in a working copy
  3. plaintext ``ONEDRIVE_REFRESH_TOKEN`` (bootstrap fallback)

Local runs should set ``ONEDRIVE_RT_READONLY=1`` so they never touch the Secret.
"""

import base64
import os

import requests

TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
SCOPES = "offline_access Files.ReadWrite.All User.Read"

ENC_ENV = "ONEDRIVE_REFRESH_TOKEN_ENC"
PLAIN_ENV = "ONEDRIVE_REFRESH_TOKEN"
KEY_ENV = "TOKEN_ENC_KEY"
PAT_ENV = "GH_PAT_SECRETS"
SECRET_NAME = ENC_ENV
LEGACY_RT_ENC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "rt.enc")

try:  # PyNaCl is only needed when persisting a rotated token.
    from nacl import encoding as _nacl_encoding
    from nacl import public as _nacl_public
except Exception:  # pragma: no cover - optional dependency
    _nacl_public = None


def truthy(value):
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def readonly():
    return truthy(os.environ.get("ONEDRIVE_RT_READONLY", ""))


def fernet(enc_key=None):
    from cryptography.fernet import Fernet

    key = (enc_key or os.environ.get(KEY_ENV, "")).strip()
    if not key:
        raise RuntimeError("%s is required" % KEY_ENV)
    return Fernet(key.encode("utf-8"))


def load_refresh_token(cipher=None, legacy_path=None):
    """Return the best available refresh token, or raise RuntimeError."""
    cipher = cipher or fernet()
    encrypted = os.environ.get(ENC_ENV, "").strip()
    if encrypted:
        try:
            return cipher.decrypt(encrypted.encode("utf-8")).decode("utf-8")
        except Exception as exc:  # noqa: BLE001
            print("WARN: cannot decrypt %s (%s); trying next source." % (ENC_ENV, type(exc).__name__))
    path = legacy_path if legacy_path is not None else LEGACY_RT_ENC
    if os.path.exists(path):
        try:
            with open(path, "rb") as handle:
                return cipher.decrypt(handle.read()).decode("utf-8")
        except Exception as exc:  # noqa: BLE001
            print("WARN: cannot decrypt legacy rt.enc (%s); trying next source." % type(exc).__name__)
    plain = os.environ.get(PLAIN_ENV, "").strip()
    if plain:
        return plain
    raise RuntimeError(
        "no refresh token configured: set %s (or legacy %s)" % (ENC_ENV, PLAIN_ENV))


def redeem(client_id, refresh_token, scopes=None, proxies=None, timeout=30):
    response = requests.post(TOKEN_URL, data={
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": refresh_token,
        "scope": scopes or SCOPES,
    }, proxies=proxies, timeout=timeout)
    if not response.ok:
        raise RuntimeError("token refresh failed: HTTP %s" % response.status_code)
    data = response.json()
    return data["access_token"], data.get("refresh_token") or refresh_token


def write_secret(name, value, pat=None, repo=None):
    """Create or update an Actions Secret. Returns True on success."""
    repo = (repo or os.environ.get("GITHUB_REPOSITORY", "")).strip()
    pat = (pat or os.environ.get(PAT_ENV, "")).strip()
    if not repo or not pat:
        print("WARN: GITHUB_REPOSITORY / %s not set - %s Secret not persisted."
              % (PAT_ENV, name))
        return False
    if _nacl_public is None:
        print("WARN: PyNaCl not installed - %s Secret not persisted." % name)
        return False
    try:
        api = "https://api.github.com"
        headers = {
            "Authorization": "Bearer " + pat,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        key_response = requests.get(
            "%s/repos/%s/actions/secrets/public-key" % (api, repo),
            headers=headers, timeout=30)
        if not key_response.ok:
            print("WARN: cannot read repository public key (HTTP %s); %s Secret not persisted."
                  % (key_response.status_code, name))
            return False
        key_data = key_response.json()
        public_key = _nacl_public.PublicKey(
            key_data["key"].encode("utf-8"), _nacl_encoding.Base64Encoder())
        sealed = _nacl_public.SealedBox(public_key).encrypt(value.encode("utf-8"))
        put_response = requests.put(
            "%s/repos/%s/actions/secrets/%s" % (api, repo, name),
            headers=headers,
            json={
                "encrypted_value": base64.b64encode(sealed).decode("ascii"),
                "key_id": key_data["key_id"],
            },
            timeout=30)
    except Exception as exc:  # noqa: BLE001
        print("WARN: persisting %s Secret failed (%s)." % (name, type(exc).__name__))
        return False
    if put_response.status_code in (201, 204):
        return True
    print("WARN: updating %s Secret failed (HTTP %s)." % (name, put_response.status_code))
    return False


def persist_refresh_token(refresh_token, cipher=None):
    """Write the rotated token into the GitHub Secret. Returns True on success."""
    if not refresh_token:
        return False
    if readonly():
        print("ONEDRIVE_RT_READONLY set - not updating the %s Secret." % SECRET_NAME)
        return False
    encrypted_value = (cipher or fernet()).encrypt(refresh_token.encode("utf-8")).decode("ascii")
    if not write_secret(SECRET_NAME, encrypted_value):
        return False
    print("Rotated refresh token (%s Secret updated)." % SECRET_NAME)
    return True


def rotate_key(old_key=None, legacy_path=None):
    """Re-encrypt the current token under a fresh Fernet key and update Secrets.

    Writes ONEDRIVE_REFRESH_TOKEN_ENC first, then TOKEN_ENC_KEY. If the key
    update fails, the old ciphertext is restored so existing runs keep working.
    """
    from cryptography.fernet import Fernet

    old_cipher = fernet(old_key)
    token = load_refresh_token(old_cipher, legacy_path=legacy_path)
    old_encrypted = old_cipher.encrypt(token.encode("utf-8")).decode("ascii")
    new_key = Fernet.generate_key().decode("ascii")
    new_encrypted = Fernet(new_key.encode("ascii")).encrypt(
        token.encode("utf-8")).decode("ascii")

    if not write_secret(SECRET_NAME, new_encrypted):
        raise RuntimeError("could not update the %s Secret" % SECRET_NAME)
    if not write_secret(KEY_ENV, new_key):
        write_secret(SECRET_NAME, old_encrypted)
        raise RuntimeError(
            "could not update the %s Secret; restored the previous ciphertext" % KEY_ENV)
    print("Rotated encryption key (%s and %s Secrets updated)." % (KEY_ENV, SECRET_NAME))
    return True
