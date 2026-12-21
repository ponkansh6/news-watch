# Git Hooks 対処ルール詳細

AGENTS.md の「Git Hooks の対処ルール」の詳細版。コミット / push 時にフックの warning や error が発生した場合は本ファイルを参照する。`--no-verify` / `HUSKY=0` での bypass は禁止。

## pnpm install script の許可設定

`pnpm-workspace.yaml` では `@swc/core` と `cbor-extract` の install script を許可せず、Workflow SDK が要求する `@vercel/oidc` は `@vercel/functions@3.10.4` の依存に限って `4.0.3` に固定している。設定を変更した場合は `docs/tooling.md` と本節を同期する。

## pre-push warning: `src/ files changed but tests/ was NOT updated`

- **発生条件**: `src/` 配下のファイルを変更してコミットし、push したときに、対応する `tests/` 配下のテストファイルが変更・追加されていない場合に出力される。
- **対処**: 変更内容に応じて以下のいずれかを行う:
  - **新規モジュールを追加した場合**: `tests/` に対応するユニットテストを作成する（例: `src/lib/news/xtech.ts` → `tests/news/xtech.test.ts`）
  - **既存モジュールに変更を加えた場合**: 既存テストケースを確認し、必要に応じてテストを追加・更新する
  - **テスト不要と判断した場合**: 該当するテストファイルにテストケースを追加するか、既存テストが変更をカバーしていることを確認する（例: 設定変更のみ、型定義のみの変更など）
- **注意**: warning が表示されても push 自体は成功するが、テスト欠落のシグナルとして必ず対処すること。push 完了後に改めてテストを追加し、別コミットとして push してもよい。

## pre-push のブロックチェック詳細

いずれかが error で終了すると push がブロックされる。

Phase 1 はレーン A（preflight、静的検査、format、security、必要時の smoke）を実行後、レーン B（unit + coverage）を順に実行する。CPU・メモリ競合でテストが不安定になるのを避けるためレーンを重ねず、レーン A が失敗しても診断を揃えるためレーン B を実行する。レーン B の `node scripts/check-coverage-tiers.mjs` が重要度別カバレッジ閾値を強制する。

1. **`scripts/check-spec-refs.sh`** — spec.md 内の `src/` / `tests/` ファイル参照が実在するか検証。腐敗した参照（stale reference）があると失敗する。
   - 対処: spec.md の参照と実際のファイルパスを同期させる。
2. **`pnpm exec vitest run tests/db/schema-consistency.test.ts`** — ローカル in-memory DB でのスキーマ整合性テスト。
   - 対処: `src/lib/db/schema.ts` とマイグレーション / テストの同期を確認する。
3. **重要度別カバレッジ検証**（`src/`、テスト、分類manifest、カバレッジ設定変更時）— `vitest run --coverage` 後に `node scripts/check-coverage-tiers.mjs` を実行する。ステートメントは高重要度100%（ファイルごと）、低重要度75%（合算）。分岐は高100%、中95%、低75%。低重要度グループには既存の低重要度ファイルと高ファイル内の低優先度分岐が含まれ、ステートメントと分岐は別々に閾値判定する。評価台帳は `scripts/branch-arm-assessments.json`。高は認証・データ整合性・更新停止や重複・課金制御、中は記事取得や内容・通常操作・復旧可能な失敗、低は補助表示・ログ・軽微なフォールバックを基準に分岐ごとに分類する。`node scripts/report-branch-priorities.mjs` は未カバー分岐、`node scripts/report-branch-priorities.mjs --all` は全分岐を表示する。分類manifestは `scripts/coverage-classification.json`。SDK生成Workflowと型宣言以外のsrc内JS/TSファイルは高または低に明示登録する。計測除外ファイルも分類は必要で、Vitest設定読込時の検査で未分類を拒否する。Vitest計測除外はSDK生成workflow、型宣言、`src/components/ui/**`、`src/lib/db/index.ts`、`src/lib/db/migrations/**`。アプリ側Workflow実装は計測対象に含める。
   - 分岐カバレッジの未達は不足アームにテストを追加して解消する。検証コマンドは `pnpm exec vitest run --coverage && node scripts/check-coverage-tiers.mjs`。全分岐の内訳は `node scripts/report-branch-priorities.mjs --all` で確認する。
   - 対処: 未達のモジュールにテストを追加する。新規ソースの分類もmanifestに追加する。検証コマンド: `pnpm exec vitest run --coverage && node scripts/check-coverage-tiers.mjs`。分岐優先度の確認コマンド: `node scripts/report-branch-priorities.mjs`
4. **`pnpm exec eslint src/`** — Server Action 境界の静的検査（`@sbougerel/next-use-client-boundary/props-must-be-serializable` が RSC→Client 境界の非シリアライズ可能 props を検出）。SDK 生成の `src/app/.well-known/workflow/**` は除外し、アプリ側 Workflow 実装は検査する。
   - 対処: エラーを修正するか、意図的な場合は eslint-disable コメントに理由を添える。
