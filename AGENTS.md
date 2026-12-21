## 安全に関するルール

- 推論が反復・ループ・スタックしている場合、またはプレースホルダー（「思考中...」等）や繰り返しのフィラー出力が続く場合は、直ちに停止し同じユーザーリクエストを最初から再処理すること。部分的な出力を継続しないこと。

## Git Hooks の対処ルール

Husky + lint-staged により pre-commit / pre-push フックが強制実行される。**error で終了するチェックは push / commit をブロックする**ため必ず修正すること。warning はブロックしないが、テスト欠落・仕様乖離のシグナルとして必ず対処すること。

**フックの bypass は禁止**: `git --no-verify` / `git commit -n` / `HUSKY=0` / `git -c core.hooksPath=...` / `GIT_CONFIG_PARAMETERS`・`GIT_CONFIG_KEY_N` 経由の hooksPath 注入はすべて禁止。技術的にも `~/.local/bin/git` ラッパーによりブロックされている。詳細な対処手順は `docs/git-hooks.md` を参照。

### 権限昇格

- ユーザーが依頼・許可した操作が sandbox の権限制限で失敗した場合、その操作だけを `sandbox_permissions=require_escalated` で再実行する。昇格範囲は必要最小限にし、sandbox や承認の永続設定は変更しない。
- ネットワーク接続や loopback を必要とする検証ゲート・integration test・smoke test が sandbox 制限で失敗した場合も、失敗した対象コマンドだけを `require_escalated` で再実行する。昇格が拒否された場合は拒否理由と未完了項目を記録して止め、bypass はしない。
- 依頼に通常の `git push` が含まれる場合は `git push` を最初から `require_escalated` で実行する。`--force` / `--force-with-lease` や ref 削除は別途明示指示が必要。
- **承認済みpush先**: ユーザー確認済みの送信先は `origin` (`git@github.com:ponkansh6/news-watch.git`) の `master` で、この宛先への通常pushはユーザーの明示依頼時に許可されている。他のremote/branchには適用しない。

### pre-push のブロックチェック

1. **`scripts/check-spec-refs.sh`** — spec.md 内の `src/` / `tests/` ファイル参照の実在検証。腐敗した参照があると失敗 → spec.md の参照と実パスを同期する。
2. **`pnpm exec vitest run tests/db/schema-consistency.test.ts`** — ローカル in-memory DB でのスキーマ整合性 → `src/lib/db/schema.ts` とマイグレーション / テストを同期する。
3. **カバレッジ検証**（`src/`、テスト、分類manifest、カバレッジ設定変更時）— spec.md §7.1 の高重要度100%（ファイルごと）、低重要度合算75%を検証。原則は高重要度とする。停止時の利用者体験への影響が小さいものだけを低重要度に分類する。対象は補助表示、一般利用者のニュース閲覧・更新を妨げない内部DB閲覧画面、他の取得元の更新が続く個別ニュース取得元専用処理、ブックマークの閲覧・保存を妨げない任意の傾向分析操作などに限る。共通RSS/Atom解析、取得元レジストリ、取得全体の制御は高とする。SDK生成Workflowと型宣言以外のsrc内JS/TSファイルは、計測除外も含め高・低のいずれかに明示登録する。ローカル検証: `pnpm exec vitest run --coverage && node scripts/check-coverage-tiers.mjs`
4. **本番スキーマ drift 検出**（`.env.local` に Turso 認証がある場合のみ）— `scripts/check-prod-schema.sh` が本番 Turso DB と `schema.ts` を比較する。`drizzle-kit push` はローカル schema にない既存テーブルを削除候補にするため使用禁止。接続先を確認し、`pnpm run db:generate` で作成した SQL migration をレビューしてから、履歴が一致する DB は `pnpm run db:migrate` で適用する。別履歴の DB には `pnpm run db:apply-additive -- <journal-migration-tag>` でレビュー済みの追加 migration 1件だけを原子的に適用できる。このコマンドは共有 migration ledger を変更しないため、通常の `db:migrate` は履歴を照合するまで拒否される場合がある。どちらも `CREATE TABLE` / `ALTER TABLE ... ADD COLUMN` / `CREATE INDEX` 以外は拒否する。

### pre-commit の実行内容

1. `pnpm run lint:fast` — oxlint による静的解析
2. `pnpm exec tsgo --noEmit` — TypeScript 型チェック
3. `pnpm exec lint-staged` — `*.{ts,tsx}` → `oxfmt --write` + `vitest related --passWithNoTests`（関連テスト失敗で error）/ `*.{js,jsx,json,md,mjs,cjs}` → `oxfmt --write`
4. `bash scripts/check-spec-update.sh` — spec.md 未更新の warning（ブロックしない）

- **docs/ との同期**: フック実装（`.husky/`・`scripts/check-*.sh`）やツール構成を変更した場合は、`docs/git-hooks.md`・`docs/tooling.md` も必ず更新する。

## リソース制約

- **subagent 並行実行(最大3つ)**: 同時に実行するエージェントは最大3つまで。

