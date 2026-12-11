# AIエージェントからプラグインを掲載申請する

`@line-harness/plugin-market-mcp` を使うと、Claude Code などのAIエージェントに「このプラグインをマーケットに出して」と頼むだけで、点検・申請文づくり・申請まで進められます。

## 接続

```bash
claude mcp add line-harness-plugin-market -- npx -y @line-harness/plugin-market-mcp
```

申請（Issue作成）には [GitHub CLI](https://cli.github.com/) のログイン（`gh auth login`）が必要です。点検と下書きだけならログイン不要です。

## ツール

| ツール | 内容 |
| --- | --- |
| `plugin_market_check` | ソースリポジトリを読み取り専用で点検（LICENSE・README・停止手順・確認モード・SDK固定） |
| `plugin_market_validate` | 申請内容の検証（必須項目・SDK/本体バージョン・秘密情報の混入） |
| `plugin_market_submit` | 申請Issueを作成。`confirm=false`（既定）は下書きを返すだけ。`confirm=true` で公開Issueを作成 |
| `plugin_market_list` | 申請Issueの一覧と状態 |

## 依頼の例

> このリポジトリのプラグインをL Harnessプラグインマーケットに申請して。まず点検して、直すところがあれば教えて。申請文は見せてから送って。

申請は公開Issueになります。エージェントは `confirm=true` にする前に、必ず申請文を作者に見せてください。APIキーや顧客データは含めないでください（検証ツールが長いトークン等を検出します）。
