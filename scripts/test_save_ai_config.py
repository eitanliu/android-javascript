import unittest
from unittest.mock import patch

import save_ai_config as setup


class SetupTests(unittest.TestCase):
    # 多设备时不得自动选择，离线和未授权的设备不能作为目标。
    def test_device_selection(self):
        devices = "List of devices attached\nphone\tdevice\nemulator-5554\tdevice\nlocked\tunauthorized\n"
        with self.assertRaises(setup.SetupError):
            setup.select_device(devices, None)
        with self.assertRaises(setup.SetupError):
            setup.select_device(devices, "locked")
        self.assertEqual(setup.select_device(devices, "emulator-5554"), "emulator-5554")
        self.assertEqual(setup.select_device("only\tdevice\nother\toffline\n", None), "only")

    # 过滤其他应用、输入框和密码字段，避免把界面配置拿来定位控件。
    def test_visible_text(self):
        layout = [
            {"package": "other", "content": [{"text": "other app"}]},
            {"package": setup.PACKAGE, "content": [
                {"text": "hidden", "off-screen": True},
                {"text": "editable", "class": "android.widget.EditText"},
                {"text": "password", "state": ["PASSWORD"]},
                {"text": "visible"},
            ]},
        ]
        self.assertEqual(setup.visible_text(layout), {"visible"})
        self.assertEqual(setup.selector("suite/a.2"), r"text=/^suite\/a\.2$/")

    # 前台正在生成回复时不切换界面，也不覆盖配置。
    def test_active_request(self):
        device = setup.Device("test")
        with patch.object(device, "adb"), patch.object(device, "labels", return_value={setup.STRINGS["stop"]}), \
                patch.object(device, "tap") as tap:
            with self.assertRaises(setup.SetupError):
                device.open_settings()
            tap.assert_not_called()

    # 没有模型名时保留选择界面，不自动应用。
    def test_no_implicit_model(self):
        command = ["save_ai_config.py", "--serial", "test"]
        outputs = ['{"model":""}', "test\tdevice", "imported"]
        with patch.object(setup.sys, "argv", command), patch.object(setup, "node_binary", return_value="node"), \
                patch.object(setup, "run", side_effect=outputs), patch.object(setup, "Device") as device, \
                patch("builtins.print"):
            setup.main()
            device.return_value.open_settings.assert_called_once()
            device.return_value.tap.assert_not_called()

    # 命令执行失败不回显子进程原始输出。
    def test_hide_command_failure(self):
        with self.assertRaisesRegex(setup.SetupError, "^failed$"):
            setup.run(setup.sys.executable, "-c", "import sys; print('fixture'); sys.exit(1)", error="failed")


if __name__ == "__main__":
    unittest.main()