## ツール使用に関するガイドライン

- `npx` や `npm` を利用せず、`pnpm exec` や `pnpm` を使用してください。`preinstall` の `scripts/only-pnpm.mjs` により技術的にもブロックされます。
  - 定番の `pnpm dlx only-allow pnpm` は**使わないこと**。`pnpm dlx` は子プロセスの `npm_config_user_agent` を `pnpm/...` に上書きするため、npm から呼ばれても only-allow は 常に "pnpm" を検出し一度もブロックしません（実測で確認済み）。npm install は `pnpm-workspace.yaml` の `overrides`（postcss の脆弱性ピン）を無視するため、このガードが外れると脆弱性ピンが黙って失われます。
- **sudo を要する操作**: 非対話環境のため `sudo` は直接使えない。代わりに `lxqt-sudo` で GUI パスワードポップアップを raise する。使用例: `lxqt-sudo <command>`. チェーンする場合は一時スクリプトにまとめて渡す。
- **`rtk` CLI プロキシ**（`~/.local/bin/rtk`）: コマンド出力をトークン最適化するラッパー。エラー詳細が必要な場合は `rtk run <command>` で生出力を取得する。詳細は `docs/tooling.md` を参照。

## 委譲に関するルール

- Orchestratorは自らコマンド実行を行わない。
- orchestratorが自ら直接編集や探索を行うのではなく、以下の判断基準に従って各agentに積極的に委譲すること：
  - **コード探索・ファイル検索・ファイル内容の読み取り** → `@explorer` に委譲（可能な限りorchestrator自身での `read` を避け、探索・要約を任せること）
  - **外部ライブラリ調査** → `@librarian` に委譲
  - **アーキテクチャ判断・コードレビュー・複雑なデバッグ** → `@oracle` に委譲
  - **UI/UXデザイン・見た目の実装** → `@designer` に委譲
  - **明確な実装作業（複数ファイル跨ぎ含む）** → `@fixer` に委譲
- 単一ファイルの軽微な編集以外は、まず「この作業を委譲できるagentがいるか？」を検討してから実行に移ること
- **依頼単位は小さく保つ**: 1 回の委譲は「1 つの明確な成果物」を単位とし、単位を大きくし過ぎないこと。関心事が混在する場合は分割して別 agent に委譲する。
- **コンテキスト過剰蓄積を防ぐため積極的に新設する**: 既存 agent の context が膨張し続ける場合は同じ役割を抱え込まず、目的特化した新しいサブエージェントを新設して責務を分離する。長大な履歴の再利用より、単位を絞った新規セッションへの再委譲を優先する。
- `@fixer` への委譲時は、自分が既に持っているコンテキスト（ファイル内容など）をpromptに含めて再読込コストを削減すること
- **テスト実装とテスト実行は分離する**: テストの実装は `@fixer` に委譲し、テストの実行・検証は Orchestrator 自身が行う。サブエージェントが自分の実装したテストを自ら実行して検証結果を報告する運用は禁止し、Orchestrator が検証ゲート（lint, type-check, test, coverage, spec-refs, smoke-test）を走らせて結果を確認する。
- **実装内容の一致確認**: サブエージェントの実装完了時は、Orchestrator が実装内容（変更差分・成果物）と委譲時の指示内容が一致していることを確認する。乖離があった場合は、指摘して修正を再委譲してから検証ゲートを通過させる。
- **`@oracle` は見解の提示のみを行う**: `@oracle` は設計判断・アーキテクチャ評価・レビュー・デバッグ方針などの「見解」を返すことに限定し、自ら手を動かした調査（コマンド実行、コードの実行・修正、ファイル漁り）を行ってはならない。根拠となるコードや実行結果が必要な場合は、Orchestrator が事前に収集して委譲時に渡すか、データ取得そのものは `@explorer` / `@librarian` に委譲する。

## 実行モードに関する指示

- ToDoタスクを実行する際は、各ステップごとにユーザーに「続けますか？」などの確認を求めず、最後まで一括して自律的に実行してください。
- 軽微な修正や次のステップへの移行は、ユーザーの明示的な承認を待たずに連続してツール（ファイル編集、コマンド実行など）を呼び出してください。
- すべてのプロセスが完了するか、重大な競合・エラーが発生して進行できない場合のみ、最終結果とともに確認を求めてください。
- ToDoの実行という指示は、全ステップの自動実行に対する事前承認を意味します。

## プロジェクト知識

技術スタック・アーキテクチャ・スコアリング・データモデル・環境変数などの詳細は、
仕様書 `openspec/specs/news-watch/spec.md` を唯一の参照先とする。
AGENTS.md には重複記載しない（乖離防止）。変更時は spec.md を必ず更新すること
（pre-commit フック `scripts/check-spec-update.sh` が未更新を警告する）。

<internal_reminder>!IMPORTANT! Scheduler workflow: plan/dependencies → dispatch background specialists → track task IDs → wait for hook-driven completion → reconcile terminal results → verify. Do not poll running jobs, consume running-job output, or advance dependent work. !END!</internal_reminder>
