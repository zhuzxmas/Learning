import unittest
from unittest import mock

import onedrive_personal as op


class TextDecodeTests(unittest.TestCase):
    def drive_with(self, payload):
        drive = object.__new__(op.OneDrivePersonal)
        drive.get_bytes = mock.Mock(return_value=payload)
        return drive

    def test_get_text_strips_utf8_bom(self):
        drive = self.drive_with('\ufeff{"code": "300274.SZ"}'.encode("utf-8"))
        self.assertEqual(drive.get_text("output/300274.SZ.json"), '{"code": "300274.SZ"}')

    def test_get_text_leaves_plain_text(self):
        drive = self.drive_with("a,b\n1,2\n".encode("utf-8"))
        self.assertEqual(drive.get_text("stock_list.csv"), "a,b\n1,2\n")

    def test_get_text_missing_file(self):
        drive = self.drive_with(None)
        self.assertIsNone(drive.get_text("missing.json"))

    def test_loads_json_tolerates_bom(self):
        self.assertEqual(op.loads_json('\ufeff[1, 2]'), [1, 2])
        self.assertEqual(op.loads_json('\ufeff{"a": 1}'), {"a": 1})

    def test_loads_json_blank_returns_default(self):
        self.assertIsNone(op.loads_json(None))
        self.assertIsNone(op.loads_json("\ufeff  "))
        self.assertEqual(op.loads_json("", default={}), {})

    def test_loads_json_rejects_bad_payload(self):
        with self.assertRaises(ValueError):
            op.loads_json("\ufeff{not json}")


if __name__ == '__main__':
    unittest.main()
