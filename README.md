# 验证码提醒器（captcha-alert-reminder）

给 TikTok 跨境电商运营用的**独立小工具**：批量改优惠券时，如果店铺卡在人机验证（滑块），自动发钉钉提醒，人手动拖一下，程序自动继续。

## 它解决什么问题

改价任务跑到一半弹滑块验证，人不知道就一直卡着、白等十几分钟。这个工具自动发现"卡住了"并提醒你，但不自动绕过验证（合规、账号安全）。

## 特点

- **只盯正在改价的店铺**，没有改价任务时一家店都不碰，不会打开无关店铺
- **不依赖 WorkBuddy**：自带 Node 运行环境和紫鸟 CLI，拷到任何 Windows 电脑都能跑
- **钉钉群机器人提醒**：消息醒目，可 @所有人（也支持私聊）
- **配置只在本地**：webhook / 加签 Secret 存在本机，不上传、不外传

## 快速开始（推荐）

1. 到 [Releases](https://github.com/Eacheny/captcha-alert-reminder/releases) 下载最新的 `captcha-alert.zip`
2. 解压到一个文件夹
3. 双击 `启动验证码提醒.bat`，会自动打开设置网页 `http://127.0.0.1:8894/`
4. 在网页上（监控店铺可直接填编号如 BS0987、YS0588，工具自动识别数字ID）：
   - 打开主开关
   - 发送方式选「群机器人」，填 webhook 地址（和加签 Secret）
   - 在「监控店铺ID」填要盯的店铺 ID（逗号分隔，多个）
   - 点「发送测试提醒」，群里收到即成功

前提：本机已安装并登录紫鸟浏览器客户端。

## 获取钉钉群机器人 webhook

钉钉群 → 设置 → 智能群助手 → 添加机器人 → 自定义 → 复制 webhook 地址。如果机器人开了加签，把 Secret 一起填到网页。

## 从源码重新打包

`build-captcha-alert-package.py` 依赖以下本地路径（在完整项目环境中运行）：

- `runtime/node/node.exe`（Node 运行时）
- WorkBuddy 安装目录下的 `ziniao-cli.exe`

在完整项目里运行 `python scripts/build-captcha-alert-package.py`，产出 `outputs/captcha-alert.zip`。

## 文件说明

- `server.mjs` —— 提醒器服务（自带 `bin/` 目录时自动进入独立包模式）
- `启动验证码提醒.cmd` —— 项目内使用的启动器
- `build-captcha-alert-package.py` —— 打包脚本

## 注意

- 本工具只发提醒，不会自动绕过验证码，需要你本人拖动
- 停止工具：在任务管理器结束 `node.exe` 进程
