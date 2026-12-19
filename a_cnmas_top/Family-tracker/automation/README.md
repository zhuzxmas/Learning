# OneDrive 14 天摘要（GitHub Action）

每 ~14 天自动读取**期间发表的生活博客与评论、贴吧新主题/新回复、旅行记录、AI 对话、日历记录、
Outlook 邮件与 cnmas.top 企业邮箱（收件箱 + 已发送）以及听完的播客（节目信息、时长、简介和我的评价）**，
交给 **DeepSeek** 汇总成一份中文 Markdown，写回 OneDrive **博客文件夹的
`summaries/`** 子文件夹。评论按发表时间独立纳入，不会重复原文章；旧博客在本期修改不会纳入；贴吧按活动时间筛选，旅行按实际旅行日期筛选。

AI 对话按每条消息的发表时间筛选，仅纳入窗口内新增且带时间戳的消息，并保留对话标题；
旧版无逐条时间戳的历史消息不会再次纳入。

个人 OneDrive 无法用 app-only，只能用委托授权 + refresh token。滚动的 refresh token
不再提交进仓库：首次由 `bootstrap.py` 输出 Fernet 密文，运行时通过
`ONEDRIVE_REFRESH_TOKEN_ENC` Secret 注入；轮换后用 `GH_PAT_SECRETS` PAT 调用 GitHub
Secrets API 写回同名 Secret（仓库已公开，日志只打印状态，不打印 token）。

---

## 文件

| 文件 | 说明 |
|---|---|
| `bootstrap.py` | **本地一次性**：登录拿首个 refresh token + 生成加密密钥和密文 |
| `onedrive_token.py` | 共享模块：读取/刷新 refresh token、读 Secret、把轮换值写回 Secret |
| `summarize.py` | 主脚本：认证+轮换 → 读近 14 天 → DeepSeek → 写回 `summaries/` |
| `requirements.txt` | 依赖：`requests`、`cryptography`、`pynacl` |
| `rt.enc` | **已废弃**：旧版加密文件，仅本地遗留工作副本兜底，不再提交 |
| `../../.github/workflows/summarize.yml` | 定时 + 手动触发的工作流 |

---

## 一、注册 Entra 应用（一次性）

1. Azure 门户 → **App registrations** → New registration。
2. **Supported account types** 选包含 **“Personal Microsoft accounts”** 的选项。
3. 注册后进入 **Authentication** → 打开 **Allow public client flows = Yes**。
4. **API permissions** → 加 delegated 权限 **Microsoft Graph → Files.ReadWrite.All**
   （`offline_access` 会由设备码流程自动带上）。
5. 记下 **Application (client) ID**。

## 二、本地拿首个 token（在**非公司网络**：家里 wifi / 手机热点）

```bash
cd spending-tracker/automation
pip install -r requirements.txt
python bootstrap.py <你的 client_id>
```

按提示打开链接、输入设备码、用**个人 Microsoft 账号**登录授权。成功后脚本会：
- 打印要配置的值（client id / `TOKEN_ENC_KEY` / `ONEDRIVE_REFRESH_TOKEN_ENC` 密文 /
  DeepSeek key），不再写任何 token 文件。

> 需要读取邮件时，授权会请求 `Mail.Read`（收件箱 + 已发送）。若密文是在加入
> `Mail.Read` 之前生成的，请**重新运行一次 `bootstrap.py`** 完成授权，并更新
> `ONEDRIVE_REFRESH_TOKEN_ENC`、`ONEDRIVE_REFRESH_TOKEN`、`TOKEN_ENC_KEY`。运行日志会打印 `Mailbox: ...`
> 及其别名，便于确认读取的是哪个邮箱。

> 公司电脑因 SSL 拦截可能登录失败，请用家庭网络或手机热点。

## 三、配置 GitHub 仓库

1. 新建/选一个仓库，把 **`spending-tracker/` 目录**和 **`.github/workflows/summarize.yml`**
   一起提交（保持本仓库现有的目录结构，即仓库根目录下有 `spending-tracker/` 和
   `.github/`）。**不要提交 `rt.enc` 或任何 token 文件。**
