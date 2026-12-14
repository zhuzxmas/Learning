import base64
import os
import tempfile
import unittest
from unittest import mock

try:
    import onedrive_token as ot
    import rotate_token_key as rtk
except ModuleNotFoundError:
    from automation import onedrive_token as ot
    from automation import rotate_token_key as rtk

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


class SecretWriteTests(unittest.TestCase):
    def _fake_transport(self, fail_name=None):
        repo_key = nacl_public.PrivateKey.generate()
        public_b64 = repo_key.public_key.encode(nacl_encoding.Base64Encoder()).decode("ascii")
        puts = []

        class Response:
            ok = True
            status_code = 200
            def __init__(self, data, status=200):
                self._data = data
                self.status_code = status
            def json(self):
                return self._data

        def fake_get(url, headers=None, timeout=None):
            return Response({"key": public_b64, "key_id": "kid-1"})

        def fake_put(url, headers=None, json=None, timeout=None):
            puts.append((url, json))
            status = 500 if fail_name and url.endswith("/" + fail_name) else 201
            return Response({}, status)

        def decrypt_payload(payload):
            sealed = base64.b64decode(payload["encrypted_value"])
            return nacl_public.SealedBox(repo_key).decrypt(sealed).decode("utf-8")

        return fake_get, fake_put, puts, decrypt_payload

    @unittest.skipUnless(nacl_public is not None and Fernet is not None,
                         "cryptography and PyNaCl are required")
    def test_rotate_key_writes_both_secrets(self):
        old_key = Fernet.generate_key().decode("ascii")
        fake_get, fake_put, puts, decrypt_payload = self._fake_transport()
        env = {
            ot.KEY_ENV: old_key,
            ot.ENC_ENV: Fernet(old_key.encode()).encrypt(b"live-token").decode("ascii"),
            ot.PAT_ENV: "pat-value",
            "GITHUB_REPOSITORY": "owner/repo",
        }
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(ot.requests, "get", side_effect=fake_get), \
                mock.patch.object(ot.requests, "put", side_effect=fake_put):
            self.assertTrue(ot.rotate_key())

        self.assertEqual(len(puts), 2)
        self.assertTrue(puts[0][0].endswith("/" + ot.SECRET_NAME))
        self.assertTrue(puts[1][0].endswith("/" + ot.KEY_ENV))
        new_key = decrypt_payload(puts[1][1])
        self.assertNotEqual(new_key, old_key)
        self.assertEqual(
            Fernet(new_key.encode()).decrypt(decrypt_payload(puts[0][1]).encode()), b"live-token")

    @unittest.skipUnless(nacl_public is not None and Fernet is not None,
                         "cryptography and PyNaCl are required")
    def test_rotate_key_restores_ciphertext_when_key_write_fails(self):
        old_key = Fernet.generate_key().decode("ascii")
        fake_get, fake_put, puts, decrypt_payload = self._fake_transport(fail_name=ot.KEY_ENV)
        env = {
            ot.KEY_ENV: old_key,
            ot.ENC_ENV: Fernet(old_key.encode()).encrypt(b"live-token").decode("ascii"),
            ot.PAT_ENV: "pat-value",
            "GITHUB_REPOSITORY": "owner/repo",
        }
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(ot.requests, "get", side_effect=fake_get), \
                mock.patch.object(ot.requests, "put", side_effect=fake_put):
            with self.assertRaises(RuntimeError):
                ot.rotate_key()

        self.assertEqual(len(puts), 3)
        self.assertTrue(puts[2][0].endswith("/" + ot.SECRET_NAME))
        self.assertEqual(
            Fernet(old_key.encode()).decrypt(decrypt_payload(puts[2][1]).encode()), b"live-token")


class LegacyHistoryTests(unittest.TestCase):
    def test_recovers_deleted_rt_enc_from_history(self):
        import shutil
        import subprocess

        if shutil.which("git") is None:
            self.skipTest("git is not available")
        rel = "a_cnmas_top/Family-tracker/automation/rt.enc"
        with tempfile.TemporaryDirectory() as tmp:
            def git(*args):
                subprocess.run(["git", *args], cwd=tmp, check=True, capture_output=True)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "test")
            target = os.path.join(tmp, *rel.split("/"))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as handle:
                handle.write(b"ciphertext")
            git("add", "a_cnmas_top")
            git("commit", "-qm", "add")
            os.remove(target)
            git("add", "a_cnmas_top")
            git("commit", "-qm", "remove")

            dest = os.path.join(tmp, "recovered.enc")
            previous = os.getcwd()
            try:
                os.chdir(tmp)
                self.assertTrue(rtk.legacy_from_history(dest))
            finally:
                os.chdir(previous)
            with open(dest, "rb") as handle:
                self.assertEqual(handle.read(), b"ciphertext")


if __name__ == "__main__":
    unittest.main()
