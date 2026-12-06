# agent-fuse

[![ci](https://github.com/inkmoonlab/agent-fuse/actions/workflows/ci.yml/badge.svg)](https://github.com/inkmoonlab/agent-fuse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@inkmoonlab/agent-fuse)](https://www.npmjs.com/package/@inkmoonlab/agent-fuse)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) · 繁體中文

**本機 AI 寫程式代理的保險絲。** 當 Claude Code、Codex 或其他代理開始搞壞你的電腦，例如開出幾百個視窗、
瘋狂產生行程、把硬碟塞滿、大量刪檔，agent-fuse 會**先把工作暫停**並通知你，由你決定要繼續還是停止。

> 某個代理的背景腳本讓 macOS 開了 **329 個 Finder 視窗**，Finder 吃到 4.3 GB 記憶體，整台 Mac 當掉。
> 「不准開 Finder 視窗」這條規則明明就寫在代理的指示裡。寫在提示裡的規則只是建議；agent-fuse 是保險絲。

![agent-fuse 底下的腳本開了 30 個行程後被暫停；另一個終端機查看被暫停的工作階段並把它停掉](docs/demo.svg)

<sub>由 `scripts/demo/record.mjs` 錄自真實執行。為了讓示範保持小規模，`process-explosion` 調低到 20 個行程（預設是 256）。</sub>

## 它看什麼

| 規則 | 什麼時候跳脫 | 預設動作 |
|---|---|---|
| `window-flood-agent` | 代理剛執行過 `open`／`osascript`，某個 app 在 20 秒內多了 8 個以上視窗 | 暫停＋通知 |
| `window-flood` | 有代理在跑時，某個 app 在 30 秒內多了 25 個以上視窗 | 暫停＋通知 |
| `window-pileup` | 有代理在跑時，某個 app 在 10 分鐘內多了 60 個以上視窗 | 暫停＋通知 |
| `process-explosion` | 代理底下同時有 256 個以上的子行程 | 暫停＋通知 |
| `spawn-storm` | 代理在 10 秒內啟動 300 個以上的行程 | 暫停＋通知 |
| `disk-floor` | 硬碟剩餘空間低於 2 GB | 暫停＋通知 |
| `disk-drain` | 硬碟剩餘空間在一分鐘內少了 10 GB | 暫停＋通知 |
| `mass-delete` | 10 秒內刪了 500 個以上的檔案（不算 `node_modules`、`.git`、快取） | 暫停＋通知 |
| `outside-writes` | 一分鐘內改了專案以外、受保護資料夾裡 300 個以上的檔案 | 通知 |
| `cpu-runaway` | 代理的行程連續 10 分鐘佔滿 3 個以上的 CPU 核心 | 通知 |

每條規則都是一個附測試案例的小 YAML 檔，見 [docs/RULES.md](docs/RULES.md)（英文）。要改門檻或關掉某條規則，
編輯 `~/.agent-fuse/config.yaml`。

## 「暫停」怎麼運作

- **有裝 hook 的代理（Claude Code、Codex）：** agent-fuse 會停住（`SIGSTOP`）代理啟動的行程，也就是那個
  build、那支腳本、那個失控的迴圈，並擋下代理的下一個工具呼叫，告訴它等你處理。代理本身保持清醒，可以
  說明它剛才在做什麼。
- **`agent-fuse run -- <指令>`：** 給沒有 hook 的代理或腳本用，整個指令一起暫停。
- `agent-fuse resume` 讓一切從停住的地方繼續；`agent-fuse kill <session>` 則把它結束。
- 行程在被停住之前會先記錄到硬碟上，所以就算 agent-fuse 自己當掉，也不會有東西被永遠凍住
  （`agent-fuse doctor` 會找出並處理殘留）。
- 繼續之後，同一條規則要等狀況解除才會再次觸發，不會為同一個問題暫停你兩次。

## 跳脫時你會拿到什麼

- **可能的元兇。** hook 會記住代理最近的工具呼叫（機密會遮蔽），所以通知、`agent-fuse status` 和代理收到
  的阻擋訊息，都會指出最可能是哪個指令造成的（例如「Likely: Bash: `open ~/Desktop/*` (12s before)」）。
  檔案類規則也會列出被動到的資料夾。
- **專案快照。** 跳脫時如果暫停或停止的是 git 專案裡的工作，agent-fuse 會把工作目錄（包括還沒加進 git 的
  檔案）存到 `refs/agent-fuse/snapshots/…`，不會動到你的分支、暫存區或檔案。`agent-fuse snapshots` 會列出
  快照並說明怎麼比對或還原。
- **事件報告。** `agent-fuse report` 會產生最近一次跳脫的 Markdown 報告：哪條規則、可能的元兇、跳脫前
  五分鐘代理的工具呼叫、agent-fuse 做了什麼、之後發生什麼事。家目錄路徑會換成 `~`、機密會遮蔽，可以直接
  貼到 issue（貼之前先讀一遍）。

## 代理關不掉它

被保險絲停住的代理，可能會想把保險絲拆掉。hook 會拒絕這類工具呼叫：執行
`agent-fuse uninstall | resume | kill`、殺掉常駐程式、刪除或覆寫 `~/.agent-fuse`、從代理設定裡移除 hook、
或設定 `disableAllHooks`。改 `config.yaml` 是允許的，但你會收到通知。常駐程式也會發現自己被凍住、被殺掉，
或 hook 不見了。這能擋住意外和天真的繞道，擋不住有心的攻擊者：先寫進檔案、之後才執行的腳本不會被解析。

## 安裝

需要 macOS 13 以上和 Node.js 22 以上。

```bash
npm install -g @inkmoonlab/agent-fuse
agent-fuse install        # 把 hook 加進 Claude Code 和 Codex（會先備份你的設定）
agent-fuse doctor         # 顯示 agent-fuse 在這台電腦上看得到什麼
```

Codex 會在它的 hook 設定裡要你信任新的 hook 一次。之後新的代理工作階段都會受到保護。沒有 hook 的話：

```bash
agent-fuse run -- claude
agent-fuse run -- ./my-long-agent-script.sh
```

## 指令

```
agent-fuse status            工作階段、跳脫（含可能的元兇）和被暫停的行程
agent-fuse resume [session]  讓暫停的工作繼續，並解除對代理的阻擋
agent-fuse kill <session>    永久停止某個工作階段的工作
agent-fuse top [--once]      即時畫面：工作階段，以及每條規則離跳脫還有多遠
agent-fuse report [n]        最近一次（或倒數第 n 次）跳脫的 Markdown 事件報告
agent-fuse snapshots [dir]   跳脫時拍的 git 快照，以及怎麼還原
agent-fuse drill             消防演習：在這台電腦上證明保險絲會跳、會暫停、會擋
agent-fuse log               最近的跳脫和動作
agent-fuse doctor            agent-fuse 在這裡看得到什麼，以及要處理的殘留
agent-fuse restart           升級或改設定後重開常駐程式
agent-fuse rules [--test]    列出規則，或執行它們的測試案例
agent-fuse uninstall         把 hook 移除
```

`agent-fuse drill` 隨時都可以安全執行：它用暫存資料夾和調低的門檻（十幾個睡著的行程、80 個空檔案、
一個 CPU 核心忙幾秒鐘），確認行程真的停住，再用一個用完即丟的狀態資料夾測試你的代理所用的 hook 指令。
它不開任何視窗，也不會塞滿硬碟。

## 在 CI 裡：GitHub Action

代理越來越常在 CI 裡無人看管地跑。把保險絲套在它們外面：一跳脫就殺掉指令、讓這個步驟失敗並加上標註，
同時把事件報告寫進 job summary。

```yaml
- uses: actions/setup-node@v7
  with: { node-version: 24 }
- uses: inkmoonlab/agent-fuse@v0
  with:
    run: ./scripts/run-agent.sh   # 啟動你的代理的指令
    on-trip: kill          # 或 notify（只警告）／pause
    rules: process-explosion,spawn-storm,mass-delete,disk-floor   # 選填
```

輸出：`tripped`、`rule`、`message`、`exit-code`。`on-trip` 只套用在預設會暫停或停止的規則（或你在 `rules`
裡列出的規則）；`cpu-runaway` 和 `outside-writes` 正常的長時間 build 也可能觸發，所以維持只警告。在 GitHub
以外，同樣的選項也能在命令列使用：`agent-fuse run --on-trip kill --fail-on-trip -- <指令>`。

## 當成函式庫

給自己啟動代理的代理框架和測試工具用：

```ts
import { guard } from '@inkmoonlab/agent-fuse';

const agent = spawn('codex', ['exec', task]);
const fuse = await guard({
  pid: agent.pid,                       // 看這棵行程樹（預設：你自己的行程）
  overrides: { 'mass-delete': { gte: 100 } },
  onTrip: t => console.warn(`agent-fuse: ${t.message} (${t.culprit ?? 'cause unknown'})`),
});
// … fuse.heat()、await fuse.nextTrip()、await fuse.resume()、await fuse.kill()
await fuse.stop();                      // 還在暫停的會先繼續
```

預設只用內建規則（不管使用者的設定為何，結果都一樣），不拍快照，也不顯示通知，除非你要求。被看守的行程樹
會出現在 `agent-fuse status`，所以 `agent-fuse resume` 對它們也有效。看守你自己的行程時，暫停的是你的子行程，
不會暫停你的行程本身。

## 支援的平台

| | macOS | Linux | Windows |
|---|---|---|---|
| 行程、CPU、硬碟、檔案事件 | ✅ | 🚧 行程偵測可用（CI 在 Ubuntu 上自我測試過）；檔案事件未測試（[歡迎幫忙](CONTRIBUTING.md)） | — |
| 視窗計數 | ✅（不需要螢幕錄製權限） | — | — |
| Claude Code hook | ✅ | 未測試 | — |
| Codex hook | 🚧 已安裝；還沒用真的 Codex 工作階段確認 | 未測試 | — |
| `run`、函式庫 | ✅ | `run` ✅（CI 自我測試）；函式庫未測試 | — |
| GitHub Action | ✅（每次推送都會自我測試） | ✅（在 ubuntu-latest 上自我測試） | — |
| Gemini CLI／Grok Build hook | 🚧 good first issue | 🚧 | — |

在 macOS 上，一個很小的唯讀輔助程式（`fuse-probe`，`native/darwin` 裡的一支 Swift 小程式）負責計算各 app
的視窗數和列出行程。它以通用二進位（Apple 晶片和 Intel 都能跑）包在 npm 套件裡，從不開視窗，也不需要任何
特殊權限。

## 隱私

所有東西都留在你的電腦上，agent-fuse 不會發出任何網路請求。它的狀態存在 `~/.agent-fuse`（工作階段、上限
約 10 MB 的 JSON lines 事件記錄、它改過的設定的備份）。每個工作階段的工具呼叫記錄只保留最近約 200 筆，只有
你自己讀得到，而且寫入前會先遮蔽機密。

## 參與貢獻

最有用的貢獻是新規則、代理轉接器和 Linux 支援；每一項都是附測試的小型、獨立 PR。見
[CONTRIBUTING.md](CONTRIBUTING.md)（英文）。issue 和 PR 用中文或英文都可以。

## 授權

MIT

<sub>本文翻譯自英文 README；兩者有出入時以英文版為準。</sub>
