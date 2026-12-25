# Deploy (Cloudflare Pages — static Direct Upload)

The app is a **pure static SPA** — everything lives in `public/`
(`index.html`, `app.js`, `stock-realization.js`, `valuation.js`, `style.css`, `categories.js`, `msal-browser.min.js`).
There is no server-side code, so you can deploy by simply uploading a zip in the
Cloudflare dashboard. No GitHub repo, no Node/npm/wrangler needed.

---

## Step 0 — Set Client ID + folder share link FIRST

Open `public/app.js` and set:
```js
const CLIENT_ID = "YOUR-CLIENT-ID";
const FOLDER_SHARE_URL = "https://1drv.ms/f/...";  // EDIT share link of the
                                                   // Apps/SpendingTracker folder
```
To get the folder link: in OneDrive, right-click `Apps/SpendingTracker` →
**Share** → set **Can edit** → **Copy link**.

## Step 1 — Build the zip

```
powershell -NoProfile -ExecutionPolicy Bypass -File spending-tracker/tools/build_zip.ps1
```
This produces `spending-tracker/spending-tracker-public.zip` containing exactly
the static files:
```
app.js  stock-realization.js  valuation.js  categories.js  index.html  msal-browser.min.js  style.css
```
(You can also just skip the zip and drag the raw files from `public/` in Step 2.)

## Step 2 — Direct Upload to Cloudflare Pages

1. https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Pages**
   → **Upload assets** (Direct Upload).
2. Give the project a name, then upload `spending-tracker-public.zip`
   (or drag the files from `public/`).
3. **Deploy.** You get a URL like `https://<proj>.pages.dev`.

To update later: open the project → **Create deployment** → upload the new zip.

## Step 3 — Attach a.cnmas.top

1. If an OLD project still holds the domain, remove `a.cnmas.top` from it first
   (its **Custom domains** / **Domains & Routes**).
2. This project → **Custom domains** → **Set up a custom domain** →
   `a.cnmas.top` → **Activate**. DNS is created automatically (zone is in your
   account).

## Step 4 — Azure redirect URI + permissions

Azure app registration → **Authentication** → **SPA** redirect URIs: ensure
`https://a.cnmas.top` is listed (add the `*.pages.dev` URL too only if testing
there). **API permissions → Microsoft Graph → Delegated:** `User.Read`,
`Files.ReadWrite`, `Files.ReadWrite.All`.

## Step 5 — Verify

Open https://a.cnmas.top → **使用 Microsoft 登录** → add / view records. On the
very first load, if only a legacy `records.json` exists in the folder, the app
splits it automatically (`正在拆分历史数据…`), then the folder holds
`records-current.json` and `records-archive.json`.

---

## Note on wrangler.toml

`wrangler.toml` is left over from an earlier CLI/Worker layout and is IGNORED by
Direct Upload. It can be deleted; it has no effect on this static deployment.

## Stock email automation — Tencent enterprise mailbox

Stock detail emails and scheduled chip-ranking emails are sent by the repository
root scripts `send_stock_detail_mail.py` and `send_chip_ranking_mail.py` through
GitHub Actions (`stock-detail-mail.yml` and `finance-quarterly.yml`).

In GitHub → repository Settings → Secrets and variables → Actions, configure:

| Repository Secret | Value |
| --- | --- |
| `STOCK_MAIL_FROM` | Existing full sender address; also the SMTP login username |
| `STOCK_MAIL_TO` | Existing recipient address |
| `STOCK_MAIL_SMTP_PASSWORD` | Sender mailbox's client-specific password |

The sender display name defaults to **Nathan Zhu CN**. To override it, set the
optional repository **Variable** `STOCK_MAIL_FROM_NAME` (not a Secret), or the
same environment variable for local runs. This changes only the email's display
name; the SMTP login and sender address remain `STOCK_MAIL_FROM`.

Enable SMTP/client access in the Tencent enterprise mailbox settings. The default
connection is `smtp.exmail.qq.com:465`, using SSL with certificate verification
and a 30-second timeout. No new Python dependencies are required.

For local execution, supply the same values as environment variables. Optional
`STOCK_MAIL_SMTP_HOST` and `STOCK_MAIL_SMTP_PORT` environment variables override
the server and port (SSL only); GitHub workflows use the defaults. OneDrive HTTP
proxy configuration does not apply to SMTP. SMTP sends are not automatically
retried, to avoid duplicate delivery after an ambiguous connection failure.