2. 仓库 **Settings → Secrets and variables → Actions** 加以下 Secret：

   | Secret | 值 |
   |---|---|
   | `ONEDRIVE_CLIENT_ID` | 你的 client id |
   | `TOKEN_ENC_KEY` | bootstrap 打印的 Fernet 密钥 |
   | `ONEDRIVE_REFRESH_TOKEN_ENC` | bootstrap 打印的 Fernet 密文（运行时使用） |
   | `GH_PAT_SECRETS` | 细粒度 PAT，仓库权限 `Secrets: Read and write`（轮换写回） |
   | `DEEPSEEK_API_KEY` | 你的 DeepSeek key |
   | `PODCAST_FOLDER_SHARE_URL` | 可选：播客文件夹分享链接；留空则用 `/Apps/PodcastTracker` |
   | `STOCK_MAIL_FROM` | cnmas.top 企业邮箱地址（同时也是 IMAP 登录名）|
   | `STOCK_MAIL_SMTP_PASSWORD` | 该企业邮箱的客户端专用密码（同时用于 IMAP 收信）|

   > 迁移完成后已删除明文 `ONEDRIVE_REFRESH_TOKEN` Secret；`bootstrap.py` 仍会打印它，
   > 只在新环境首次搭建时临时使用，不要长期保留。

   > cnmas.top 是腾讯企业邮箱（`imap.exmail.qq.com:993`），不走 Microsoft Graph；
   > 该企业邮箱的别名共用同一个邮箱，登录一次即可读取别名邮件。
   > Outlook 与 cnmas.top 域之间的自发自收邮件会按 `Message-ID` 折叠：
   > 只保留「发件」副本，并在运行报告里列出被合并邮件的标题。
   > 需在腾讯企业邮箱设置中开启 IMAP/客户端服务。可用 `CNMAS_IMAP_HOST` /
   > `CNMAS_IMAP_PORT` / `CNMAS_IMAP_USER` / `CNMAS_IMAP_PASSWORD` 覆盖默认值。

   > `TOKEN_ENC_KEY`、密文和明文 refresh token **绝不要**写进代码/仓库文件，只放 Secrets。

3. 工作流权限保持默认的 **Read repository contents** 即可：轮换通过 Secrets API
   写回 `ONEDRIVE_REFRESH_TOKEN_ENC`，不再需要向仓库 push 提交。
4. 仓库转公开后执行一次 **Rotate token key** 工作流（`.github/workflows/rotate-token-key.yml`，
   仅手动触发）：它用新 `TOKEN_ENC_KEY` 重新加密 token 并更新两个 Secret，
   使历史提交中的旧密文失效。日志只会打印成功/失败，不打印密钥。

## 四、验证

- **Actions** 标签 → 选 “OneDrive 14-day summary” → **Run workflow** 手动跑一次。
- 日志应显示找到的博客、贴吧、旅行、对话、日历、邮件和播客数量，调用 DeepSeek，并写回
  `summaries/summary-YYYY-MM-DD.md`。
- 去 OneDrive 博客文件夹的 `summaries/` 看是否生成了摘要 `.md`。
- 若 token 发生轮换，日志会出现
  `Rotated refresh token (ONEDRIVE_REFRESH_TOKEN_ENC Secret updated).`，仓库不会再多出提交。

之后由 `api.cnmas.top` Cloudflare Worker 在北京时间每个偶数 ISO 周的周六 06:00
发送 `biweekly-summary-event`，GitHub workflow 本身不再使用 `schedule`。Worker 固定传入
窗口结束时间；如果同日期总结已存在，定时任务会在调用 AI 前静默跳过。手工运行仍可覆盖
历史窗口。因间隔远小于 refresh token 的 90 天滑动有效期，token 不会过期。

自动生成的年度总结正文不会作为下一次 14 天总结的数据源；年度总结下由家人新写的评论
仍按评论发表时间作为独立内容纳入。

---

## 可选调整

