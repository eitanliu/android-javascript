import json
import unittest
from unittest.mock import call, patch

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

    # 图标按无障碍描述点击，普通文字仍按文字点击，不能用输入框和密码内容定位。
    def test_icon_selectors(self):
        device = setup.Device("test")
        back = setup.STRINGS["pi_back"]
        title = setup.STRINGS["pi_ai"]
        layout = [{"package": setup.PACKAGE, "content": [
            {"content-desc": back},
            {"text": title},
            {"content-desc": "hidden", "hidden": True},
            {"content-desc": "secret", "state": ["PASSWORD"]},
            {"content-desc": "field", "class": "android.widget.EditText"},
        ]}]
        with patch.object(setup, "run", return_value=json.dumps(layout)) as run:
            self.assertEqual(device.labels(), {back, title})
            device.tap(back)
            self.assertEqual(run.call_args.args[-1], "desc=/^" + back + "$/")
            device.tap(title)
            self.assertEqual(run.call_args.args[-1], setup.selector(title))

    # 前台正在生成回复时不切换界面，也不覆盖配置。
    def test_active_request(self):
        device = setup.Device("test")
        with patch.object(device, "adb"), patch.object(device, "labels", return_value={setup.STRINGS["stop"]}), \
                patch.object(device, "tap") as tap:
            with self.assertRaises(setup.SetupError):
                device.open_settings()
            tap.assert_not_called()

    # 从普通对话切换到 Durable 示例，经下拉菜单进入专属对话，确认管道已打开。
    def test_durable_navigation(self):
        device = setup.Device("test")
        steps = [
            ("pi_back", "pi_ai", "pi_settings", "pi_use_tool"),
            ("pi_ai", "pi_lookup", "pi_online", "pi_settings"),
            ("pi_lookup", "pi_durable", "pi_recovery", "pi_code_mode"),
            ("pi_ai", "pi_durable", "pi_durable_chat", "pi_settings"),
            ("pi_back", "pi_durable", "pi_settings", "pi_code_mode"),
            ("pi_import",),
            ("pi_importing",),
        ]
        labels = [{setup.STRINGS[key] for key in step} for step in steps]
        with patch.object(device, "adb"), patch.object(device, "labels", side_effect=labels), \
                patch.object(device, "tap") as tap:
            device.open_settings(durable=True)
            expected = ["pi_back", "pi_lookup", "pi_durable", "pi_durable_chat", "pi_settings", "pi_import"]
            self.assertEqual(tap.call_args_list, [call(setup.STRINGS[key]) for key in expected])

    # 即使当前编辑器是 Code Mode，默认设置命令仍可通过已有按钮进入共用的连接设置。
    def test_import_from_code_editor(self):
        device = setup.Device("test")
        labels = [
            {setup.STRINGS[key] for key in ("pi_ai", "pi_code_mode", "pi_durable_chat", "pi_settings")},
            {setup.STRINGS["pi_setup"]}, {setup.STRINGS["pi_import"]}, {setup.STRINGS["pi_importing"]},
        ]
        with patch.object(device, "adb"), patch.object(device, "labels", side_effect=labels), \
                patch.object(device, "tap") as tap:
            device.open_settings()
            self.assertEqual(tap.call_args_list[0], call(setup.STRINGS["pi_durable_chat"]))

    # 逐页查找目标，命中时停止滚动并点击完整的模型标识。
    def test_scroll_to_model(self):
        device = setup.Device("test")
        with patch.object(device, "wait", return_value={"first", "second"}), \
                patch.object(device, "labels", side_effect=[{"second", "third"}, {"third", "target"}]), \
                patch.object(device, "tap") as tap, patch.object(setup, "run") as scroll:
            device.test_models("target")
            self.assertEqual(scroll.call_count, 2)
            tap.assert_called_with("target")

    # 已经到达末页时退出，不能误选相近的模型。
    def test_missing_model(self):
        device = setup.Device("test")
        with patch.object(device, "wait", return_value={"target-extra"}), \
                patch.object(device, "labels", return_value={"target-extra"}), \
                patch.object(device, "tap") as tap, patch.object(setup, "run"):
            with self.assertRaises(setup.SetupError):
                device.test_models("target")
            tap.assert_called_once_with(setup.STRINGS["pi_models"])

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
