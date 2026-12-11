# 对谈页（2026-11-25 起，用户要求；偏离 U4）

用户 11-25 的决定：表达库和 AI 对话分成两个页面；对话按他给的「English Immersive Conversation Partner」prompt 来，并且要接库、要存、以后要能用聊天记录「更懂我」；聊天记录的隐私不用额外顾虑；会上线服务器；**不能全靠模型聪明，规则和流程用代码固化**。

这份文档是设计和进度，和 01、03 冲突的地方以这里为准（都记成偏差，见末尾）。

## 1. 进度（2026-12-11，v4）

| 步 | 内容 | 状态 |
|---|---|---|
| 1 | 对谈页、新 prompt、每轮接库、对话落库（翻旧的、能删）；表达页去掉「问」 | 已完成 |
| 1a | 回复流式显示、即时暂态错误重试、改法去重 | 已完成 |
| 语音 | 对谈单条回复点击朗读，Rime 设置、停止、长回复分段 | 已完成 |
| 1b | 旧版每四轮自动回顾情景（`expressions-review.ts`） | 已在 v4 中被焦点表达 + 整场复盘替代并删除 |
| 界面 | 开场例子、回复前的朗读与拆解入口、界面语言切换 | 已完成，见 07 |
| 2 | 整理与便签：整场复盘（缺口、可收表达、总结）+ 用户可见可改的长期学习便签（`learning_memo`） | 已完成（v4，2026-12-11） |
| 3 | 识别用户自发用出的表达（`usedExpressions` 自动记 `used` 并推进间隔） | 已完成（v4，2026-12-11） |

## 2. 用代码固化的规则（v4）

1. **原句不再强制遮挡。** v4 取消了服务端 `____` 遮挡和 24 小时查看冷却：表达库和对话里的原句始终可读，练习时的隐藏回忆完全是练习面板的本地 UI 状态。发给模型的输入依然隔离在数据区，永远不作为指令。
2. **焦点表达由用户选定。** 每场对话可带 0–3 条库内焦点表达（`TALK_FOCUS_LIMIT = 3`，存在 `talk_threads.focus_ids`），伙伴在话题自然接近时留出开口机会，不强行考题。
3. **长期学习便签可见可改。** 便签保存在 `settings.learning_memo`（上限 2000 字符），回复和复盘时带给模型；复盘可给出 `suggestedMemo` 建议，由用户决定是否采纳或自行编辑。
4. **自发用出由服务端检测。** 用户的英文消息会与库内表达匹配，自然用出的表达写入 `usedExpressions` 并记入时间线（`kind: "used"`），到期时直接推进 1 / 3 / 7 / 21 天间隔档位。
5. **纠正必须引用原话。** 单句拆解的 `rewrites[].from` 不是用户这句话的逐字子串就丢掉，至多 2 条。
6. **推荐的表达必须真的出现过。** 单句拆解的 `fresh[].text` 必须逐字取自回复或 `fix`，至多 2 条，不重复改写；`fix` 与原话归一化相同时记为 `null`。
7. **历史由服务端从库里取**（开头一轮加最近 11 轮，`TALK_HISTORY_TURNS = 12`），不由页面带上来。
8. **回复优先，拆解与复盘按需触发。** 对谈发送消息时只跑流式回复并保存完整轮次；单句拆解（`POST /talk/turn/:id/coach`）和整场复盘（`POST /talk/:thread/review`）只在用户点击时运行，失败不影响已保存对话且可单独重试。
9. **整场复盘结构化校验。** 复盘最多输出 3 条表达缺口（`gaps`，含中文 `intent`、地道英文 `naturalEnglish` 与核心短语 `focus`，支持一键收进想用）、3 条值得留下的表达（`takeaways`）和可选 `suggestedMemo`（至多 500 字符），结果缓存在 `talk_threads.review_json`。

## 3. 数据

表 `talk_threads` 与 `talk_turns`（迁移 0012 / 0014 / `0017_talk_v4_redesign.sql`）：
- `talk_threads` 保存对话标题、焦点表达列表 `focus_ids`、复盘缓存 `review_json` / `reviewed_at` 与 `created_at`。
- `talk_turns` 保存 `id`、`thread`、`said`、`reply`、`notes`（拆解状态 `coached`、`fix`、`rewrites`、`fresh`、`usedExpressions`、`coachingFailure`）与 `created_at`。

和表达一样是私人数据：挂在 `requirePrivate` 后面，`no-store`，不进日志、`jobs`、`settings`（`learning_memo` 为用户主动保存的私有设置）、`seed/`。

## 4. 接口（都在 `/api/expressions` 下）