The original personal OneDrive Secrets (`ONEDRIVE_CLIENT_ID`, `TOKEN_ENC_KEY`,
`ONEDRIVE_REFRESH_TOKEN_ENC`, `GH_PAT_SECRETS`) are still required for reading
stock data. The plaintext `ONEDRIVE_REFRESH_TOKEN` Secret was deleted after
migration. Enterprise
`CLIENT_ID`, `CLIENT_SECRET`, and `TENANT_ID` are no longer injected into these
mail steps, but other repository workflows still reference them.

After deploying the code and configuring the SMTP password, use the stock detail
page's “发送邮件” button to verify receipt at the existing recipient address.
Scheduled ranking delivery keeps its existing trigger and non-fatal failure behavior.

## Enterprise WeChat intelligent bot — `wallpaper`

The Cloudflare Worker (`tools/deepseek-worker.js`) exposes
`https://api.cnmas.top/wecom-bot` for an Enterprise WeChat **智能机器人 → API 模式**
callback. In a group chat, an authorized member sends:

```text
@机器人 wallpaper
```

The Worker verifies WeCom's encrypted callback, triggers the existing
`BingWallPaper.yml` GitHub Actions workflow through `repository_dispatch`
(`ms-power-automate-event`), and replies with the Actions link.

### 1. Deploy the Worker code first

Paste the latest `tools/deepseek-worker.js` into the `api.cnmas.top` Worker and
deploy it **before** saving the bot callback URL. WeCom verifies the URL
immediately when you click Save.

### 2. Add Worker secrets

In Cloudflare → the `api.cnmas.top` Worker → **Settings → Variables and Secrets**,
add encrypted secrets:

| Worker secret | Value |
| --- | --- |
| `WECOM_BOT_TOKEN` | Same Token as WeCom; use the random Token shown in WeCom or a 3–32 character letters/numbers string |
| `WECOM_BOT_AES_KEY` | Same EncodingAESKey as WeCom; exactly 43 characters (use WeCom's “随机获取”) |
| `WECOM_ALLOWED_USERIDS` | Optional comma-separated WeCom userids allowed to run commands |
| `WECOM_ALLOWED_CHATIDS` | Optional comma-separated group chatids allowed to run commands |
| `ALLOWED_EMAILS` | Required comma-separated Microsoft account addresses allowed to use AI chat / Podcast ingest (no longer hardcoded) |
| `STOCK_ADMIN_EMAIL` | Required address allowed to call `/send-stock-detail-email` (no longer hardcoded) |

At least one of `WECOM_ALLOWED_USERIDS` or `WECOM_ALLOWED_CHATIDS` must be set.
Setting only `WECOM_ALLOWED_CHATIDS` allows any member of those groups. Setting
`WECOM_ALLOWED_USERIDS` restricts commands to those users; add `WECOM_ALLOWED_CHATIDS`
too if the bot is in more than one group.

If your WeCom account is not the enterprise super administrator, the callback's
`userid` may be an encrypted ID instead of the plain userid. In that case copy the
ID printed by the bot's “未授权” reply into the allow-list.

### 3. Fill the three WeCom fields

In the intelligent bot's **API 设置**:

| Field | Value |
| --- | --- |
| `URL` | `https://api.cnmas.top/wecom-bot` |
| `Token` | Same value as Worker secret `WECOM_BOT_TOKEN` |
| `EncodingAESKey` | Same 43-character value as Worker secret `WECOM_BOT_AES_KEY` (click 随机获取 and copy it) |

Click **保存**. WeCom sends a `GET` verification request to the URL; the Worker
must return the decrypted `echostr` for the save to succeed.

### 4. Test

Add the bot to the target group, then send:

```text
@机器人 wallpaper
```

Expected reply: `已提交 Bing WallPaper action。` plus the Actions link. Confirm a
new `Bing WallPaper action` run appears in GitHub Actions with event type
`repository_dispatch`.

Available commands are deliberately allow-listed in `WECOM_COMMANDS`. Only
`wallpaper` is currently enabled; unsupported commands do not trigger any
workflow.

## Stock trade notifications — `QY_WECHAT_API_KEY`

After a stock trade is saved (add/edit/delete) and family income has been synced,
the SPA posts to `https://api.cnmas.top/notify-stock-trade`. The Worker sends a
markdown message to the Enterprise WeChat **group robot** webhook.

Worker secret:

| Worker secret | Value |
| --- | --- |
| `QY_WECHAT_API_KEY` | Same value as the GitHub Actions secret `QY_Wechat_API_Key` |

If that binding already exists in the `api.cnmas.top` Worker, no new secret is
needed. The notification is best-effort: a WeCom failure never blocks the trade
save. Sell notifications include the transaction's realized profit with
proceeds/cost basis; buys show “—”, and deletes show the reversed realized
amount. HK stocks also show the HK$ price, the exchange rate, and the CNY
amount. Redeploy `tools/deepseek-worker.js` after changing this route.

## Feishu mailbox → Enterprise WeChat notifications

Feishu Mail's “收信通知” event (`mail.user_mailbox.event.message_received_v1`) is
sent by a Feishu self-built app to `POST https://api.cnmas.top/feishu/mail-webhook`.
The Worker verifies the signature, decrypts the event, acknowledges immediately,
fetches the message (with the stored `user_access_token`), and posts a markdown
digest to the same Enterprise WeChat group robot (`QY_WECHAT_API_KEY`). Only a summary is sent:
mailbox, sender, subject, Beijing time, attachment count, and the first ~200
characters of the plain-text body. Mail sent to yourself is skipped.

### Feishu open platform

1. Create a self-built app at `open.feishu.cn/app`; note its App ID / App Secret.
2. Permissions: `mail:user_mailbox.message:readonly`,
   `mail:user_mailbox.message.address:read`, `mail:user_mailbox.message.body:read`,
   `mail:user_mailbox.message.subject:read`.
3. Events & callbacks → event configuration: subscription mode “send events to
   developer server”, request URL `https://api.cnmas.top/feishu/mail-webhook`,
   enable encryption and note the Verification Token and Encrypt Key.
4. Add the event `mail.user_mailbox.event.message_received_v1`.
5. Create and publish an app version; authorize the target mailbox in the mail
   data-permission settings.

### Worker secrets / bindings

| Name | Type | Value |
| --- | --- | --- |
| `FEISHU_APP_ID` | Variable | Self-built app App ID |
| `FEISHU_APP_SECRET` | Secret | Self-built app App Secret |
| `FEISHU_VERIFY_TOKEN` | Secret | Event Verification Token |
| `FEISHU_ENCRYPT_KEY` | Secret | Event Encrypt Key |
| `FEISHU_OAUTH_SECRET` | Secret (optional) | Protects `/feishu/oauth/start` (`?key=...`) |
| `FEISHU_MAIL_USER` | Secret (recommended) | Feishu mailbox / open_id allowed to authorize (comma-separated) |
| `FEISHU_MAIL_KV` | KV binding | KV namespace: ignore-sender mirror, OAuth state, user token |

Optional Variables: `FEISHU_MAIL_ADDRESS` (fallback mailbox id when the event
carries none) and `FEISHU_MAIL_SKIP_SELF=1` (skip mail you sent to yourself;
by default such mail is notified).

### One-time user authorization (user-identity subscription)

This event is subscribed as a **user** event (`user_access_token`). In the
Feishu console add `offline_access` (it returns `refresh_token`) and
`mail:event` (订阅邮箱相关事件 — without it Feishu does not push the mailbox
event to a user-identity subscriber), and add
`https://api.cnmas.top/feishu/oauth/callback` to 安全设置 → 重定向 URL. Publish a new
app version after adding permissions/events, then, after deploying the Worker,
open in a browser:

```
https://api.cnmas.top/feishu/oauth/start?key=<FEISHU_OAUTH_SECRET>
```

Approve the consent screen. The Worker exchanges the code for
`user_access_token` + `refresh_token`, stores them in `FEISHU_MAIL_KV`
(`feishu-user-token`, with the mailbox address from `user_info`), then calls
`POST /open-apis/mail/v1/user_mailboxes/me/event/subscribe` with
`{"event_type":1}` and verifies it through the matching `event/subscription`
API. The page must show “授权和邮箱事件订阅成功”. This business-domain
subscription is required in addition to the standard event configuration;
without it Feishu produces no event log or webhook POST. On later events the
Worker refreshes the access token when needed and
writes the rotated (single-use) `refresh_token` back to KV. If the refresh
token expires or is revoked, open the start URL again. A missing token still
sends a short “邮件详情获取失败” notice with a re-authorization hint.

The existing daily 04:00 Beijing Worker cron also runs a token keepalive. When
the short-lived access token has expired, it redeems the current single-use
refresh token and atomically stores the new access/refresh pair in KV. This
keeps authorization alive during long periods with no incoming mail. Feishu
may still require full user re-authorization after its maximum authorization
period (currently documented as up to 365 days).

The default mailbox id `me` covers the authorized user's mailbox (including
normal aliases). For unusual setups, set `FEISHU_MAIL_ADDRESSES` to explicit
comma-separated mailbox ids. Protected diagnostics are available at
`GET /feishu/mail/subscription-status?key=<FEISHU_OAUTH_SECRET>`; to retry the
special subscription without re-authorizing, send `POST` to
`/feishu/mail/subscribe?key=<FEISHU_OAUTH_SECRET>`.

