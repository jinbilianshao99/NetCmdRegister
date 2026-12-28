# NetCmdRegister - 网络命令注册器


## 简介

**NetCmdRegister** 是一个基于 Electron 的 UDP / TCP 命令调试工具。嵌入式开发和测试人员可以把常用十六进制报文保存为具名命令，重复下发并检查回包。

## 1.6.0 更新

- 「协议模拟台 → UDP 实测」可以复用离线测试序列。先检查整组请求，确认目标后逐条发送、等待响应、记录耗时。离线联调仍然不发送网络数据。
- 「从模板生成请求」支持批量递增流水号并重算校验。可只检查帧结构、核对指定数据项或比对整帧。例如验证模式切换时选择「工作模式 → 远程」，温度和电压可正常波动。
- 可选择失败即停，筛选异常步骤，导出带原始收发字节、预期值、错误原因和耗时的 JSON 报告。
- [在本机跑通四步站控测试](PROTOCOL.md) · [开发和测试人员的使用场景分析](docs/USER-REVIEW-1.6.md)

## 1.5.0 更新

- 全新纯 CSS 界面设计与深浅双主题切换：顶部紧凑应用栏、清晰表单边框层次、深色日志终端色条高亮、命令数量徽章与十六进制内容实时校验提示。
- 移除 407 KB 运行时 Tailwind 编译脚本，消除启动阻塞与高频日志刷新时的全局 DOM 监听开销。
- 协议校验与路由加速：CRC16/MODBUS 与 CRC16/CCITT-FALSE 改用 256 项预计算查表，路由按请求帧长分桶索引，日志编解码复用 `TextDecoder` 并统一使用 `DocumentFragment` 批量更新 DOM。

## 1.4.0 更新

- 打开「协议模拟台 → 离线联调 → 载入站控示例 → 运行测试」，验证查询、切换工作模式、回读、不同站址状态隔离。无需连接设备。
- 在固定值或数据项旁点击「格式」，可直接输入温度等工程量、从下拉框选择枚举、按位勾选告警。原始 HEX 与工程量同步更新，无法精确编码的值会提示错误。
- UDP 自动应答支持按模板修改在线设备。离线联调与单帧解析同时展示字段含义和原始字节。
- [站控联调步骤及示例报文](PROTOCOL.md) · [遥测查询](examples/station-query.json) · [模式设置](examples/station-mode.json)

## 1.3.0 更新

- 在「协议模拟台 → UDP 自动应答」中启用电源联动示例，可以在线写入单台设备的值、恢复单个变量或重置全部状态。输入支持 HEX、大端及小端有符号或无符号整数。
- 如果对端在操作期间改写状态，旧快照提交会被拒绝。请先刷新快照，再核对并应用新值。
- 离线断言失败时显示第一个不一致的字节偏移。损坏的本地模板不再阻断其他模板加载。
- [在线操作示例](PROTOCOL.md) · [代码审查与验证记录](REVIEW-1.3.md)

## 1.2.0 更新

- 模拟设备能记住控制命令写入的状态。按设备地址隔离，同一台设备的查询、设置等多条规则通过变量名共享数据。
- 「协议模拟台 → 离线联调 → 载入电源联动示例 → 运行测试」可直接验证先查询、再开机、再查询及多设备隔离，不需要外部设备。
- 支持本地保存离线请求序列、逐条比对完整预期响应。在线 UDP 会话可查看及重置已写入的设备状态。
- 兼容普通命令和版本 1 模板。详情见 [设备状态与离线联调指南](PROTOCOL.md)。

## 协议模拟台

打开主界面「协议模拟台」，分别配置请求和响应。支持定长字段、自动长度、按字段或字节范围校验、请求字段回填、离线解析、UDP / TCP 主动发送和 UDP 自动应答。详见 [模拟台使用指南](PROTOCOL.md)。可直接导入 [状态查询模板](examples/status-xor.json) 或 [带序号与 CRC16 的模板](examples/sequence-crc16.json)。

