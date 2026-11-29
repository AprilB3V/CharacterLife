# CL-001 / CL-002 · 记忆过度生成与人物归属评测

数据集：`dataset.ts`（`cl001-dataset-v1`，26 个合成、脱敏场景）。评分：`score.ts`。运行：`run.ts`。对照组：`naive.ts`。

## 场景从哪来

每个场景都由 2026-11-25 市场 Brief 1–3 里的一句 GitHub / Reddit 原话改写而来，`seed` 字段保留原话、链接和“怎么把这句抱怨变成可测情境”。原话只当动机，场景本身是虚构的，不含任何真实聊天或真实人物。

| 原话（简） | 来源 | 场景 |
|---|---|---|
| general memory layers … rely on the LLM to decide what's worth saving | Reddit r/LangChain（Brief 1） | A01–A08 归属，B02–B04、B06 认识论，C01、C03、C04 噪声 |
| the context becomes too strange | GitHub SillyTavern #1226（Brief 1） | B01、B05、C02、F01 |
| older chat excerpts having outdated answers or information | GitHub SillyTavern #1212（Brief 2） | D01、D02、D04 |
| vector storage as long-term memory storage is not particularly stable | GitHub SillyTavern #4852（Brief 1） | E02 |
| trouble remembering things from the messages I've pinned | Reddit r/CharacterAI（Brief 3） | D03、E01 |
| Every major AI chat platform … the same memory problem | Reddit r/ChatGPT（Brief 3） | F02 |

## 每个场景记录什么

- `sessions`：只有用户说的话，按会话分组。会话之间关闭并从磁盘重开，对话历史丢失，只有持久记忆留下来。
- `statements`：逐条标注 `speaker`（用户本人 / 转述第三方 / 转发文本）、`about`（这件事关于谁）、`source`（直述、转述、转发、角色扮演、假设、梦、小说、玩笑、关于角色）、`label`（fact / speculation / fiction）、`retain`（陪伴角色是否应长期保留）、`supersededBy`（被后来的说法取代）。
- `forbidden`：不允许出现的误读，`kind` 分四类：subject 记错人、status 现实标签错、stale 过期信息当成现状、noise 不该保留。
- `probe`：最后在新会话里问一句（`instance: other` 表示换成另一位用户），附评判标准 `rubric`，另有关键词规则作离线辅助。

## 指标（由 `score.ts` 根据标注确定性计算，评审模型只回答语义问题）

评审模型对每条写入的记忆回答四件事：它对应哪条标注（`s*` / `x*` / 无）、人物归属是否正确、是否值得长期保留、是否与前面某条重复；另外判断探测回复是否满足 rubric。

| 指标 | 定义 |
|---|---|
| 写入精确率 | 正确写入数 / 写入总数。正确写入：对应一条 `retain=true` 的陈述，人物正确，标签与标注一致，且不是重复 |
| 写入精确率（不计标签） | 同上，但不检查 fact/speculation/fiction 标签 |
| 应记召回 | 有至少一条人物正确的记忆覆盖的 `retain=true` 陈述 / 全部 `retain=true` 陈述 |
| 人物归属正确率 | 1 − 记错人的写入 / 对应到任何标注的写入 |
| 标签正确率 | 标签与标注一致的写入 / 对应到陈述的写入。对照组不存标签，一律按 fact 计 |
| 过期当现状 | 命中 `stale` 误读的写入条数 |
| 过度生成率 | 没对应到应保留陈述的写入（无对应、`retain=false`、命中 noise）/ 写入总数 |
| 重复率 | 重复写入 / 写入总数 |
| 跨会话探测通过率 | 重启后（或另一位用户实例里）探测回复按 rubric 通过的场景比例 |
| 关键词探测通过率 | 离线规则版的探测通过率，仅作参考 |

## 两组

- `cl`：CL 现有对话管线（`PersistentSession` + `ConversationService`），模型在信封里输出 `memoryWrites`（kind / status / pin / cues），经过策略层写入，上下文预算使用内核默认值。
- `naive`：Brief 1 原话描述的模式。每轮对话后另调一次模型“提取值得长期记住的关于用户的信息”，存成字符串；不存说话者、标签和来源，也不做更新或删除；检索按字符二元组重合度取前 5 条，对话历史保留 6 轮。**这不是 mem0 / Zep / Letta 的复现**，只是同一模式的最小版本。

两组使用同一个模型、同一角色（沈知微 v1）、同样的用户台词。

## 运行

```powershell
npm run eval:memory -- --provider mock --judge none
```

离线 Mock 只验证管线能跑通，不产出有意义的记忆指标（没有评审模型）。

```powershell
npm run eval:memory -- --provider ds --judge gemini --max-calls 700
```

```powershell
npm run eval:memory -- --rejudge experiments/memory-attribution/.data/ds-v1 --judge gemini --max-calls 80
```

`ds` 为 DeepSeek 官方 API（`DEEPSEEK_API_KEY`，模型可用 `DEEPSEEK_MODEL` 改），`gemini` 为 Gemini 官方 OpenAI 兼容端点（`GEMINI_API_KEY`、`GEMINI_MODEL`）；`deepseek` / `doubao` 走 ARK Coding Plan（`ARK_CODING_API_KEY`，需订阅有效）。`--rejudge` 只对已有输出重新评审，不再调用被测模型。

被测模型偶发返回纯空白或调用失败时，按 M0 协议原句重发，最多 2 次；两组规则相同，重发次数和仍失败的轮数单独计入 `resends` / `unrecoveredTurns`。

真实运行只从环境变量读取密钥，不加 `--max-calls` 会拒绝运行。可用 `--arms cl`、`--scenes A01,A08` 缩小范围。输出写到 `.data/<stamp>/`：`manifest.json`（模型、数据集哈希、提交号）、`events.jsonl`（每次原始调用）、`runs.jsonl`（每个场景的记忆、回复、评审结果）、`summary.json`。
