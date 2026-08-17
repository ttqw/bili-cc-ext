# AI 转写设置面板 · 重新设计规格（待拍板）

> 背景：当前面板是 R303h/R310/R311/R312 一路打补丁长出来的，旋钮语义重叠、存在"静默覆盖"、引擎联动是硬编码集合补丁。本规格把"4 个长度旋钮"收敛为"3 个意图滑块 + 高级折叠"，并把"自适应覆盖"从偷偷改值改为显式「自动」开关。
> 配套可视化 mockup 见对话内 `Redesigned AI settings panel`。

---

## 1. 设计原则

1. **按意图调，不必懂参数**：用户拖"细↔粗 / 快↔准 / 原始↔严格"三个直觉滑块，背后由一个**引擎感知的映射函数**翻成具体参数。
2. **没有沉默覆盖**：转写前不再有任何代码偷偷改掉用户设置。只有显式「自动」模式才计算数值，且**只读展示**给用户看。
3. **引擎置顶、各带好默认**：切引擎即加载该引擎的合理默认，不再 Whisper 优先 + SV 手动 + 粗默认。
4. **向后兼容**：存储仍写底层具体键（model/threads/chunkLength/segLen/...），offscreen/lexicon 消费层不改；新增 `panelMode` + 三个滑块位置。

---

## 2. 新设置模型（UI 三层）

| 层 | 控件 | 作用 |
|----|------|------|
| 顶层 | 识别引擎（分段按钮：Whisper / SenseVoice） | 切换即带该引擎默认 |
| 主区 | 字幕粒度滑块（细↔粗） | 控制字幕碎/整 |
| 主区 | 识别质量滑块（快↔准） | 控制模型/线程/块长 |
| 主区 | 过滤强度滑块（原始↔严格） | 控制保底过滤开关与严格度 |
| 折叠 | 高级（重叠 / 静音阈值 / 断行 / 各过滤阈值） | 仅异常时动 |
| 底部 | 恢复默认 ｜ 恢复自动 | 重置 |

---

## 3. 旋钮映射表（核心，滑块 → 具体参数）

所有滑块值域 `0–100`，位置记为 `g`(粒度) / `q`(质量) / `f`(过滤)。`snap(x, step)` 表四舍五入到 step 倍数。

### 3.1 字幕粒度 `g`
| 引擎 | 映射 | 说明 |
|------|------|------|
| SenseVoice | `segLen = snap(20 + g/100*50, 5)` → 20..70 | 直接控制窗内切分目标字数 |
| Whisper | `g<80`：`seg=0`（模型自然分句，仅控显示折行 `lineMaxLen=snap(45 - g/100*30,5)`→45..15）<br>`g≥80`：`seg=snap(120 - g/100*100,10)`→40..20（强制短分段，真正变碎） | 细端更多行/更短段，粗端用模型原生大段 |

- 默认 `g=40`：SV→`segLen≈40`；Whisper→`lineMaxLen≈33`、自然分句。

### 3.2 识别质量 `q`
| 参数 | 映射 | 范围 |
|------|------|------|
| `model` | `q<30`→`base`；`q≥30`→`small` | tiny 不进滑块（仅预设档/高级可选） |
| `threads` | `snap(2 + q/100*2, 1)` | 2..4 |
| `chunkLength` | `snap(30 - q/100*10, 5)` | 30(快)..20(准，更完整) |
| `beams` | 固定 `1`（greedy，实测差异极小） | — |

- 默认 `q=50`：small + 3 线程 + chunkLength 25。

### 3.3 过滤强度 `f`
| 参数 | 映射 |
|------|------|
| `filterOn` | `f<20`→`false`（原始，不清理）；`f≥20`→`true` |
| `gibberishCov` | `true` 时 `0.2 - (f-20)/80*0.1` → 0.2..0.1（越严格越低） |
| `dedupSec` | `true` 时 `120 + (f-20)/80*60` → 120..180 |
| 其余阈值 | 固定（gibberishMinLen=2 / fillerCount=4 / halluc* 等沿用默认） |

- 默认 `f=70`：filterOn=true，cov≈0.14，dedup≈165。

> 映射函数集中在**一个文件内的一处**（`resolvePanel(settings)`），引擎分支只在此切换，避免逻辑散落。

---

## 4. 自动 / 手动状态机

新增 `panelMode: "auto" | "manual"`。

```
                ┌─────────────┐   切引擎/拖滑块   ┌─────────────┐
                │   AUTO      │ ───────────────▶ │   MANUAL    │
                │ 只读展示    │                  │ 100% 听用户 │
                └─────────────┘ ◀─────────────── └─────────────┘
                      ▲  恢复自动                     │ 恢复默认
                      └──────────────────────────────┘ (→MANUAL+工厂默认)
```