User-identity event payloads may omit `mail_address`. The Worker then retrieves
the message through mailbox id `me` and uses the first address in the message's
`to` field for the notification display. `FEISHU_MAIL_ADDRESS` is therefore not
normally required.

### Ignore senders

The editable list lives in the shared OneDrive folder as
`feishu-mail-settings.json` (`{"version":1,"ignore_senders":[...]}`), managed
from **家庭支出 → 设置 → 飞书邮箱 → 企业微信通知**. Rules are full addresses
(`a@b.com`) or domain suffixes (`@example.com`). After saving to OneDrive the
SPA mirrors the list to the Worker via `POST /feishu-mail-settings`, which
stores it in the `FEISHU_MAIL_KV` namespace (`feishu-mail-settings` key). Nothing
is written to the public GitHub repository.

## Life reminder daily job — email + Enterprise WeChat

`automation/reminders_daily.py` reads `reminders.json` from the shared extra
folder and sends due items to:

- **Enterprise WeChat**: one combined markdown message per run.
- **Email**: one digest per recipient, using the addresses set on each reminder.

The Saturday important-date summary lists only the first fixed important date
still in effect (from 2027-04-30, 2028-04-30, 2029-04-30). After the last one
expires, the first successful Saturday WeCom summary sends a one-time email to
`STOCK_MAIL_TO` asking the maintainer to update the fixed dates; an unset
`STOCK_MAIL_TO` only logs a warning.

Workflow: `.github/workflows/Reminder-Daily.yml`, dispatched by the Worker at
UTC 20:00 = **04:00 Beijing**. It shares the `onedrive-token` concurrency group
with the other OneDrive jobs.

### Prompt trigger via Cloudflare Worker cron

GitHub's own `schedule` queue can start runs late, so this workflow no longer
uses a GitHub `schedule` trigger. Instead the `api.cnmas.top` Worker
(`tools/deepseek-worker.js`) fires a `repository_dispatch`
(`type: reminder-daily`) from a Cloudflare Cron Trigger. `reminders-sent.json`
keeps delivery idempotent, and the shared `onedrive-token` concurrency group
prevents overlapping runs.

Setup (one time, in the Cloudflare dashboard):

1. `api.cnmas.top` Worker -> **Settings -> Triggers -> Cron Triggers** -> **Add**.
2. Use a **single** Cron expression `0 8,12,20,22 * * *` (UTC). It fires at UTC
   08:00 (Beijing 16:00, finance), UTC 12:00 (Beijing 20:00, annual check), and
   UTC 20:00 (Beijing 04:00, reminder), plus UTC 22:00 (Beijing next-day 06:00,
   biweekly-summary check). The Worker routes by Beijing date/hour:
   hour `4` runs `reminder-daily`; hour `16` runs finance and self-skips
   Saturday/Sunday; hour `20` dispatches `video-cleanup-event` every day and
   additionally dispatches `annual-summary-event` on January 10; hour `6` dispatches
   `biweekly-summary-event` only on Beijing Saturday in an even ISO week. One
   trigger therefore serves all four jobs while preserving the Free plan's five
   account-wide Cron Trigger slots.
3. Redeploy the latest `tools/deepseek-worker.js` so the hour-based routing runs.
4. Ensure the Worker secret `GH_DISPATCH_TOKEN` (fine-grained PAT with
   Contents:write on `zhuzxmas/Learning`) is present; the same token already
   authorizes `repository_dispatch`.