- **看板范围**：环境变量 `SUMMARY_DAYS`（默认 14）。
- **模型**：在网页“定期总结 → 数据来源与范围”中编辑并保存；写入博客目录的
  `summary-settings.json`。未设置时默认 `deepseek-v4-flash`。环境变量
  `DEEPSEEK_MODEL` 仅作为显式覆盖。
- **邮件过滤**：同一面板可维护 `summary-settings.json` 的
  `emailExcludeSubjects`（主题关键词）与 `emailExcludeSenders`（发件人邮箱），
  与内置过滤（`筹码排行`、`选股详情`、`12306@rails.com.cn` 等）合并生效；
  主题按子串、发件人按邮箱精确匹配，均忽略大小写。运行日志会打印排除数量。
- **DeepSeek 分享链接**：邮件正文（含 HTML 链接）中出现
  `chat.deepseek.com/share/...` 等分享链接时会自动抓取分享页内容（优先解析
  `__NEXT_DATA__`/内嵌 JSON，回退到正文文本），附在邮件内容后一起总结；
  默认每封邮件最多 20 个、每次运行最多 100 个抓取（同一链接只抓一次），
  可用环境变量 `DEEPSEEK_SHARE_MAX_LINKS` / `DEEPSEEK_SHARE_MAX_FETCHES`
  调整；失败或超限时仍保留链接。
- **重跑历史窗口**：手动运行工作流时可填写 `summary_end_beijing`，格式
  `YYYY-MM-DD HH:MM`；输出会覆盖该北京时间日期对应的总结文件。
- **打印发送内容**：`LOG_PROMPT=1` 时会把发给 DeepSeek 的完整 prompt（含博客/对话原文）
  打印到 Action 日志，默认关闭。公开仓库慎用（日志任何人可见）。
- **运行统计**：每次运行会在 GitHub Actions 的 **Step Summary** 生成数据源统计表
  （扫描/命中、邮件收件/发件与排除数、播客、DeepSeek 分享抓取、语料字符数、输出文件），
  控制台也会逐项打印统计行。公开仓库默认只记录数量并隐藏邮箱别名；
  设置 `LOG_EMAIL_META=1` 才会显示邮箱别名、被排除邮件的主题/发件人和 DeepSeek 分享链接。
- **汇总重点**：改 `summarize.py` 里的 `SYSTEM_PROMPT`。
- **路径**：workflow 会用 `find` 自动定位仓库里任意位置的 `*automation*/summarize.py`，
  无需写死路径。例如本仓库实际布局为
  `a_cnmas_top/Family-tracker/automation/`，也能被自动找到。
   唯一要求：`.github/workflows/Personal_OneDrive_14days_summarize.yml` 必须放在**仓库根目录**的 `.github/` 下。

---

## 生活提醒（reminders_daily.py）

`reminders_daily.py` 每天北京时间 04:00 读取共享 extra 目录的
`reminders.json`，计算公历/农历的下一次日期，把当天需要提醒的项目发送到：

- **企业微信**：一条合并的 markdown；
- **邮件**：按收件人合并，一人一封摘要。

提醒由网页“更多 → 生活提醒”维护，每个提醒可单独设置邮件地址和企业微信开关。
已发送记录写入同目录的 `reminders-sent.json`，避免重复推送；不要手工编辑。
公历支持一次/每年/每月/每周/每 N 天/每 N 个月；农历支持一次/每年，闰月不存在时
回退到普通月。提前天数默认 7/1/0，可在页面勾选 30/7/3/1/0 或填写自定义天数。

企业微信摘要在每周六北京时间 04:00 固定包含“重要日期倒计时”，即使没有普通提醒或
`reminders.json` 尚不存在也会发送；其他日期仍正常处理普通提醒，但不发送该区块。该区块显示下一个节日本身日期（元旦、春节、
清明节、劳动节、端午节、中秋节、国庆节，不含调休）以及尚未到期的
`2027-04-30`、`2028-04-30`、`2029-04-30`，每次只显示仍生效的第一个固定日期。固定日期到期次日起停止通知；
全部到期后不再提醒，并在随后第一次周六企业微信提醒成功发送时，向 `STOCK_MAIL_TO`（股票邮件收件人）
发送一封一次性邮件，提醒维护者更新网页中的固定日期配置（发送成功记入 `reminders-sent.json`，失败则下周六重试）。
重要日期与普通企业微信提醒合并成一条，不进入邮件摘要，并按北京时间日期记录每日幂等键。

