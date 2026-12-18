# 栖见 Hotel Leads

面向酒店线索发现与跟进的本地优先桌面工具：把分散的公开信息（OpenStreetMap、新闻资讯、本地名单文件）整理成可去重、可跟进、可导出的酒店线索库。

> 技术栈：Electron 41 + Fastify 5 + SQLite（或 PostgreSQL）+ Vue 3 / Element Plus。

## 功能一览

- **本地线索库**：SQLite 单文件存储（可选 `DATABASE_URL` 切 PostgreSQL），增量入库、按 URL 去重、稳定 `leadId`。
- **公开来源采集**：
  - 新闻资讯：按城市 / 关键词检索公开新闻，识别“新开业 / 开业 / 试营业 / 装修 / 招聘”等阶段信号；
  - OpenStreetMap：通过 Overpass API 按地域或自定义 bbox 获取酒店类 POI；
  - 本地导入：CSV / JSON / JSONL 名单与详情文件，可离线使用。
- **开业阶段判断**：根据线索名称、描述与观察记录推断“待核实 / 新开业候选 / 装修中 / 已开业”等阶段，并保留判断依据。
- **增量与观察记录**：每轮采集记录新增 / 复核 / 变更，支持首轮 `--baseline` 基线模式。
- **城市轮换**：按城市队列自动切换采集地域，状态持久化，重启可续。
- **电话补全**：本地同名合并 + 可选地图服务（高德 / 百度 / Nominatim）回查联系方式。
- **跟进管理**：联系阶段、备注、筛选、统计。
- **导出**：CSV + XLSX（带列宽、筛选与格式化）。
- **定时监控**：前台循环 / 后台守护进程，支持 webhook 通知。
- **桌面界面**：线索总览、采集中心（含轮换与实时日志）、系统设置；同一套能力也可通过 CLI 使用。

## 目录结构

```
desktop/            Electron 主进程、本地服务、界面与测试
src/leads-cli.mjs   命令行入口（collect / enrich / monitor / ingest / export …）
src/leads/          线索核心：store、areas、rotation、enrich、export、import、notify …
src/leads/sources/  采集适配器：news、osm、amap（地址解析辅助）、http 公共工具
config/             省市区域数据、示例配置
示例数据/           虚构的导入示例（CSV / JSONL）
db/                 PostgreSQL 表结构
```

## 快速开始

要求 Node.js ≥ 20（Windows 为桌面端主要目标平台）。

```bash
npm install
npm start        # 启动 Electron 桌面端
npm test         # 运行冒烟测试（本地库、导入、去重、导出、轮换等）
npm run dist     # 打包 Windows NSIS 安装包（输出到 release/）
```

桌面端数据保存在 Electron `userData` 目录下的 `data/`（Windows 为 `%APPDATA%\栖见Hotel Leads\data`）。在界面右上角「导入名单」可直接导入示例或自己的 CSV / JSON / JSONL。

## 命令行用法

```bash
# 交互菜单
node src/leads-cli.mjs menu

# 初始化库并导入本地名单（首轮可加 --baseline）
node src/leads-cli.mjs collect --source import --file "示例数据/线索示例.csv" --baseline

# 按省市采集公开来源：新闻 + OpenStreetMap
node src/leads-cli.mjs collect --source news,osm --province 河南 --city 郑州

# 回查缺少电话的线索
node src/leads-cli.mjs enrich --provider source,nominatim --limit 20

# 查看 / 导出 / 统计
node src/leads-cli.mjs list
node src/leads-cli.mjs export --out data/exports
node src/leads-cli.mjs stats

# 定时监控与城市轮换（详细选项见 --help）
node src/leads-cli.mjs monitor --source news,osm --every 60 --cycles 0
node src/leads-cli.mjs monitor --start --rotate --rotate-cities "河南:郑州,四川:成都"
```

通用选项：`--data-dir <目录>` 指定数据目录；`--json` 输出结构化结果；`--config` 相关见下节。

## 数据来源与扩展

- `news`：基于公开检索/RSS 源的关键词新闻采集，按标题与正文识别酒店与开业信号。
- `osm`：Overpass API 查询 `tourism=hotel` 等标签；可按省市或自定义 `--bbox "south,west,north,east"`。
- `import`：CSV / JSON / JSONL。字段支持中英文别名（如 酒店名称/name、地址/address、电话/phone、来源/source）。
- 采集适配器位于 `src/leads/sources/`：导出返回 observation 数组的函数后，在 `src/leads-cli.mjs` 的 `resolveSources` 与采集分支中注册即可扩展新的公开数据源。

采集时请遵守目标站点的公开数据政策与使用条款，控制请求频率，不要用于批量抓取受限内容或登录态数据。

## 配置

CLI 读取 `config/leads.json`（从 `config/leads.example.json` 复制一份，或用 CLI `config` 向导生成）；桌面端「系统设置」写入桌面数据目录下的 `leads.json`。字段包括：

| 配置项 | 说明 |
| --- | --- |
| `defaultProvince` / `defaultCity` | 默认采集地域 |
| `amapKey` / `baiduAk` | 可选，`enrich` 回查电话时使用 |
| `webhookUrl` | 可选，新线索通知地址 |
| `rotation` | 城市轮换：城市列表、省份、停留时长等 |

环境变量：`QJ_CONFIG`（CLI 配置文件路径）、`AMAP_KEY`、`BAIDU_AK`、`DATABASE_URL`、`LEADS_WEBHOOK_URL`、`LEADS_NO_DIALOG=1`（无人值守时禁用配置弹窗）；数据目录用 `--data-dir` 指定。

## 数据与隐私

- 全部数据保存在本地：Electron 用 `%APPDATA%\栖见Hotel Leads\data`，CLI 默认 `./data`。
- 仓库不包含任何真实线索、电话、Cookie 或 API Key；`示例数据/` 为虚构样例。
- `config/leads.json`、`data/`、`release*/`、`node_modules/`、测试临时目录均已忽略。

## 关于“开业判断”

结果只是基于公开文本的**启发式候选**（新开业候选 / 装修中 / 待核实等），用于提示人工核对方向，不构成事实结论。请对线索信息做二次核实后再进行商务联系。

## 许可

[MIT](./LICENSE)
