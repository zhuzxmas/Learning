import base64
import os
import tempfile
import unittest
from unittest import mock

try:
    import onedrive_token as ot
except ModuleNotFoundError:
    from automation import onedrive_token as ot

try:
    from cryptography.fernet import Fernet
    from nacl import encoding as nacl_encoding
    from nacl import public as nacl_public
except Exception:  # pragma: no cover - optional dependencies
    Fernet = None
    nacl_public = None


class TokenLoadTests(unittest.TestCase):
    def test_encrypted_env_is_preferred(self):
        key = Fernet.generate_key()
        cipher = Fernet(key)
        env = {ot.ENC_ENV: cipher.encrypt(b"token-from-env").decode("utf-8"),
               ot.KEY_ENV: key.decode("utf-8")}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(ot.load_refresh_token(), "token-from-env")

    def test_legacy_file_used_when_env_missing(self):
        key = Fernet.generate_key()
        cipher = Fernet(key)
        with tempfile.NamedTemporaryFile(delete=False) as handle:
            handle.write(cipher.encrypt(b"token-from-file"))
            path = handle.name
        try:
            with mock.patch.dict(os.environ, {ot.KEY_ENV: key.decode("utf-8")}, clear=True):
                self.assertEqual(ot.load_refresh_token(legacy_path=path), "token-from-file")
        finally:
            os.unlink(path)

    def test_plaintext_fallback(self):
        with mock.patch.dict(os.environ, {ot.PLAIN_ENV: "plain-token"}, clear=True):
            self.assertEqual(ot.load_refresh_token(cipher=mock.Mock()), "plain-token")

    def test_missing_everything_raises(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                ot.load_refresh_token(cipher=mock.Mock())

    def test_readonly_flag(self):
        with mock.patch.dict(os.environ, {"ONEDRIVE_RT_READONLY": "1"}, clear=True):
            self.assertTrue(ot.readonly())
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(ot.readonly())

    def test_fernet_requires_key(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                ot.fernet()


class TokenPersistTests(unittest.TestCase):
    def test_readonly_skips_secret_write(self):
        with mock.patch.dict(os.environ, {"ONEDRIVE_RT_READONLY": "yes"}, clear=True):
            self.assertFalse(ot.persist_refresh_token("rotated", cipher=mock.Mock()))

    def test_missing_repo_or_pat_skips(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(ot.persist_refresh_token("rotated", cipher=mock.Mock()))

    def test_empty_token_is_not_persisted(self):
        self.assertFalse(ot.persist_refresh_token(""))

    @unittest.skipUnless(nacl_public is not None and Fernet is not None,
                         "cryptography and PyNaCl are required")
    def test_successful_update_uses_secret_name(self):
        key = Fernet.generate_key()
        cipher = Fernet(key)
        repo_key = nacl_public.PrivateKey.generate()
        public_b64 = repo_key.public_key.encode(nacl_encoding.Base64Encoder()).decode("ascii")
        put_payload = {}

        class Response:
            status_code = 200
            ok = True
            def __init__(self, data):
                self._data = data
            def json(self):
                return self._data

        def fake_get(url, headers=None, timeout=None):
            return Response({"key": public_b64, "key_id": "kid-1"})

        def fake_put(url, headers=None, json=None, timeout=None):
            put_payload.update(url=url, json=json)
            response = Response({})
            response.status_code = 201
            return response

        with mock.patch.dict(os.environ, {
            ot.KEY_ENV: key.decode("utf-8"),
            ot.PAT_ENV: "pat-value",
            "GITHUB_REPOSITORY": "owner/repo",
        }, clear=True), \
                mock.patch.object(ot.requests, "get", side_effect=fake_get), \
                mock.patch.object(ot.requests, "put", side_effect=fake_put):
            self.assertTrue(ot.persist_refresh_token("rotated", cipher=cipher))

        self.assertIn(ot.SECRET_NAME, put_payload["url"])
        self.assertEqual(put_payload["json"]["key_id"], "kid-1")
        sealed = base64.b64decode(put_payload["json"]["encrypted_value"])
        opened = nacl_public.SealedBox(repo_key).decrypt(sealed).decode("utf-8")
        self.assertEqual(cipher.decrypt(opened.encode("utf-8")), b"rotated")


if __name__ == "__main__":
    unittest.main()