- **AUTO**：引擎/时长变化 → `resolvePanel` 算出新值 → 滑块下方显示"自动：small · 3线程"等只读文案；用户一旦拖动任一滑块，自动翻 `MANUAL`。
- **MANUAL**：滑块位置即真相，落库；转写时**原值直传**，无任何覆盖。
- **恢复自动**：`panelMode=auto`，重算全部。
- **恢复默认**：工厂默认滑块位置 + `panelMode=manual`（用户可从默认再调）。
- **删除**：`adaptiveForDuration` 的静默覆盖逻辑整体移除；原"按时长自适应"能力收编进 AUTO 模式的可见计算。

> 取代现有 `_userSet` 标记（R311 引入的 seg/threads 手调标记）——用 `panelMode` 一个状态表达更干净。

---

## 5. 各引擎默认值（切引擎即加载）

| 项 | Whisper 默认 | SenseVoice 默认 |
|----|--------------|-----------------|
| `g`(粒度) | 40（自然分句） | 40（segLen≈40；如需更细出箱可调低） |
| `q`(质量) | 50（small·3线程·25） | 50（small 等效·3线程·25） |
| `f`(过滤) | 70（开） | 70（开） |
| `strideLength` | 0 | 0 |
| `noSpeech` | 0.05 | 0.05 |
| `itn` | — | true（自带标点，R312 已配合） |
| `lineMode` | adaptive | adaptive |

切引擎动作：把上述滑块位置写入 `granPos/qualPos/filtPos` → `resolvePanel` 算出底层键 → 全量注入（含 `aiEngine` 给 lexicon 的 `configure`）。

---

## 6. 存储 schema 与迁移

**保留（底层具体键，offscreen/lexicon 不变）**：`aiEngine, model, language, beams, seg, device, noSpeech, threads, dtype, chunkLength, strideLength, segLen, batchSec, filterOn, gibberishMinLen, gibberishCov, fillerCount, fillerMaxCJK, hallucMinLen, hallucRepeat, hallucMinStr, hallucMaxStr, dedupSec, dedupMinLen, adjGap, lineMode, lineMaxLen, linePause`。

**新增**：`panelMode`("auto"|"manual")、`granPos`、`qualPos`、`filtPos`（均 0–100）。

**迁移**（SETTINGS_VER 18→19）：
- 旧存储无 `panelMode` → 推断 `MANUAL`；用**反向映射**从现有具体键反推 `granPos/qualPos/filtPos`（例：SV 由 `segLen` 反推 g；Whisper 由 `lineMaxLen` 反推 g；`model`+`threads`+`chunkLength` 反推 q；`filterOn`+`gibberishCov` 反推 f）。
- 反向映射失败（边界值）→ 回退到该引擎默认位置，不报错。

---

## 7. UI 结构（对应 mockup）

1. 标题「AI 转写设置」+ 副标「按意图调，不必懂参数」。
2. 引擎分段按钮（选中态高亮）。
3. 三个卡片滑块，每张右上角**实时读出**解析值（引擎感知，如 Whisper 显「自然分句（约 N 条）」/ SV 显「段长 N 字」）。
4. `<details> 高级`：重叠(range)、静音阈值(range)、断行模式(select)、各过滤阈值（filterOn 时展开）。
5. 底部：恢复默认 ｜ 恢复自动。
6. AUTO 模式时滑块仍可拖（拖即翻 MANUAL），并在卡片角标「自动」字样。

---

## 8. 实施阶段（建议）

- **P1 逻辑**：新增 `resolvePanel()`（双向映射）+ `panelMode` 状态机 + 存储迁移 + **删除 `adaptiveForDuration` 静默覆盖**。纯逻辑、可单测。
- **P2 UI**：把现有 4 旋钮面板替换为 3 滑块 + 引擎默认 + 高级折叠 + 两个按钮；`WHISPER_ONLY`/`SENSEVOICE_ONLY` 硬编码集合与动态 hint 一并删掉（由引擎默认 + resolvePanel 接管）。
- **P3 清理与测试**：删 `_userSet` 残留；为 `resolvePanel` 正反映射写 `verify-r313-panel-resolve.cjs`（覆盖两引擎 × 滑块端点到端一致）。

---

## 9. 待你确认的点

1. **Whisper 粒度**是否要支持"强制短分段"（动 `seg`，影响真实段数），还是只控**显示折行**（`lineMaxLen`，不动真实段数，更稳）？—— 规格默认 g≥80 才强制分段。
2. **极速(tiny)** 是否完全移出质量滑块、仅留作「⚡极速」预设档？—— 规格默认移出。
3. **SenseVoice 出箱默认段长**要更细（g=30→segLen≈35，更接近参照的 114 条）还是维持 g=40→segLen≈40？
4. P1→P3 是否分三次交付（每步 reload 验证），还是一次性合入？
