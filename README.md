# Lworkstation 经营管理工作台

面向运营人员的 Windows 中文桌面软件。用同一份月度账本汇总多家店铺的销售，核对 ERP 采购成本、仓储、代发和扣款，导出可追溯的 Excel 利润表。业务数据保存在本机。

**[下载 Windows x64 稳定版](https://github.com/love70805/lworkstation/releases/latest)** · **[2.7.1 使用指南](docs/USER_GUIDE.md)** · [版本记录](docs/RELEASE_STATUS.md) · [开发指南](docs/DEVELOPMENT_WORKSPACE.md)

首次使用请下载发布页中以 `.exe` 结尾的安装包。已经安装稳定版的用户可点窗口左上角的版本号，选择「检查更新」。[换机或从独立 Beta 转入稳定版](docs/USER_GUIDE.md#备份与换机)前，请先导出本机备份。

![工作区首页列出 11 月待补扣款的 680 店，顶部显示全部店铺的暂计利润](docs/images/2.7.0/home.png)

*图中使用模拟账本。11 月 6 家店的利润贡献为 ¥32,550.50。5 家店已登记扣款 ¥604.59，暂计利润为 ¥31,945.91。点「补录扣款」即可核对剩下的 680 店。*

## 完成一次月度对账

| 步骤 | 从哪里开始 | 核对什么 |
| --- | --- | --- |
| 1. [导入台账](docs/USER_GUIDE.md#导入销售台账) | 月度账本 → 新建或导入账本 | 确认月份、店铺和货号。对比「本次写入」与「导入后全月」，检查会被替换或移除的分组。 |
| 2. [获取正式成本](docs/USER_GUIDE.md#获取和核对成本) | 软件顶部登录 ERP → 利润核算 | 按当前筛选采集成本，用「只看缺成本」定位缺项，查看采购凭证或补录真实单件成本。 |
| 3. [核对整月利润](docs/USER_GUIDE.md#核对整月利润) | 利润核算 → 顶部的代发、代采或扣款按钮 | 核对仓储费率、代发件数、店铺代采和各店扣款。区分整月合计和筛选后的商品小计。 |
| 4. [导出与留档](docs/USER_GUIDE.md#导出和下载原件) | 利润核算 → 导出未扣款报告或导出利润表 | 月度报告包含本月全部店铺。调整后可重新导出，在「导出记录」下载各次原件。 |

商品资料可以稍后补齐。导入时，身份明确的新 SKU 自动建立预存草稿。销售台账提供收入，正式核算使用账本实际采用的单件成本。1688 报价仅供选品参考。

## 2.7.1 常用入口

- **[月末对账](docs/USER_GUIDE.md#代发代采与扣款)**　从首页「待处理账本」进入待处理月份，或在「当前待办」直接补录未登记店铺。导出前可查看整月店铺数、报告金额和未计入的扣款。
- **[工作区首页](docs/USER_GUIDE.md#首页趋势与店铺对账)**　切换总览月份，点销售额或利润进入对应账本或利润明细。点「商品利润率」上下对照利润率折线与商品利润柱图。点「最高」或「最低」定位日期，查看与前一日和上月同日的差值。
- **[趋势分析](docs/USER_GUIDE.md#趋势分析)**　按上月同期、整月或自定义日期范围查利润变动。在「商品追踪」选「全部异常」，按利润率降幅找出需要核对的款。打开「趋势图表」按档案名称、规格、SKC 或 SKU 看整款走势。
- **[月度账本](docs/USER_GUIDE.md#跨月对比与台账原件)**　在「卡片」和「对比表」间切换，搜索月份或勾选「只看待处理」，从「台账来源」找回导入原件。
- **[利润核算](docs/USER_GUIDE.md#核对整月利润)**　对照整月合计和当前筛选的商品小计，再展开店铺和 SKC 分组核对 SKU 明细。长表保留表头，分组可跳页。
- **[商品资料](docs/USER_GUIDE.md#商品资料与预存区)**　按缺项筛选预存草稿，点「补取 ERP 档案」补齐资料。无原售价的代采记录可按货款和件数算出结算单价，同一时间有多个单价时可在规格行确认。
- **[系统与备份](docs/USER_GUIDE.md#备份与换机)**　查看上次备份的时间与大小，分块保存和校验单个 JSON 文件。还可预览恢复范围、检查 ERP 连接或导出排错日志。

## 本月利润变在哪里

在下图的模拟账本中，利润比上月少了 **¥3,479.44**。点「20 店」可以找出拖累最大的商品。点「平均售价」可以看哪些规格的售价变化影响了利润。要查某一款，打开[商品追踪](docs/USER_GUIDE.md#查一款商品本月表现)，搜索商品名、规格、SKC 或 SKU。

![趋势分析示例，显示利润变化、各项因素、六家店铺和商品影响](docs/images/2.6.4/movement.png)

## 本地开发

在 Windows 上使用 Node.js 和 pnpm。版本与验证步骤见 [CI 配置](.github/workflows/quality.yml)。在仓库根目录运行以下命令启动开发版。

```powershell
pnpm --dir frontend install --frozen-lockfile
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop dev
```

<details>
<summary>测试、构建与桌面候选验证</summary>

前端与桌面端的常用检查可分别执行。

```powershell
pnpm --dir frontend test
pnpm --dir frontend build
pnpm --dir desktop verify
```

准备桌面候选时，按[发布方法](docs/DEVELOPMENT_WORKSPACE.md#软件发布)核对目标版本、变更说明和更新通道。

```powershell
pnpm --dir desktop release:build
pnpm --dir desktop smoke:packaged
pnpm --dir desktop release:organize
pnpm --dir desktop release:check
```

</details>

| 目录 | 用途 |
| --- | --- |
| [frontend](frontend/) | 工作台界面、业务规则、本机数据库和测试 |
| [desktop](desktop/) | Electron 桌面端、本机收件服务和版本更新 |
| [integrations](integrations/) | ERP 助手与共享契约 |
| [tools](tools/) | 契约检查、采集回归和构建工具 |
| [docs](docs/) | 使用指南、开发说明和历史记录 |
| [releases](releases/README.md) | 候选登记和安装包校验信息 |

请勿提交业务表格、数据库、备份、排错日志或登录凭据。报告问题前请移除截图中的业务信息。

[项目约束](AGENTS.md) · [任务看板](docs/CODEX_TASK_BOARD.md) · [开发历史](docs/DEVELOPMENT_HISTORY.md) · [跨电脑续接](docs/CODEX_RESTART_GUIDE.md) · [贡献说明](CONTRIBUTING.md) · [安全报告](SECURITY.md)

源码采用 [Apache License 2.0](LICENSE)。品牌使用与修改版分发见[商标说明](TRADEMARKS.md)。