The 14-day workflow retains manual `workflow_dispatch` for historical windows,
but no longer has a GitHub `schedule` or internal even-week gate. Worker payloads
fix `summary_end_beijing` at Saturday 06:00. Scheduled duplicate output dates are
skipped before AI inference; manual reruns may still replace an existing summary.

## Annual family summary

At Beijing 20:00 every January 10, the Worker dispatches the previous calendar
year to `.github/workflows/Annual-Summary.yml`. The workflow runs
`automation/annual_summary.py`, generates year-over-year statistics, narrative
descriptions, and PNG charts, then publishes one editable blog post titled
`YYYY 年度总结` with tag `年度总结`.

Income is read once from `income-records.json` and displayed as both gross and
net household income including stock/investment gains. Investment statistics do
not add those gains to income again. The report keeps only the annual KPI table,
a current-year stock-account summary, and a current-year travel-place table;
other quantitative detail is presented as structured bullets, charts, and
deterministic chart explanations. Stock realized gains remain charted per event
(sale, dividend, or legacy close), split into groups of 25, without a duplicate
event table. Podcast titles, descriptions, and reviews feed a Chinese word cloud.
Life summaries are processed in complete chunks
into quarterly chapters and an evidence-only long article; rich years target
5,000–8,000 Chinese characters, while sparse years remain shorter rather than
padding or inventing content.

The post contains six collapsed `:::fold` sections: 支出与收入, 投资（股票/理财）,
Celine 存钱罐, 生活记录（双周总结 + 旅行）, 播客, and 看病与健康（含孩子成长）.
Children are detected from the complete health history: any person who has ever
had a recorded height below 90 cm is included as a child. Bi-weekly summaries
feed only the target year's life narrative and are not compared year over year.

Use the workflow's manual inputs to validate or regenerate:

- `year`: calendar year to summarize (blank = previous year).
- `dry_run`: read and render without uploading the post or charts.
- `force`: replace the deterministic post if it already exists. Without this,
  an existing post is skipped so manual edits are preserved.

The workflow reuses `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_REFRESH_TOKEN_ENC`,
`TOKEN_ENC_KEY`, `GH_PAT_SECRETS`, `DEEPSEEK_API_KEY`,
`PODCAST_FOLDER_SHARE_URL`, and `QY_Wechat_API_Key`. It shares the
`onedrive-token` concurrency group and writes a rotated token back to the
`ONEDRIVE_REFRESH_TOKEN_ENC` Secret instead of committing `rt.enc`.
Enterprise WeChat receives a result-specific message for published, skipped,
dry-run, and failed executions; published/skipped messages link directly to the
editable annual blog post. If `QY_Wechat_API_Key` is absent, notification steps
log a skip rather than failing the annual job.

Required GitHub secrets (most already exist for the digest / stock mail):

| Secret | Use |
| --- | --- |
| `ONEDRIVE_CLIENT_ID` | Same Entra app as the digest |
| `ONEDRIVE_REFRESH_TOKEN_ENC` / `TOKEN_ENC_KEY` / `GH_PAT_SECRETS` | OneDrive auth + Secret rotation (plaintext `ONEDRIVE_REFRESH_TOKEN` has been removed) |
| `QY_Wechat_API_Key` | Enterprise WeChat group robot webhook |
| `STOCK_MAIL_FROM` | SMTP sender (cnmas.top) |
| `STOCK_MAIL_TO` | Recipient for the one-time "fixed important dates exhausted" notice |
| `STOCK_MAIL_SMTP_PASSWORD` | SMTP password |

Optional: `REMINDER_SMTP_HOST` (default `smtp.exmail.qq.com`) and
`REMINDER_SMTP_PORT` (default `465`).

After the repository became public, run the manual **Rotate token key** workflow
(`.github/workflows/rotate-token-key.yml`) once: it re-encrypts the refresh
token under a new `TOKEN_ENC_KEY`, updating both `ONEDRIVE_REFRESH_TOKEN_ENC`
and `TOKEN_ENC_KEY` through the Secrets API so the ciphertext in earlier public
commits is useless. It restores the previous ciphertext if the key update fails.

`automation/requirements.txt` includes `lunardate` for lunar birthdays. Test
locally with a dry run, or trigger the workflow manually with `dry_run=true`
and an optional `today=YYYY-MM-DD`. The dry run prints the WeCom and email
content without sending or updating `reminders-sent.json`. To test SMTP only:

```bash
python automation/reminders_daily.py --test-email you@example.com
```

The first real run creates `reminders-sent.json` in the extra folder; it is
the idempotency log and should not be edited manually.

## Video compression (MOV and MP4)

Video uploads in blog posts, comments, forum topics, and replies are compressed
asynchronously. Both MOV and MP4 sources are uploaded to OneDrive, published as
a unique pending marker, and dispatched through
`POST https://api.cnmas.top/video-transcode`. The Worker validates the signed-in
Microsoft account and dispatches `video-transcode-event`;
`.github/workflows/video-transcode.yml` then runs FFmpeg and replaces that exact
marker with the generated MP4 reference. MP4 sources are re-encoded with the
same settings, so large phone videos shrink further.

Deployment requirements:

1. Push `.github/workflows/video-transcode.yml` and
   `automation/video_transcode.py` to the default branch.
2. Ensure these existing GitHub Actions secrets are configured:
   `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_REFRESH_TOKEN_ENC`, `TOKEN_ENC_KEY`,
   `GH_PAT_SECRETS`, and `QY_Wechat_API_Key`. The plaintext
   `ONEDRIVE_REFRESH_TOKEN` fallback has been removed.
3. Replace the code in the `api.cnmas.top` Cloudflare Worker with the latest
   `tools/deepseek-worker.js` and deploy it. The route reuses
   `ALLOWED_EMAILS` and the existing `GH_DISPATCH_TOKEN`; no browser-visible
   GitHub credential is added.
4. Rebuild and upload `spending-tracker-public.zip` to Cloudflare Pages.

The Action converts MOV or MP4 to H.264/AAC MP4 with `faststart`, keeps the
original frame rate, limits output to 1080p, and accepts at most 350 MiB / 60
minutes. The saved content is available immediately and shows a processing
placeholder until the Action replaces it. Successful source files are retained
for seven days and then deleted through Microsoft Graph into the OneDrive
recycle bin. Failed jobs retain the source for diagnosis and retry. Job
manifests remain for a 30-day audit window after successful cleanup.

Cleanup does not use a GitHub Actions `schedule`. The existing Cloudflare Cron
invocation at Beijing 20:00 dispatches `video-cleanup-event` every day. On
January 10 it also dispatches the annual summary; both workflows share the
`onedrive-token` concurrency group and therefore run serially.

To retry a specific job manually, run the **Video transcode** workflow with its
UUID. Leaving the UUID empty runs cleanup. Videos are never stored as GitHub
Artifacts.

Because the repository is public, the worker runs with `--quiet` by default:
logs print one summary line per run (and only a failure stage, not the Graph
response body) instead of the manifest paths, file names, or per-job detail.
Enable the workflow's `verbose` input to restore detailed logs for a single
debugging run.

## Public blog publishing (blog.cnmas.top)

Family Tracker's private blog can optionally publish individual articles to the
public Hexo blog at `blog.cnmas.top`. Only the owner account can publish or
unpublish (client-side role check + Worker `BLOG_OWNER_EMAIL` check). Published
articles are read-only for every other signed-in account.

Flow:

1. In the reader view the owner clicks "公开到 blog.cnmas.top" (or unchecks the
   box in the editor, which asks for confirmation first).
2. The SPA stores `publish`, `publishedAt` and `abbrlink` on the post's
   `blog-index.json` entry and calls `POST https://api.cnmas.top/blog-publish`.
3. The Worker (`tools/deepseek-worker.js`) authorizes the caller through Graph,
   verifies the email equals the `BLOG_OWNER_EMAIL` secret, then dispatches the
   `blog-publish-event` repository event to the private source repository
   `zhuzxmas/blog_source_code` with the `GH_BLOG_TOKEN` secret
   (fine-grained PAT, Contents: write on that repository).
4. `blog_source_code/.github/workflows/blog-publish.yml` runs
   `tools/sync_from_onedrive.py`, which reads `blog-index.json` / `posts/<id>.md`
   / `images/` from OneDrive, regenerates `source/_posts/pub-<id>.md` plus
   `source/blog-images/<abbrlink>/`, commits the change, builds Hexo and deploys
   `public/` to `zhuzxmas.github.io` with the `BLOG_DEPLOY_TOKEN` secret.