5. **`bash scripts/smoke-test.sh`**（`src/` 変更時のみ・約30秒）— `pnpm run build`（Webpack）と `pnpm start` の後に `/` を curl し、本文に RSC エラーダイジェスト（`E{"digest"`）や `Cookies can only be modified` が無いことを検証。HTTP 200 は成功判定に使わない（壊れた状態でも 200 が返るため）。
   - 対処: ビルドエラーや RSC レンダリングエラーを修正する。
   - 注意: `port ... already in use` で失敗した場合は、前回実行から孤児化した `next-server` が `SMOKE_PORT`（既定 3100）を占有している。`lsof -i :3100` で確認し `pkill -f next-server` で掃除してから再実行する（詳細は `docs/tooling.md` のスモークテスト節を参照）。
6. **本番スキーマ drift 検出**（通常の push ごとに実行）— `scripts/check-prod-schema.sh` が接続先 Turso DB とローカルの宣言済みスキーマを読み取り専用で比較する。認証情報の不足、接続失敗、スキーマ差分のいずれも push を止める。
   - `TURSO_DATABASE_URL` と `TURSO_AUTH_TOKEN` を環境変数または `.env.local` に設定する。ref 削除のみの push は Git hook の他検証と同様、この検査もスキップする。Node.js コードは quoted heredoc で渡してシェル展開を防ぐ。承認済み本番Turso host `news-watch-ponkansh.aws-ap-northeast-1.turso.io` 以外は接続前に拒否し、そのhostに限りレビュー済みの既存非News Watchテーブル名だけを許容する。他hostやinventory外のテーブルは引き続きdriftとして失敗する。
   - 検査は宣言された全テーブルの存在と必須カラム、および許可リスト外の余剰テーブルを比較する。余剰カラム、index、migration ledger の履歴照合は行わない。対処: 接続先を確認し、`pnpm run db:generate` で作成した SQL migration をレビューしてから、通常は `pnpm run db:migrate` で適用する。このコマンドは未適用 migration にテーブル作成・カラム追加・インデックス作成以外が含まれる場合や、migration ledger を照合できない場合は適用を拒否する。DB の migration ledger が別履歴の場合は、レビュー済みの追加 migration 1件に限り `pnpm run db:apply-additive -- <journal-migration-tag>` で原子的に適用できる。このコマンドは共有 ledger を更新しないため、履歴の不一致を記録しておく。履歴を照合するまで通常の `db:migrate` は引き続き拒否される場合がある。
   - **禁止**: `drizzle-kit push` はローカル schema に宣言されていない既存テーブルを削除候補にする。`pnpm run db:push` と直接の `drizzle-kit push` は無効化している。直接の `drizzle-kit migrate` も無効化している。

## pre-commit warning: `spec.md` 未更新

- **発生条件**: `src/` または `tests/` 配下を変更したコミットを作成しようとしたとき、`openspec/specs/news-watch/spec.md` が更新されていない場合に出力される。
- **対処**: 変更内容を spec.md に反映する。具体的には以下を確認する:
  - 新規モジュールを追加した場合 → `Technology Stack` のソース一覧に追記
  - 既存モジュールに変更を加えた場合 → 該当する仕様・データモデル・アーキテクチャ記述を最新化
  - 環境変数を追加/削除した場合 → 環境変数のセクションを更新
- spec.md はプロジェクトの設計意図を文書化する唯一の仕様書であり、変更との乖離は保守性を損なうため、必ず同期すること。

## pre-commit の実行内容と error 時の対処

pre-commit は以下を順に実行する:

1. `pnpm run lint:fast` — oxlint による静的解析
2. `pnpm exec tsgo --noEmit` — TypeScript 型チェック
3. `pnpm exec lint-staged` — ステージングファイルへの自動修正・関連テスト実行
   - `*.{ts,tsx}` → `oxfmt --write` + `vitest related --passWithNoTests`（関連テストが失敗すると error）
   - `*.{js,jsx,mjs,cjs,mts,cts,json,md,css,yaml,yml}` → `oxfmt --write`。`pnpm-lock.yaml` は Oxfmt が対象外にするため formatter の対象から除外するが、`secretlint` は実行する
4. `bash scripts/check-spec-update.sh` — spec.md 未更新の warning（ブロックしない）

- **warning 全般**: lint-staged が oxfmt の自動修正を行った場合、修正ログや警告が出力されることがある。これらは原則自動対処されるため、手動介入は不要。
- **error 時**: 1〜3 のいずれかが **error** で終了した場合はコミットがブロックされる。エラーメッセージを読み、原因を特定して修正してから再コミットすること。
