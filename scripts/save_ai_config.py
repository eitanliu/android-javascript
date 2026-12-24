#!/usr/bin/env python3
"""读取本项目配置并设置 Android 调试示例。密钥只经过本机读取器和应用私有管道。"""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "com.eitanliu.javascript.sample"
READER = ROOT / "js/examples/pi-ai/live.mjs"
STRINGS = {
    item.attrib["name"]: item.text
    for item in ET.parse(ROOT / "app/src/main/res/values/strings.xml").findall("string")
}
PROTOCOLS = ("openai-completions", "openai-responses", "anthropic-messages")


class SetupError(Exception):
    pass


def run(*args, error):
    try:
        result = subprocess.run(args, cwd=ROOT, text=True, capture_output=True, check=True)
    except FileNotFoundError:
        raise SetupError(f"没有找到 {args[0]}，请检查开发工具安装和 PATH。") from None
    except subprocess.CalledProcessError:
        # 下游工具的原始输出可能包含界面字段，失败时只显示当前步骤。
        raise SetupError(error) from None
    return result.stdout


def node_binary():
    """优先复用项目对照版本，只改变此次脚本的子进程。"""
    if os.environ.get("NODE_BINARY"):
        return os.environ["NODE_BINARY"]
    candidates = (shutil.which("node", path=entry) for entry in os.get_exec_path() if Path(entry).is_absolute())
    for node in dict.fromkeys(candidates):
        if node and run(node, "--version", error="无法确认 Node.js 版本。").strip().startswith("v24."):
            return node
    return "node"


def select_device(listing, wanted):
    online = [parts[0] for row in listing.splitlines()
              if len(parts := row.split()) >= 2 and parts[1] == "device"]
    if wanted:
        if wanted not in online:
            raise SetupError("指定设备未连接或尚未授权，请检查 adb devices。")
        return wanted
    if len(online) != 1:
        raise SetupError("请先用 adb devices 查看在线设备，再用 --serial 指定目标。")
    return online[0]


def selector(text):
    return "text=/^" + re.escape(text).replace("/", r"\/") + "$/"


def visible_text(layout):
    return {
        item["text"]
        for window in layout if window.get("package") == PACKAGE
        for item in window.get("content", [])
        if item.get("text") and not item.get("off-screen") and not item.get("hidden")
        and item.get("class") != "android.widget.EditText"
        and "PASSWORD" not in item.get("state", [])
    }


class Device:
    def __init__(self, serial):
        self.serial = serial
        self.option = "--device=" + serial

    def adb(self, *args, error):
        return run("adb", "-s", self.serial, "shell", *args, error=error)

    def labels(self):
        raw = run("android", "layout", self.option, "--flat", error="无法读取示例界面，请解锁设备后重试。")
        return visible_text(json.loads(raw))

    def wait(self, condition, error, seconds=15):
        end = time.monotonic() + seconds
        while True:
            labels = self.labels()
            if condition(labels):
                return labels
            if time.monotonic() >= end:
                raise SetupError(error)
            time.sleep(0.2)

    def tap(self, text):
        run("android", "input", "tap", self.option, "--wait=3000", selector(text),
            error="无法点击目标控件，请检查设备是否解锁、界面是否被遮挡。")

    def open_settings(self):
        self.adb("run-as", PACKAGE, "id", error="请先安装本项目的 Debug 示例，Release 不提供配置导入。")
        self.adb("am", "start", "-W", "--activity-single-top", "-n", PACKAGE + "/.MainActivity",
                 error="无法启动示例应用。")
        labels = self.wait(bool, "未找到示例界面。")
        for _ in range(5):
            if STRINGS["stop"] in labels:
                raise SetupError("当前仍在执行脚本或对话，请先等待结束或在界面停止。")
            if STRINGS["pi_importing"] in labels:
                return
            if STRINGS["pi_import"] in labels:
                self.tap(STRINGS["pi_import"])
                self.wait(lambda text: STRINGS["pi_importing"] in text, "未能打开应用私有管道。")
                return
            for key in ("pi_setup", "pi_settings", "pi_online", "pi_ai"):
                if STRINGS[key] in labels:
                    self.tap(STRINGS[key])
                    break
            else:
                raise SetupError("未找到配置入口，请在调试版中打开在线对话的连接设置。")
            previous = labels
            labels = self.wait(lambda text: text and text != previous, "示例界面未切换。")
        raise SetupError("无法进入设置，请检查示例版本。")

    def test_models(self, model):
        self.tap(STRINGS["pi_models"])
        self.wait(lambda text: text and STRINGS["pi_base_url"] not in text,
                  "设备未能打开模型列表，请查看连接设置中的错误。", seconds=30)
        if model:
            if model not in self.labels():
                run("android", "input", "scroll", self.option, "--dir=down", "--until=" + selector(model),
                    "--wait=10000", "scrollable=true", error="设备返回的列表中未找到指定模型。")
            self.tap(model)

    def verify(self, model):
        self.wait(lambda text: model in text and STRINGS["pi_new"] in text,
                  "未能确认在线对话中选择了指定模型。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--properties", "--new-api-properties", type=Path, default=ROOT / "local.properties",
                        help="属性文件，默认使用项目根目录 local.properties")
    parser.add_argument("--model", help="覆盖 ai-model，省略时可在设备上选择")
    parser.add_argument("--api", choices=PROTOCOLS, default=PROTOCOLS[0], help="接口协议")
    parser.add_argument("--serial", default=os.environ.get("ANDROID_SERIAL"), help="目标设备序列号")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--list-models", action="store_true", help="只在电脑查询模型列表")
    action.add_argument("--test", action="store_true", help="导入时用设备查询并选择服务返回的模型")
    action.add_argument("--verify-only", action="store_true", help="只核对前台对话显示的模型，不回读设备密钥")
    args = parser.parse_args()
    flags = [node_binary(), str(READER), "--properties", str(args.properties.expanduser().resolve()), "--api", args.api]
    if args.model:
        flags.extend(["--model", args.model])
    if args.list_models:
        print(run(*flags, "--list", error="查询失败，请检查本机配置、网络和模型服务。"), end="")
        return
    info = run(*flags, "--describe", error="配置无效，请检查 local.properties 和示例依赖。")
    model = json.loads(info)["model"]
    device = Device(select_device(run("adb", "devices", error="无法列出 Android 设备。"), args.serial))
    if args.verify_only:
        if not model:
            raise SetupError("请用 --model 或 ai-model 指定需要核对的模型。")
        device.verify(model)
        print("前台模型与指定模型一致。")
        return
    device.open_settings()
    run(*flags, "--device", device.serial, error="配置传输失败，请确认设备处于等待导入状态。")
    labels = device.wait(lambda text: STRINGS["pi_import"] in text, "调试版没有确认导入。")
    if STRINGS["pi_import_failed"] in labels:
        raise SetupError("设备端拒绝了当前配置。")
    if args.test:
        device.test_models(model)
    if not model:
        print("已填写服务地址和密钥，请在设备上选择模型并点击应用。")
        return
    device.tap(STRINGS["pi_apply"])
    device.verify(model)
    print("设备已查询模型并应用配置。" if args.test else "设备已应用配置。")


if __name__ == "__main__":
    try:
        main()
    except (SetupError, ValueError, KeyError) as exc:
        print(str(exc) if isinstance(exc, SetupError) else "无法解析配置或设备界面。", file=sys.stderr)
        sys.exit(1)