Worker secrets required: one token secret, named either `BLOG_DEPLOY_TOKEN`
(preferred, same name and value as the blog repo secret) or `GH_BLOG_TOKEN`.
It is a fine-grained PAT with Contents: write on `zhuzxmas/blog_source_code`
(dispatch) and `zhuzxmas/zhuzxmas.github.io` (Pages deploy). The owner is the
existing `STOCK_ADMIN_EMAIL` secret; `BLOG_OWNER_EMAIL` is an optional override.
`GH_DISPATCH_REPO` / `GH_DISPATCH_TOKEN` continue to target `zhuzxmas/Learning`
only.

`blog_source_code` repository secrets required: `ONEDRIVE_CLIENT_ID`,
`ONEDRIVE_REFRESH_TOKEN_ENC`, `TOKEN_ENC_KEY` (a read-only copy of the Learning
token; the workflow only exchanges it for an access token and persists a rotated
value back only when `GH_BLOG_SECRETS_PAT` is present), `GH_BLOG_SECRETS_PAT`
(optional, Secrets: write on `blog_source_code`) and `BLOG_DEPLOY_TOKEN`
(fine-grained PAT with Contents: write on `zhuzxmas/zhuzxmas.github.io`).
`_config.yml` must not contain a plaintext token; CI passes the deploy token
through `_config.deploy.yml`.

### Re-sync the OneDrive trio (when blog publishing auth fails)

`blog_source_code` holds its own copy of the OneDrive auth secrets
(`ONEDRIVE_CLIENT_ID`, `ONEDRIVE_REFRESH_TOKEN_ENC`, `TOKEN_ENC_KEY`), encrypted
with the same Fernet key as the Learning copy. Learning's daily jobs rotate and
persist Learning's copy; `blog_source_code` only rotates its own copy when its
workflow runs, so the two copies can drift apart. The workflow runs on a
keepalive schedule (`0 1 1,16 * *` UTC = 09:00 Beijing on the 1st and 16th)
that refreshes the token copy and reports failures through the existing WeCom
failure step; a no-change keepalive sync does not build or deploy.

If `Blog Publish Sync` fails with `invalid_grant`, a decrypt error, or
`missing environment variable`, or when you manually rotate a shared secret,
run the local helper in the private `zhuzxmas/blog_source_code` repo
(`tools/sync_shared_secrets.py`). It asks for each value (blank = skip), writes
the same-named secret to both `zhuzxmas/Learning` and
`zhuzxmas/blog_source_code`, and then triggers `Blog Publish Sync` to verify:

1. In `blog_source_code` (local checkout): `python tools/sync_shared_secrets.py`
   (needs `pip install requests cryptography pynacl`). Enter a GitHub PAT with
   Secrets: write on both repos (or set `GH_PAT`); inputs are hidden.
2. Leave prompts blank to keep the current value. Shared names handled:
   `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_REFRESH_TOKEN_ENC`, `TOKEN_ENC_KEY`,
   `QY_WECHAT_API_KEY`. Ciphertext and its key are always written as a pair.
3. For a brand-new OneDrive refresh token + key, run
   `automation/bootstrap.py` (this repo, non-corporate network) first and
   paste its printed values into the prompts.
4. Keep `GH_PAT_SECRETS` / `GH_BLOG_SECRETS_PAT` / `BLOG_DEPLOY_TOKEN` as they
   are (`GH_BLOG_SECRETS_PAT` must keep Secrets: write on `blog_source_code`,
   otherwise the rotated token cannot be saved and the keepalive run fails).
5. If the dispatch is not automatic: `blog_source_code` -> Actions -> Blog
   Publish Sync -> Run workflow (blank `id`, no `rebuild`). The sync step must
   succeed and log either `Rotated refresh token persisted` or no persist
   warning; with no post changes it stops before build/deploy.

One-time import of the 13 existing Hexo posts into the private blog:

```
set ONEDRIVE_CLIENT_ID=...
set ONEDRIVE_REFRESH_TOKEN_ENC=...
set TOKEN_ENC_KEY=...
python tools/import_hexo_blog.py --source "..\..\..\..\Hexo-Blog\blog-demo\source\_posts"
```

Set `IMPORT_DRY_RUN=1` first to preview, `IMPORT_OVERWRITE=1` to replace existing
posts with the same id. The import keeps each post's `abbrlink` and `password`.
