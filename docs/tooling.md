# ツール使用詳細

AGENTS.md の「ツール使用に関するガイドライン」の詳細版。

## pnpm

- `npx` や `npm` を利用せず、`pnpm exec` や `pnpm` を使用する。
- `preinstall` の `scripts/only-pnpm.mjs` は `npm_config_user_agent` が `pnpm` と確認できる場合だけ install を許可する。値が欠落・空の場合も判定不能として停止するため、パッケージマネージャ経由で実行する。
- `pnpm-workspace.yaml` の `minimumReleaseAgeExclude` は、指定したパッケージの指定バージョンだけ release-age gate を迂回する。例外を追加するときは対象を限定し、必要性を個別に確認する。
- `pnpm-workspace.yaml` の `overrides` では Hono を監査済みの修正版 `4.13.13`、Vite `8.1.3` を同一メジャーの修正版 `8.1.6`、`fast-uri` を `3.1.9`、`ip-address` を `10.7.4` に固定し、依存元の許容範囲を越える advisory 修正として `minimatch` を `11.0.1`、`glob` を `14.0.6`、`cross-spawn@7` を `7.1.0` に固定している。これらを使う Workflow / Vercel / ESLint の呼び出しは互換性を確認する。依存元が指定するバージョンより優先されるため、更新時は脆弱性修正を含む互換版か確認する。
- Vercel Workflow `5.2.3` は `@vercel/functions@3.10.5` を経由して `@vercel/oidc@4.0.5` を使う。両パッケージの版がそろったため、以前の OIDC 依存辺 override は削除した。`@swc/core`、`cbor-extract`、`koffi`、`protobufjs` の install scripts は明示的に拒否する。`protobufjs` の `postinstall` は依存元の版指定を確認して警告するだけで、公開済みの `index.js` / `src/` ランタイムを生成しない。
- Workflow SDK / Vercel CLI の依存で検出された脆弱性を修正するため、`undici` 7 は `7.30.1`、6 は `6.29.1`、`nanoid` 5、`zod` 3 / 4、`body-parser` 2、`qs` 6 はパッチ済み版へ固定し、`devalue` は `5.9.3` に固定する。`zod@3` を要求する Vercel CLI のスキーマは `passthrough()` / `extend()` など v4 互換 API を使うことを確認して v4 に統一した。nanoid 3 など別majorの利用箇所には適用しない。
- Vitest coverage は SDK が生成する `src/app/.well-known/workflow/**` だけを集計対象から除外する。`src/workflows/**` などアプリ側の Workflow 実装は従来どおり計測する。
- Coverage は `scripts/coverage-classification.json` にSDK生成Workflowと型宣言以外のsrc内各JS/TSファイルを高・低のいずれかに登録する。カバレッジ計測から除外する `src/components/ui/**`、`src/lib/db/index.ts`、`src/lib/db/migrations/**` も分類が必要。原則は高重要度とし、各ファイルでステートメント100%を要求する。低重要度は合算75%を要求する。停止時に利用者体験への影響が小さいものに限定する。補助表示、一般利用者のニュース閲覧・更新を妨げない内部DB閲覧画面、個別のニュース取得元専用処理、ブックマークの閲覧・保存を妨げない任意の傾向分析操作などが該当する。取得元が1つ停止しても他の取得元の更新は続き、傾向分析が停止してもブックマークは使える。共通RSS/Atom解析、取得元レジストリ、取得全体の制御は高に分類する。記事表示、主要操作、共通レイアウト、更新結果・エラー表示に関わる部品も高にする。未分類・重複・古いパスはVitest設定読込時と `scripts/check-coverage-tiers.mjs` が拒否するため、新規ファイルは分類登録なしでテストを通過できない。
- 高重要度ファイルで計測された全分岐アームの評価台帳は `scripts/branch-arm-assessments.json`。各行にpriority (high/medium/low)、影響、根拠、source context、review statusを記録する。priorityは失敗影響の静的判定、coveredは最新coverageでテストがそのarmを通過した事実で、別々に扱う。現在のcoverage report内の照合にはfile/key/indexを使い、source contextに結び付けたstable IDで台帳評価を追跡する。source locationが欠けるarmは親行へ割り当てず、diagnosticとして表示する。`node scripts/report-branch-priorities.mjs` は未カバーarmを表示し、`node scripts/report-branch-priorities.mjs --all` はカバー済みを含む全armを表示する。`scripts/branch-priorities.json` の行範囲分類は台帳移行時の比較用で、現行の個別評価の正本ではない。`node scripts/check-coverage-tiers.mjs` は高分岐100%、中分岐95%、低分岐75%を検証する。低重要度グループには低分岐を含め、低ファイルのステートメント75%と低分岐75%は別メトリクスとして判定する。高ファイルのステートメント100%（各ファイル）も従来どおり検証する。
- ESLint も SDK が生成する `src/app/.well-known/workflow/**` を除外する。アプリ側 Workflow 実装はLint対象に含める。
- `pnpm run build` 後の `postbuild` は Workflow SDK `5.2.3` が生成する `src/app/.well-known/workflow/v1/config.json` の `workflows.maxDuration` を300秒に固定する。Vercel adapter はこの値を Workflow 関数の `maxDuration` として使うため、送信枠の自動回収期限が実行上限を超えないようにする。SDK版・生成設定・Vercel adapterの読み込み契約が変わった場合は、スクリプトがビルドを失敗させる。上限を変更する場合は、Workflow 生成成果物で反映を検証してから pin 値と送信枠回収期限を一緒に更新する。
- Gemini送信所有権はWorkflow stepの300秒上限+60秒margin（360秒）、明示的に60秒制限されたrequest経路は60秒+60秒margin（120秒）後に限り、認識済みmarkerとVercel deployment IDを持つ所有者を次の処理が回収できる。DB時刻による回収期限のため、実行中のDB時計の前進が60秒以内であることを前提とする。旧形式・unknown・marker/deployment ID欠落の所有者は時間だけでは解放しない。`docs/gemini-rate-limit-recovery.md` に詳細と運用上の限界を記載する。
- `/api/refresh-jobs` のGET/POSTは、held jobが既知のWorkflow run IDを持つ `needs_reconciliation` 状態なら、一回だけterminal-run自動reconcileを試す。Workflowの終端状態を確認し、sourceに `executing`/`unknown` がなく、candidate batchに `pending`/`running`/`result_ready`/`unknown` がない場合だけ完了化する。候補処理の再実行はせず、terminal runでも未終端candidate batchや結果不明checkpointが残ればslotを保留する。run IDのない `enqueue_unknown` 等も自動回復しない。