运行方式：

```bash
python automation/reminders_daily.py --dry-run
python automation/reminders_daily.py --today 2026-12-03 --dry-run
python automation/reminders_daily.py --test-email you@example.com
```

工作流：`.github/workflows/Reminder-Daily.yml`，与 `summarize` 共用
`onedrive-token` 并发组和 `ONEDRIVE_REFRESH_TOKEN_ENC` Secret。依赖 `lunardate`（见 `requirements.txt`）。

---

## 年度总结（annual_summary.py）

每年北京时间 1 月 10 日 20:00，Cloudflare Worker 通过同一个
`0 8,12,20 * * *` Cron Trigger 发出 `annual-summary-event`。工作流
`.github/workflows/Annual-Summary.yml` 汇总上一自然年，并发布一篇可编辑的
`YYYY 年度总结` 博客；如果文章已存在则默认跳过，避免覆盖手工修改。

报告读取支出、收入、股票、理财、Celine 存钱罐、旅行、播客、看病、体重和
血压记录，以及目标年度的双周总结。家庭收入以 `income-records.json` 为唯一口径，
同时显示含投资收益的税前总收入与税后总收入；股票投资收入、理财收益已经包含在收入
记录中，投资模块只分析收益和账户表现，不再次加到收入。报告保留年度关键指标表、
本年股票账户汇总表和本年旅行地点表；其余量化内容使用结构化项目符号、图表与图后说明，
避免重复的分类、产品、人员和逐笔事件表格。

支出与收入部分保留月度及分类同比图，并额外生成当年一级支出构成饼图、正净支出最大
的四个一级分类对应的二级支出构成饼图，以及按 `netAmount` 汇总的税后收入类型饼图。
饼图扇区使用编号，右侧图例显示名称、金额和占比；退款、股票亏损等负值不转换为绝对值，
而是在图中单独标注。金额绝对值达到 1 万元时显示为
`48.6万（486,200元）`，不足 1 万元时显示精确元，笔数、次数、百分比和健康指标不使用
万元格式。

生活记录只使用目标年度的双周总结和旅行事实：先完整分块提取四个季度材料，再生成
季度章节，最后只做排序、衔接、去重与润色。材料丰富时目标为 5,000–8,000 个中文字，
特别丰富时可到 10,000；材料不足时允许更短，不为字数重复或编造。双周总结不做同比。
播客会从单集标题、简介和个人评价中分词，输出高频词 Top 20 和中文词云（不使用固定
节目名作为语料）。股票已实现收益按每笔卖出、股息或旧版清仓列出并绘图，每 25 笔
拆分一张图，不再按月汇总；逐笔事件不再另列明细表。每幅保留图表之后都由程序根据统计
数据生成读图说明，包括峰值、主要分类、同比变化或口径，避免模型自行计算数值。

孩子不按姓名硬编码：完整体重/身高历史中只要曾有一次身高低于 90 cm，就自动纳入
孩子成长分析。报告会生成 PNG 图表并写入博客 `images/`，正文使用以下安全折叠语法，
页面默认收起：

```markdown
:::fold 支出与收入
这里可以包含说明、表格和图片。
:::
```

手动运行：

```bash
python automation/annual_summary.py --year 2026 --dry-run
python automation/annual_summary.py --year 2026 --force
```

年度工作流安装 `requirements-annual.txt`（额外包含 matplotlib、jieba 和 wordcloud）。授权、refresh token
轮换、DeepSeek 模型选择和 `onedrive-token` 并发组均复用现有总结任务。工作流会通过
企业微信机器人通知 `已发布`、`已跳过`、`试运行完成` 或 `失败`；发布/跳过通知直接链接
到对应的年度总结博客，未配置 `QY_Wechat_API_Key` 时自动跳过通知。