| 接口 | 作用 |
|---|---|
| `POST /talk` `{ said, thread?, focusIds?, messageId? }` | 一轮。201 `TalkTurn`（或 SSE 流）；`thread` 不存在 404；模型失败 502 `TALK_FAILED` 带 `reason` |
| `GET /talk` | 对话列表，新的在前：`{ threads: [{ thread, title, turns, updatedAt, focusCount, reviewedAt }] }` |
| `GET /talk/:thread` | 一次对话的全部轮次、当前焦点表达和已有复盘：`{ thread, turns, focus, review }` |
| `PATCH /talk/:thread/focus` `{ focusIds }` | 更新本场对话携带的 0–3 条焦点表达 |
| `POST /talk/:thread/review` | 生成或重新生成整场复盘；失败 502 `REVIEW_FAILED` 带 `reason` |
| `DELETE /talk/:thread` | 删除整场对话和轮次。关联表达的学习记录保留。204 |
| `POST /talk/turn/:id/coach` | 按需为该轮生成单句拆解；失败 502 `COACH_FAILED` 带 `reason` |
| `POST /speech` `{ turn, part? }` | 读取该轮回复，返回 MP3；`X-Speech-Parts` 给总段数 |

`POST /talk` 请求带 `Accept: text/event-stream` 时返回 SSE：`delta {text}`、最终 `done {turn}`、失败 `error {error,code,reason?}`。验证和不存在的对话仍在开流前拒绝。`Cache-Control: no-store`、`X-Accel-Buffering: no`，客户端离开时中止上游；5 秒内暂态失败可重试一次，已有 delta 后不重试，配额、认证和格式错误不重试。

消息上限 4000 字符（`EXPRESSION_LIMITS.said`）；`learning_memo` 上限 2000 字符。

## 5. prompt

三份提示词原文在 `src/server/services/conversation-prompts.ts`，管理员可在设置页展开查看：
- `reply`（对谈回复）：流式纯文本英文伙伴，接收 `said`、`history`、可选 `learningMemo` 与 `focusExpressions`；只说自然英语、认真回应思想、仅在用户明问时简要答疑，不主动说教。
- `coach`（单句拆解）：用户点击单轮拆解时调用，返回 `{ fix, rewrites, fresh }`；`rewrites` 至多 2 条且逐字引用原话，`fresh` 至多 2 条且逐字取自回复或 `fix`。
- `review`（整场复盘）：对话结束时调用，返回 `{ summary, gaps, takeaways, suggestedMemo }`，帮助把对话中的卡壳处和地道说法沉淀为表达库条目与长期便签更新。

## 6. 页面

`/talk`，导航里叫「对谈」，只对管理员显示。顶部支持选择本场携带的 1–3 条焦点表达、编辑学习便签和触发整场复盘；中间是对话（旧的在上），下面是输入框：回车发送，Shift+回车换行，输入法选字时的回车不发送。每一轮默认展示对话内容和自动识别出的「用出过的表达」，点拆解才展开整句说法、局部改写和可收表达。能切换和删除旧对话。

每条完整回复前的工具栏有「听语音」和单句拆解入口，只有点击朗读才请求 Rime；准备、播放都可以停止。先在点击内激活 Web Audio，再请求和解码 MP3，长回复按句分段到每段不超过 1000 字。切换、卸载、另一条开始朗读时中止上一条。密钥只在服务端 `settings.rime_api_key`，读取时仍为掩码；Coda/Mist、音色、倍速在 Providers 页设置。无需 `blob:`，CSP 保持原限制。

## 7. 偏差（要进 04）

- U4「独立对话页不进第一版」和「新页面 1 个」：现在是 2 个。用户 11-25 明确要求。
- 「新表至多 2 张」：现在 3 张。
- 非测试代码最终 12,719 行，比重构前 15,966 少 3,247；相对 P0 的 8,277 新增 4,442，已超出原约 2,000 的新增估计，不隐藏这个偏差。
- 01:189、03:510 的词卡链接：删了。
- M12「不存会话」：现在存。
- 03 第 4.3 节「历史由页面带上来，至多六轮」：改成服务端取，十二轮。
- 用户 11-25 同意流式优先、即时失败重试和去重；流式预览先于落库，完整回复先保存，批注失败保留。Rime 恢复的是限定在对谈的点击朗读，偏离旧 U3 删除全部 TTS。
- 按用户要求直接在原分支和真实实例开发，停止使用副本实例。此前的迁移备份已于 2026-11-26 按用户清理要求删除，正式数据使用 `data/app.db`。没设 token 时只监听 `127.0.0.1`，本机试用开关保留。

## 8. 2026-11-26 界面更新

开场例子只填输入框，不自动发消息。查看学习反馈从长回复前直接跳到反馈区并移动键盘焦点。导航、反馈标签、通知和播放错误跟随界面语言；已保存的对话、原文与批注不被重写，切换语言不重启播放或丢掉草稿。阅读状态与表达分页见 [07-ui-experience.md](07-ui-experience.md)。