## 联调示例

1. 在「添加/编辑」中填写命令名称和十六进制字节。请使用设备协议规定的查询报文。
2. 填写目标 IP、端口并选择 UDP 或 TCP。点击单条命令的「发送」，检查接收日志。UDP 设备原路回复时无需启动监听。设备主动向指定端口上报时，请在「UDP 主动上报监听」中启动该端口。该设置不会指定发送源端口。
3. 勾选命令，设置轮次间隔为 1000 毫秒、轮数为 10，点击「开始定时」。首轮立即执行，每轮重新读取勾选项，同轮相邻命令间等待 50 毫秒。轮次不会重叠，耗时超过间隔时下一轮顺延。0 轮表示持续发送。停止会取消后续发送，已提交的请求无法撤回。
4. 发现异常时点「暂停显示」，选择「仅接收」，在 HEX、ASCII 和 UTF-8 之间切换查看当前记录。点击「导出 JSON」保留筛选结果，再恢复显示。

### 如何读日志

- 发送成功表示本机套接字写入成功。设备是否执行成功需要按协议核对响应。TCP 按数据块记录，可能出现半帧、多帧或 UTF-8 字符跨块，分析时以原始字节为准。
- 保留最近 800 条记录。暂停会冻结当前视图和计数，后台继续收发并滚动覆盖旧记录。收发字节数从上次清空时累计，与筛选无关。清空会重置计数和暂停状态。
- 导出文件是 JSON 数组，包含序号 `id`、Unix 毫秒时间 `time` 和类型 `type`。收发数据带有 `protocol`、远端 `address` 和原始 `rawHex`。接收记录含本地 `localPort`，发送记录含命令 `name`。筛选和解码方式不会修改原始字节。分享前请检查敏感内容。

## 功能特性

  - **命令注册与管理**：轻松添加、编辑和删除带有自定义名称和内容的命令。
  - **UDP / TCP 命令发送**：一键发送已注册的命令到指定的目标 IP 和端口，协议可切换；TCP 连接按目标地址复用。
  - **本地 UDP 监听**：启动一个本地服务，监听指定端口的 UDP 响应，并将接收到的数据实时显示在日志中。
  - **多编码解码视图**：接收到的数据可在 HEX / ASCII / UTF-8 之间切换查看。
  - **命令搜索**：按名称或内容实时过滤命令列表。
  - **十六进制支持**：命令内容支持十六进制格式，发送前会校验格式合法性。
  - **批量与定时发送**：支持多选并发发送，以及可配置间隔的定时发送。
  - **导入导出**：支持 JSON 配置导入导出，兼容 NetAssist 的 .cfg 文件；导入时可选择合并或覆盖。
  - **日志记录**：详细记录所有命令发送、接收和应用状态信息；日志上限 800 条，自动滚动。
  - **持久化存储**：命令列表自动保存在本地，无需担心应用重启后数据丢失。
  - **安全加固**：所有页面文本做 HTML 转义防注入，IPC 调用校验来源。
  - **跨平台支持**：得益于 Electron，该应用可以在 Windows、macOS 和 Linux 上运行。

## 技术栈

  - **Electron**：构建跨平台桌面应用的核心框架。
  - **Node.js**：处理后台的 UDP / TCP 网络通信。
  - **HTML/CSS/JavaScript**：基于原生 CSS 变量设计系统构建轻量无编译依赖的响应式双主题界面。

## 安装与运行

