# 管网巡检分段资料核验台

离线核对虚构巡检资料。项目所做的判定只用于复查材料覆盖情况，输入不连接现场设备。里程和分钟用非负整数，所有范围左闭右开。

## 文件与留档

`npm test` 执行测试，`npm run build` 生成编译产物，`npm run acceptance` 演示迟到见证与已签报告回读，`npm run handoff-acceptance` 演示合作方许可交接与内部复查。运行 `npm run survey-stream -- help` 查看选项。

- 测试范围文件列出管段、复查区域、设备的有效检定时间和观察员的授权范围。一个观察组无论几人提交，同一处只算一个独立见证。
- 来源清单列渠道名及相对路径。只读该清单目录下的相应文件。
- 观察文件列实际采样编号、管段区间、观察及送达时刻。观察范围须落在实际记录之内。
- `preview` 读取本期截止，`issue` 保存报告及摘要，`verify` 用原输入复验。报告不会用最新覆盖结论替换历史档。
- `evidence` 回读采样字节，`compare` 对照两期空间覆盖和所用凭据，`summary` 汇总待复查范围。
- `dossier` 汇编指定且足证的区域； `followup` 计算可安排的复查范围； `spot-check` 匹配报告与单独的现场核对记载。三类凭据可以分别签出并复验。
- `handoff` 把已签审计中“图像与测量交叉足证”的覆盖片与协调员的观看许可取交集，产出可交给合作方的公开区域；落在生效许可之外的跨材料覆盖片全部列入 `internal`，供内部复查员经 `internal-review` 取回原始测量与独立图像。许可中传输未完成（`transfer: "incomplete"` 或送达分钟晚于截止）的条目只登记状态，不扩大公开范围。`issue-handoff`/`verify-handoff` 签出并复验交接包；`handoff-evidence` 结合审计与许可做服务端回读，`handoff-read` 只凭交接包与来源清单回读。换一份未被该许可片凭据指向的测量会以 `replaced_sample` 拒绝；由公开材料跳向许可外原片会以 `unauthorized_original` 拒绝，两种诊断互不相同。命令别名 `release`/`grant`、`issue-release`/`issue-grant`、`verify-release`/`verify-grant`、`public-read` 同样可用。

## 记录格式

字段以分号分隔。引号内允许分号、换行和 CR，双引号写成两个连续双引号。记录终止符为引号外的 LF 或 CRLF。最后一条缺少终止符时保留错误范围，无效字段不插入采样序列。

| 类型 | 公共字段后的专有字段 |
| --- | --- |
| B | 设备、管段 |
| S | 渠道、采样编号、里程起止、结果、说明 |
| E | 结束状态 |

类型之后依次为巡检段编号、序号、发生分钟、收到分钟。采样渠道为 `image` 或 `measurement`，结果为 `usable` 或 `obscured`。收齐并确认 `complete` 的段才参与覆盖判定，其它状态仍保留在相应的管段报告。覆盖一处所需的图像、测量和独立观察均需足证。原始字节位置跨行、跨编码字符依然指向同一来件。

合成文件示例见 `tests/fixtures.ts`，独立核对和后续计划的例子见 `tests/secondary.test.ts`，合作方交接的完整情景见 `tests/handoff.test.ts` 与 `tests/handoff-accept.ts`。

## 观看许可与公开交接

观看许可文件为 `survey-grant/1`：

| 字段 | 含义 |
| --- | --- |
| `audit` | 所依据已签审计的 sha256（`issue` 产物的 `checksum`） |
| `partner` / `coordinator` | 合作方与协调员名称 |
| `cutoff` | 交接截止分钟，不得早于审计截止 |
| `permissions[]` | 许可区间，每条含 `id`、`pipe`、`zone`、`from`、`to` |
| `permissions[].transfer` | `complete`（默认）或 `incomplete`；也接受 `pending`/`transferring`/`delivered` 等同义值与布尔值 |
| `permissions[].delivered` | 传输完成分钟；晚于 `cutoff` 的条目记为 `future_delivery`，不生效 |

只有状态为 `active` 的区间参与授权；区间必须完整落在 scope 的复查区域内，否则记 `unknown_zone`/`outside_zone`。`handoff` 输出 `survey-handoff/1`：`fulfilled` 按许可条目列出与其相交的足证覆盖片（`approved` 中每片带 `measurement`/`image` 的腿、采样编号、字节跨度与见证），`gaps` 列出触及但未足证的部分，`internal` 是全部覆盖片减去生效许可并集后的跨材料残段，`permissions`/`pending` 给出每条许可的传输状态，`stamps` 只含公开凭据用到的渠道戳。交接包信封为 `{ checksum, handoff }`，复验要求按原审计与原许可重现同一摘要。

回读请求为 `{ leg, item, from, to }`，窗口必须包含在某条 `approved` 片内且 `leg/item` 与该片该渠道的凭据一致；字节仍经来源清单的路径 confinement 与渠道哈希复验。内部复查包 `survey-internal-review/1` 对每个 `internal` 区域同时返回测量与图像的原始记录 base64，仅供内部复查员核查异常。