## Turso schema migrations

- `pnpm run db:push` and direct `drizzle-kit push` are intentionally disabled. `drizzle-kit push` diffs the whole remote database against `src/lib/db/schema.ts` and may propose dropping remote tables that are not declared locally.
- Create an explicit migration with `pnpm run db:generate`, review its SQL, verify the target database, then apply it with `pnpm run db:migrate`. The guarded migration command loads Turso credentials from the environment or `.env.local`, checks only unapplied migrations against an additive-only allowlist (`CREATE TABLE`, `ALTER TABLE ... ADD COLUMN`, and `CREATE INDEX`), and refuses when the remote migration ledger cannot be matched to this repository.
- When the remote database has a separate migration ledger, `pnpm run db:migrate` correctly refuses to guess. To apply one reviewed additive migration in that case, run `pnpm run db:apply-additive -- <journal-migration-tag>`. This validates and applies only the named SQL file in one transaction; it never changes the shared `__drizzle_migrations` table. Record that the migration was applied separately: normal `db:migrate` may continue refusing until the shared ledger history is reconciled. Do not replay the same file through Drizzle.
- Direct `drizzle-kit migrate` is also disabled; use the guarded command. Historical migrations may contain destructive SQL, so only pending migrations are checked.
- The production drift check compares declared tables and required columns with the live schema and reports undeclared tables outside its reviewed host-specific allowlist. Every normal push requires both Turso credentials and blocks on connection errors, an unapproved database host, or detected drift; ref-deletion-only pushes skip all pre-push checks. It does not compare extra columns, indexes, or migration-ledger history. The script passes its Node.js code through a quoted heredoc so shell metacharacters cannot trigger command substitution. Only `news-watch-ponkansh.aws-ap-northeast-1.turso.io` is an approved production host; a fixed reviewed inventory of unrelated existing tables is allowed there. Unknown tables and the same names on any other host remain drift. It never recommends `drizzle-kit push`.

## sudo（非対話環境）

- 非対話環境のため `sudo` は直接使えない。代わりに `lxqt-sudo` で GUI パスワードポップアップを raise する。使用例: `lxqt-sudo <command>`. チェーンする場合は一時スクリプトにまとめて渡す。

## `rtk` CLI プロキシ

この環境では `rtk` というCLIプロキシが `/home/shunki/.local/bin/rtk` にインストールされている。`rtk` はコマンド出力をLLM向けにフィルタリング・要約するラッパーであり、以下の挙動に注意すること。