请确保您的系统中已安装 [Node.js](https://nodejs.org/) 和 [npm](https://www.npmjs.com/)（或 [cnpm](https://www.google.com/search?q=https://npm.taobao.org/)）。

1.  **克隆仓库**

    ```bash
    git clone https://github.com/jinbilianshao99/NetCmdRegister.git
    cd NetCmdRegister
    ```

2.  **安装依赖**

    ```bash
    npm install
    # 或者使用 cnpm
    cnpm install
    ```

3.  **启动应用**

    ```bash
    npm start
    ```

## 屏幕截图

实测站控的模式切换时，勾选「仅看异常」可以定位到偏移 13 的工作模式，查看预期和实际值。

![UDP 实测及工作模式差异](docs/udp-trial.png)

站控遥测响应的组帧表。温度、电压、工作模式和状态字均可直接编辑。

![协议模拟台的工程量、枚举和状态位控件](docs/station-editor.png)

## 测试

```bash
npm run benchmark:log  # 模拟 250 个 32 字节 UDP 包的日志显示耗时（需要图形环境）
npm run test:electron  # 真实窗口和本机 UDP / TCP 回环（Linux 需要图形环境）
npm test          # 运行单元测试（Jest）
npm run lint      # 运行 ESLint 检查
```

Jest 覆盖协议编解码、模板与设备状态、日志处理和 UDP 实测。网络测试只在本机回环地址收发，使用系统分配的临时端口。

日志基准从主进程注入 250 个模拟接收事件，计时至渲染进程处理完消息后的第二次动画帧回调，包含 IPC 和界面刷新。对比 a40bc8f 时，将 benchmark-log.js 复制到旧版根目录并运行 `npx electron benchmark-log.js --legacy`，还原旧版每包两条 IPC。建议使用相同窗口大小和运行环境，交替运行五轮取中位数。该测试不衡量网络吞吐量或丢包率。

## 打包

```bash
npm run build:linux   # 打包 Linux（AppImage / deb / rpm）
npm run build:win     # 打包 Windows（NSIS 安装包，含 32/64 位）
```

> 注意：Electron 应用通常需要在目标平台上打包。Windows 安装包建议在 Windows 或 CI 上构建。

## 自动化发布

仓库已配置 GitHub Actions 工作流（`.github/workflows/release.yml`），推送 `v*` 格式的标签时会自动：

1. 运行语法检查、ESLint 与单元测试（任一失败即终止）
2. 在 Linux 上打包 AppImage / deb / rpm
3. 在 Windows 上打包 NSIS 安装包
4. 校验产物完整性（尺寸异常则失败）
5. 创建 GitHub Release 并上传全部产物

也可以到 Actions 页面手动触发（workflow_dispatch）。

```bash
tag="v$(node -p "require('./package.json').version")"
git tag "$tag"
git push origin "$tag"
```

## 项目结构

```
NetCmdRegister/
├── main.js                      # Electron 主进程：窗口管理、UDP/TCP 服务、文件 IO
├── protocol.js                  # 协议编译、组帧、校验和匹配
├── field-values.js              # 定点十进制换算和字段格式校验
├── field-editor.js              # 字段格式设置与共享输入控件
├── device-panel.js              # UDP 在线设备控制
├── trial-panel.js               # 序列生成、实测控制与报告
├── udp-trial.js                 # 逐条收发、超时、停止与统计
├── studio.js                    # 协议模拟台与模板管理
├── examples/                    # 可导入的协议模板
├── renderer.js                  # 渲染进程：UI 交互逻辑
├── preload.js                   # 预加载脚本：主进程与渲染进程的安全通信桥梁
├── utils.js                     # 纯函数工具库（浏览器 / Node 双环境）
├── electron-smoke.js            # Electron 本机回环集成测试
├── utils.test.js                # 单元测试
├── index.html                   # 应用程序的用户界面
├── styles.css                   # 自定义样式文件
├── eslint.config.js             # ESLint 配置
├── package.json                 # 项目配置和依赖管理
├── icons/                       # Linux 打包图标
├── .github/workflows/release.yml # 自动化打包与发布
└── README.md                    # 项目说明文件（当前文件）
```

## 贡献

欢迎提交 Issue 和 Pull Request！如果您有任何想法或建议，请随时提出。

## 许可证

本项目采用 [MIT License](https://www.google.com/search?q=LICENSE) 许可。