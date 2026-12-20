# 米家（Xiaomi Home）连接器

PiBot Center 按需启动独立的 [miot-mcp](https://github.com/javen-yan/miot-mcp) 进程，使用其本地 stdio MCP 接口。无需部署 Home Assistant、给手机安装 Bot 或让手机常驻前台。扫码需要本人的米家 App；后续查询和控制由在线的 Center 经上游米家云服务完成，不是局域网离线控制。

## 管理员：运行环境安装、联网条件与许可

**运行环境安装与本人扫码授权相互独立。** 预装或自动获取 Python 运行环境仅准备本地依赖，不会登录小米账号、不会自动扫码，也不会开放任何设备。

### 许可与分发边界

`miot-mcp` 是第三方项目，不代表小米官方支持；PiBot 不内嵌这些 Python 项目的源码。`center-server/mijia/requirements.txt` 固定三个直接依赖版本：

- [miot-mcp 2.1.0](https://pypi.org/project/miot-mcp/2.1.0/)：[MIT](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/LICENSE) 许可。
- [mcp 1.30.0](https://pypi.org/project/mcp/1.30.0/)：MIT 许可（直接安装 `miot-mcp` 可能解析到不兼容的 `mcp` 2.x）。
- [mijiaAPI 5.0.0](https://pypi.org/project/mijiaAPI/5.0.0/)：包元数据声明 `GPL-3.0-or-later` 并附 GPLv3 文本（仓库保留 `licenses/GPL-3.0.txt`）。**GPL-3.0 本身不禁止商用**；但上游[项目说明](https://github.com/Do1e/mijia-api)另附「仅供学习交流、不得用于商业用途」声明，存在尚未由上游厘清的许可分歧。

**公开发行产物（GHCR 公开镜像与 GitHub Releases `.deb` 包）不随包打包或再分发上述 Python 包**，仅携带 PiBot 自身的依赖清单与独立环境安装脚本 `scripts/install-mijia.mjs`，由用户部署端按需从 PyPI 获取预编译 wheel。如用于商业场景或准备对外再分发包含 `INSTALL_MIJIA=true` 预装环境的镜像，请先向上游核实账号服务条款、许可与对应源码/分发义务。详见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

### 安装与部署路径

- **本地源码自建 Center 镜像（默认预装）**：在仓库根执行 `sh scripts/center-build.sh`，`Dockerfile` 默认 `ARG INSTALL_MIJIA=true`，构建期通过 `scripts/install-mijia.mjs` 将固定版本预编译 wheel（`--only-binary=:all:`）安装到只读 `/opt/pibot-mijia`，运行时以非 root `node` 用户执行，支持离线启动且无需新增端口、设备权限或密码环境变量。传入 `--build-arg INSTALL_MIJIA=false` 可跳过构建期预装（如同时禁用运行期自动获取，启动容器时附加 `-e PIBOT_MIJIA_INSTALL=false`）。
- **公开 GHCR 镜像（首次启动默认后台获取）**：公开镜像以 `INSTALL_MIJIA=false` 构建，不内置第三方 Python 包。容器首次启动时，若 `/opt/pibot-mijia/bin/python` 不存在，以非特权 `node` 身份在后台向私有 `/opt/pibot-mijia`（`0700`）安装固定版本预编译 wheel，**不阻塞主服务启动**、不写入 `/data` 数据卷。安装完成并通过离线模块导入校验后原子发布 `bin/python`；失败会自动清理半成品。联网恢复后重启容器自动重试，或在容器内执行 `node /app/scripts/install-mijia.mjs --target /opt/pibot-mijia`。如需关闭默认自动获取，在 `center.env` 或容器环境变量中设置 `PIBOT_MIJIA_INSTALL=false`（亦接受 `0`/`no`/`off`），或通过 `PIBOT_MIJIA_PYTHON` 指定受信任的自定义解释器绝对路径。
- **Ubuntu / Debian DEB 安装包（首次启动默认后台获取）**：`.deb` 包依赖系统 `python3` 与 `python3-venv`，不随包打包第三方 Python 依赖。`postinst` 不联网、不以 `root` 运行 `pip`，仅在 `/opt/pibot-mijia` 不存在时创建归属非特权 `pibot-center` 的私有目录（`0700`）及托管标记 `.pibot-managed`（不覆盖已有手动目录）。首次启动 `pibot-center.service` 时，由 `pibot-center` 用户在后台非阻塞安装到 `/opt/pibot-mijia`。退出或覆盖可在 `/etc/pibot-center/center.env` 设置 `PIBOT_MIJIA_INSTALL=false` 或 `PIBOT_MIJIA_PYTHON=<绝对路径>` 后执行 `sudo systemctl restart pibot-center`。安装失败可重启服务或执行 `sudo -u pibot-center /usr/lib/pibot-center/bin/node /usr/lib/pibot-center/scripts/install-mijia.mjs --target /opt/pibot-mijia` 重试。执行 `apt purge` 时仅在 `/opt/pibot-mijia` 存在非符号链接 `.pibot-managed` 标记时清理该目录，并始终保留手动环境与 `/var/lib/pibot-center`。
- **非容器源码运行（Linux / macOS / Windows）**：需要 **Python 3.10+（`<4.0`）** 且含 `venv` 与 `ensurepip`（Debian/Ubuntu 需安装 `python3-venv`）。从仓库根执行：

  ```sh
  node scripts/install-mijia.mjs
  ```

  脚本强制 `--only-binary=:all:`，默认安装到隔离目录 `<仓库根>/build/mijia-venv`（与 Center 静态回退查找路径一致，不读取工作目录）；也可用 `--target <目录>` 指定其他受信任目录，或自行创建独立虚拟环境后设置 `PIBOT_MIJIA_PYTHON` 指向该环境的 `bin/python`（Windows 为 `Scripts\python.exe`）绝对路径。显式 `PIBOT_MIJIA_PYTHON` 优先级最高且不回退，其次尊重 `PIBOT_MIJIA_INSTALL=false`，再依次探测 `/opt/pibot-mijia/bin/python` 与 `<仓库根>/build/mijia-venv`。不要装入 Center 其他服务的 Python 环境，也不要允许普通用户工具写入可执行目录。

### 联网条件与依赖锁定

- **依赖获取阶段**：公开镜像、DEB 首次启动自动安装或运行 `scripts/install-mijia.mjs` 需要通过 HTTPS 访问 PyPI（支持标准 `PIP_INDEX_URL` 或代理环境变量），仅拉取预编译 wheel（`--only-binary=:all:`，不执行源码编译）。已预装的本地自建镜像可在无外网环境下正常启动 Center 主服务。`requirements.txt` 固定三个直接版本，不是全量传递依赖哈希锁；需要严格可复现部署时，管理员应另外审核并锁定当前平台的完整依赖。
- **使用阶段**：运行账号需可执行该解释器、可写私有临时目录，并能通过 HTTPS 访问小米账号登录、米家云服务、`miot-spec.org` 物模型源及其必要跳转地址。不要将上游 MCP 暴露给网络或直接配给 Bot，否则不受 PiBot 共享范围约束。

## 用户：扫码、多家庭选择与撤销

1. 使用已授权的 Center 管理界面，进入 **连接器 → 米家**。界面会区分不同状态：首次启动后台安装中会提示等待就绪后刷新；未安装或已禁用自动获取时提示运行环境未就绪；解释器存在但启动/握手失败、或上游米家云服务暂时不可达也会分别给出对应提示。
2. 点击 **扫码关联**，用米家 App 扫码并在 App 内确认。二维码仅供本人使用，不要截图转发。保持页面打开等待结果；约两分钟内未完成可取消后重新扫码。取消、切换账号/中心或超时后，界面与服务端均会立即丢弃旧二维码并清理本地临时扫码文件，不保留旧二维码。授权给上游的是账号登录，不是小米侧的逐台设备令牌；扫码本身不开放任何设备。
3. **按家庭精确勾选并保存共享范围（支持多家庭）**：可在多个家庭中逐台勾选允许共享的设备并 **保存共享范围**，跨家庭合计最多 **256** 台；新增设备不会自动共享。
   - 共享给本人账号的家庭会随上游家庭列表一并显示（`miot-mcp` 未返回家庭所有者信息，无法单独区分自建家庭与共享家庭）。
   - 上游单独共享给本人账号的单台设备会归入共享设备分组，可按需显式勾选，同样按精确的 `(家庭, 设备)` 授权生效。
   - 升级时旧版单家庭授权会无损保留为精确对应范围；已保存多家庭授权时，旧版单家庭客户端的保存请求会被冲突拒绝，防止误覆盖其他家庭的设置。
   - 保存后本 Center 的普通 Bot 可操作所选设备，已单独授权相应范围的外部 MCP 客户端也可使用。名称、房间、型号及读数等工具结果可能交给模型服务商，请仅选择适合自动控制的设备。
4. 取消全选并保存可停止共享而保留关联。登录失效时按提示 **重新关联** 并重新确认共享范围。**撤销关联** 会立即清除 Center 保存的登录和共享范围并关闭上游会话，即使已卸载上游也可撤销；不撤回已发出的命令，不等同于注销小米账号的其他会话。如需彻底撤销账号侧登录，请同时在小米账号安全设置中核查已登录设备。

## 工具、安全限制与验证边界

- `pibot:mijia:read`：`mijia_homes_list`、`mijia_devices_list`、`mijia_device_status`。先查设备列表，再用返回的精确 `id` 作为 `deviceId`；同名设备需先核对家庭、房间和型号。状态中的 `controls` 给出当前设备可写且可读回的标准能力、真实数值范围或枚举选项；只读或不可控设备会标明只读原因，缺少的读数不是关闭或零值。
- `pibot:mijia:write`：`mijia_device_control` 每次只接受一个明确的设备、属性和目标值。开关 `power` 用布尔值，亮度、色温、目标温度、风速、模式和开合位置须符合设备实时报告的类型、数值范围 `[min, max, step]`（支持负值、浮点步长及高于 10000 的色温等设备真实范围）或枚举码；读和写权限互不替代。没有开放扫码、修改授权、场景、任意属性/动作、按名称模糊匹配或批量控制。
- **多通道、分路、虚拟设备与重复 ID 限制**：
  - 按明确协议标识或类型识别出的群组、场景和虚拟设备不提供选择（不再按设备名称或型号的普通子串误伤）。
  - 已拆分为多路分路的物理父设备不允许按整机选择或控制；对无法在发送控制前确证映射至唯一目标通道的分路，或未拆分但暴露多个电源通道的多键开关/插座，PiBot 不会允许模糊写入（保持不可选或可见只读并标明原因，防止误控物理父设备的其他通道）。
  - 同一设备 ID 若在云端多家庭或来源中重复出现导致目标不唯一，不会拖垮其他正常设备的目录展示，也不会因此扩大授权或执行歧义写入。
- **会话复用、核对与临时文件清理**：
  - Center 会在闲置时限内串行复用单一上游会话（上游适配器不支持单进程并发），但每次查询与控制仍重新获取实时目录，核对精确的 `(家庭, 设备)` 授权。写入绝不自动重试；在发出控制前若授权被撤销或缩减会立即中止。
  - 上游 `control_device` 会乐观填充状态，所以 PiBot 再单独读回，`verified: true` 只表示云端报告目标值一致，不保证物理动作完成。若结果未确认或连接中断，先在米家核实，不要自动重试。在线状态和设备分类均依赖上游，不能据此认定设备可安全操作。设备本身配置的联动仍可能生效。
  - 登录数据保存在 Center 加密的内部记录中。子进程使用独立临时 HOME，短时包含明文登录文件与扫码材料；Linux 优先 `/dev/shm`，其他环境使用系统临时目录。正常结束、取消、超时或关闭时会覆写并清理明文登录文件、备份与扫码材料（含 `qr.png` 与 `qr.html`）后再删除临时目录。异常断电或强制结束后，管理员应在停止 Center 后检查并清理本实例遗留的 `pibot-mijia-*` 临时目录，不要输出文件内容。不要把临时目录挂载为公共目录或纳入备份。
- 定向回归：`node --test web/test/mijia.test.mjs` 使用合成回执，不访问真实账号。上游接口参见 [工具实现](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/mcp_server/mcp_server.py) 和 [适配器](https://github.com/javen-yan/miot-mcp/blob/4ba9dcc51bd6f0e09fd8849b06a3aa2deab71fd9/adapter/mijia_adapter.py)。

**只读实测（2026-12-20）**：Windows 本机隔离 Center 使用独立 Python 3.11 虚拟环境及固定依赖。本人通过米家 App 扫码，在管理页选择家庭并保存一台在线设备。一个测试 Bot 只列出了所选设备，另一个读到了同一设备的状态。未发送控制命令，未验证物理动作、读数时效、多设备共享或其他账号与地区的兼容性。