- **`rtk <command>` は出力をトークン最適化する**: ビルドログやテスト出力が自動的に短縮・グループ化される。エラーの詳細や警告の全文が必要な場合は生出力を使うこと。
- **生出力が必要な場合**: `rtk run <command>` を使用する（フィルタリングなし、素の出力）。
  - 例: `rtk run pnpm run build`（Webpackを使う本番ビルドの完全なログを取得）
  - 例: `rtk run pnpm exec vitest run`（テストの完全な出力を取得）
- **未知のツール・コマンドで出力が期待と異なる場合**: まずそのツールの仕様を調査すること。`rtk` 自体のヘルプは `rtk --help` で確認可能。繰り返し同じコマンドを再実行せず、`@explorer` や `@librarian` に委譲して仕様を確認してから使用する。
- **`rtk` の主要サブコマンド**:
  - `rtk run <cmd>`: 生実行（フィルタリングなし）
  - `rtk proxy <cmd>`: フィルタリングなし＋使用状況追跡
  - `rtk pipe`: 標準入力から読み取りフィルタリング
  - `rtk next` / `rtk vitest` / `rtk git` など: 各コマンドのラッパー（出力最適化あり）

## スモークテスト（scripts/smoke-test.sh）

- `pnpm run build`（Webpack）と `pnpm start` の後に `/` を curl し、RSC レンダリングエラー（cookie 書き込み等）を検出する。Vercelの既定ビルドも `package.json` の `build` スクリプトを使う。
- 実行: `bash scripts/smoke-test.sh`（pre-push で `src/` 変更時に自動実行）
- 判定は HTTP 200 ではなく、本文に `E{"digest"` が無いこと・ログに `Cookies can only be modified` が無いこと・`News Watch` 見出しが描画されること。
- ポート占有の事前チェック: 起動前に `ss -tlnp` で `SMOKE_PORT`（既定 3100）の LISTEN を検出したら即座に失敗する。`pnpm start` は `next-server` を子プロセスとして生成するため、過去の実行で孤児化したサーバーが残っていると**古いビルドに対して検証して偽の失敗**（`page did not render`）が出る。`lsof -i :3100` で確認し、`pkill -f next-server` で掃除すること。
- 孤児プロセスの防止: サーバーは `setsid` で新規プロセスグループとして起動し、終了時（trap）にプロセスグループ単位（`kill -- -$PID`）で kill する。`next-server` が孤児として残りポートを占有することを防ぐ。

## CI（.github/workflows/ci.yml）

- GitHub Actions で lint / type-check / vitest / カバレッジ Tier / spec 参照 / スモークテストを実行。
- フックは `--no-verify` で迂回できるため、CI が非迂回の検査層となる。
- pre-commit の formatter は `pnpm-lock.yaml` を除外し、依存ロックファイルには `secretlint` を実行する。Vitest と `@vitest/coverage-v8` は同じバージョンに固定する。

## 定期依存監査・更新

- `bash scripts/dependency-maintenance.sh` は承認済み `origin/master` を `.dependency-maintenance/work/` 内の一時ディレクトリに clone し、監査後に宣言済みのバージョン範囲内で依存を更新する。一時 clone は終了時に削除される。作業 clone、排他 lock、pnpm の cache/state、Corepack cache は `.dependency-maintenance/` 以下に保存する。pnpm store は既存の設定（このホストでは `/srv/pnpm-store/v11`）を使う。pre-push の他の検査と並行する Vitest のメモリ競合を抑えるため、テスト worker は1つに制限する。通常の `pnpm audit`、security-check、pre-commit、pre-push を通過した lockfile 更新だけを `origin/master` に push する。範囲内に更新がない場合や監査・検証・本番DB drift検査に失敗した場合は push しない。
- ローカルcronを毎週月曜 09:17 JST に動かす場合は、ホストのcronタイムゾーンを JST に設定し、次の行を `crontab -e` に登録する。

  ```cron
  17 9 * * 1 umask 077; /usr/bin/mkdir -p /home/shunki/working/news-watch/.dependency-maintenance && PATH="$HOME/.local/bin:/usr/bin:/bin" /bin/bash /home/shunki/working/news-watch/scripts/dependency-maintenance.sh >>/home/shunki/working/news-watch/.dependency-maintenance/dependency-maintenance.log 2>&1 # news-watch-dependency-maintenance
  ```

- 実行には GitHub への非対話 SSH 読み書き、Node.js `24.22.1`、pnpm `11.9.0`、Git hooks に必要なローカル認証情報が必要。ログは `.dependency-maintenance/dependency-maintenance.log` に追記する。
