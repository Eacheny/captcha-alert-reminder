# -*- coding: utf-8 -*-
"""打包「验证码提醒器」为独立小工具包（可拷到任何 Windows 电脑运行）。

产出：outputs/验证码提醒器.zip
包含：
  - server.mjs          提醒器服务（独立包模式，自带 bin/ 时自动启用）
  - bin/node.exe        Node 运行时（自包含，不依赖目标电脑装 Node）
  - bin/ziniao-cli.exe  紫鸟 CLI（自带，不依赖 WorkBuddy）
  - 启动验证码提醒.bat   双击启动并打开设置网页
  - 使用说明.txt

不包含任何凭据：webhook/Secret 由用户在网页上自行填写，存到包内 config/
（config/ 不入库）。当前电脑上已填的配置不会打进包里。
"""
from __future__ import annotations

import sys
import zipfile
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "scripts" / "captcha-alert"
OUT = ROOT / "outputs" / "captcha-alert.zip"
PKG_NAME = "captcha-alert"

NODE_SRC = ROOT / "runtime" / "node" / "node.exe"
ZINIAO_SRC = Path("C:/Users/rumian/.workbuddy/binaries/node/versions/22.22.2/node_modules/@ziniao-open/cli/bin/ziniao-cli.exe")

BAT = """@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting captcha alert...
start "" /min "bin\\node.exe" "server.mjs"
timeout /t 3 >nul
start "" "http://127.0.0.1:8894/"
echo.
echo Opened http://127.0.0.1:8894/ in your browser.
echo To stop: close the "node.exe" process in Task Manager.
timeout /t 5 >nul
exit /b 0
"""

README = """验证码提醒器 · 使用说明
================================

作用：批量改优惠券时，若店铺卡在人机验证（滑块），自动发钉钉提醒你，
      你手动拖一下，程序自动继续。只监控你指定的店铺，不会打开无关店铺。

【怎么启动】
  双击「启动验证码提醒.bat」，会自动打开设置网页
  http://127.0.0.1:8894/
  （如果没自动打开，手动在浏览器输入这个地址）

【第一次使用】
  1. 在网页上把「主开关」打开
  2. 发送方式选「群机器人」，在「Webhook 地址」填钉钉群机器人地址
     （钉钉群 → 设置 → 智能群助手 → 添加机器人 → 自定义 → 复制 webhook）
     如果机器人开了加签，把 Secret 也填上
  3. 在「监控店铺ID」填你要盯的店铺 ID（逗号分隔），或留空看说明
  4. 点「发送测试提醒」，钉钉群收到就配置成功

【监控哪些店铺】
  - 单独用这个包时：在网页「监控店铺ID」里填店铺 ID（可在紫鸟店铺地址栏看到）
  - 配合主项目使用时：改价任务开始时会自动告诉工具盯哪些店，无需手填

【停止】
  在任务管理器里结束 node.exe 进程即可。

【注意】
  - 需要本机已安装并登录「紫鸟浏览器」客户端
  - 配置（webhook/Secret）只存在本包 config/ 目录，不会外传
  - 本工具只发提醒，不会自动绕过验证码（需你本人拖动）
"""


def main():
    for p in (NODE_SRC, ZINIAO_SRC, SRC / "server.mjs"):
        if not p.exists():
            print(f"ERROR: missing dependency: {p}")
            sys.exit(1)

    staging = ROOT / ".local" / "captcha-alert-pkg" / PKG_NAME
    if staging.exists():
        import shutil
        shutil.rmtree(staging)
    (staging / "bin").mkdir(parents=True)
    (staging / "config").mkdir(parents=True)

    import shutil
    shutil.copy2(SRC / "server.mjs", staging / "server.mjs")
    shutil.copy2(NODE_SRC, staging / "bin" / "node.exe")
    shutil.copy2(ZINIAO_SRC, staging / "bin" / "ziniao-cli.exe")
    (staging / "启动验证码提醒.bat").write_text(BAT, encoding="utf-8-sig")
    (staging / "使用说明.txt").write_text(README, encoding="utf-8")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    if OUT.exists():
        OUT.unlink()
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for f in staging.rglob("*"):
            if f.is_file():
                z.write(f, f.relative_to(staging.parent))

    size_mb = OUT.stat().st_size / 1024 / 1024
    print(f"OK: {OUT} ({size_mb:.1f} MB)")
    print("Contents:")
    with zipfile.ZipFile(OUT) as z:
        for n in z.namelist():
            print("  -", n)


if __name__ == "__main__":
    main()
