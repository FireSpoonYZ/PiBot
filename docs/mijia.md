# 米家（Xiaomi Home）连接器

PiBot Center 按需启动独立的 [miot-mcp](https://github.com/javen-yan/miot-mcp) 进程，使用其本地 stdio MCP 接口。无需部署 Home Assistant、给手机安装 Bot 或让手机常驻前台。扫码需要本人的米家 App；后续查询和控制由在线的 Center 经上游米家云服务完成，不是局域网离线控制。

## 管理员：先核对许可，再选择是否安装

**默认不安装，也不会在扫码时自动下载。** `miot-mcp` 是第三方项目，不代表小米官方支持。核对版本为 [miot-mcp 2.1.0](https://pypi.org/project/miot-mcp/2.1.0/)（[MIT](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/LICENSE)）。其依赖 [mijiaAPI 5.0.0](https://pypi.org/project/mijiaAPI/5.0.0/) 标注 `GPL-3.0-or-later`，同时[项目说明](https://github.com/Do1e/mijia-api)声明仅供学习交流、不得商用。请先核对账号服务条款、许可和用途；如用于商业场景或准备分发包含该组件的镜像，请先向上游厘清授权和分发义务。未确认时不要启用或分发。PiBot 不内嵌这两个项目的源码。

- **自行构建 Center 镜像**：在仓库根执行 `sh scripts/center-build.sh --build-arg INSTALL_MIJIA=true`，使用生成的 `pibot-center:local` 镜像按原方式部署并保留原数据卷与加密密钥。构建阶段安装到专用 `/opt/pibot-mijia`，运行时仍用非 root 用户，无需新增监听端口、设备权限或密码环境变量。
- **不使用容器**：用独立 Python 3.11 虚拟环境，不能装入 Center 其他服务的 Python 环境。下面以 Linux 为例，从仓库根执行；将最后一行环境变量配置到启动 Center 的服务中，再按原方式重启 Center。Windows 请指定对应 venv 的 `Scripts\python.exe` 绝对路径。

  ```sh
  python3.11 -m venv "$HOME/.venvs/pibot-mijia"
  "$HOME/.venvs/pibot-mijia/bin/python" -m pip install -r center-server/mijia/requirements.txt
  export PIBOT_MIJIA_PYTHON="$HOME/.venvs/pibot-mijia/bin/python"
  ```

  使用受信任的解释器和可执行目录，禁止用户工具写入。`requirements.txt` 固定三个直接版本，其中 Python `mcp` 固定在 `1.30.0`；直接安装 `miot-mcp` 可能解析到不兼容的 `mcp` 2.x。该文件不是全量传递依赖哈希锁。需要可复现部署时，管理员应另外审核并锁定当前平台的完整依赖。

运行账号需可执行该解释器、可写私有临时目录、能通过 HTTPS 访问小米账号登录和米家云服务、`miot-spec.org` 物模型源及其必要跳转地址。不要将上游 MCP 暴露给网络或直接配给 Bot，否则不受 PiBot 共享范围约束。

## 用户：扫码、选择设备和撤销

1. 使用已授权的 Center 管理界面，进入 **连接器 → 米家**。若显示不可用，请先确认管理员按上文安装、网络可用，刷新后再试。
2. 点击 **扫码关联**，用米家 App 扫码并在 App 内确认。二维码仅供本人使用，不要截图转发。保持页面打开等待结果；约两分钟内未完成可取消后重新扫码。授权给上游的是账号登录，不是小米侧的逐台设备令牌。
3. 选择**一个家庭**，逐台勾选并 **保存共享范围**，最多 256 台。扫码本身不开放任何设备，新增设备也不会自动共享。保存后本 Center 的普通 Bot 可以直接操作所选设备，已单独授权相应范围的外部 MCP 客户端也可使用。名称、房间、型号及读数等工具结果可能交给模型服务商，请仅选择适合自动控制的设备。
4. 取消全选并保存可停止共享而保留关联。选择另一家庭要重新勾选。登录失效时按提示 **重新关联**，重新选择范围。**撤销关联** 清除 Center 保存的登录和共享范围，即使已卸载上游也可撤销；不撤回已发出的命令，不等同于注销小米账号的其他会话。如需彻底撤销账号侧登录，请同时在小米账号安全设置中核查已登录设备。

## 工具与验证边界

- `pibot:mijia:read`：`mijia_homes_list`、`mijia_devices_list`、`mijia_device_status`。先查设备列表，再用返回的精确 `id` 作为 `deviceId`；同名设备需先确认房间和型号。状态中的 `controls` 给出可写且可读回的标准能力、数值范围或选项。缺少的状态不是关闭或零值。
- `pibot:mijia:write`：`mijia_device_control` 每次只接受一个明确的设备、属性和目标值。开关 `power` 用布尔值，亮度、色温、目标温度、风速、模式和开合位置须使用设备报告的数值范围或枚举码；读和写权限互不替代。没有开放扫码、修改授权、场景、任意属性/动作、按名称模糊匹配或批量控制。无明确家庭、识别出的群组/虚拟设备及分路和对应父设备不提供选择。
- 每次调用重新获取目录，核对授权的设备仍在该家庭。上游 `control_device` 会乐观填充状态，所以 PiBot 再单独读回，`verified: true` 只表示云端报告目标值一致，不保证物理动作完成。若结果未确认或连接中断，先在米家核实，不要自动重试。在线状态和设备分类均依赖上游，不能据此认定设备可安全操作。设备本身配置的联动仍可能生效。
- 登录数据保存在 Center 加密的内部记录中。子进程使用独立临时 HOME，短时包含明文登录文件与扫码材料；Linux 优先 `/dev/shm`，其他环境使用系统临时目录。正常结束、取消、超时或关闭时清理。异常断电或强制结束后，管理员应在停止 Center 后检查并清理本实例遗留的 `pibot-mijia-*` 临时目录，不要输出文件内容。不要把临时目录挂载为公共目录或纳入备份。
- 定向回归：`node --test web/test/mijia.test.mjs` 使用合成回执，不访问真实账号。上游接口参见 [工具实现](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/mcp_server/mcp_server.py) 和 [适配器](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/adapter/mijia_adapter.py)。

**只读实测（2026-12-20）**：Windows 本机隔离 Center 使用上述 Python 3.11 环境及固定依赖。本人通过米家 App 扫码，在管理页选择家庭并保存一台在线设备。一个测试 Bot 只列出了所选设备，另一个读到了同一设备的状态。未发送控制命令，未验证物理动作、读数时效、多设备共享或其他账号与地区的兼容性。
