---
title: News Watch
status: Active
version: 1.0.3
created_at: 2026-06-01
updated_at: 2026-11-12
authors: [shunki]
---

# Specification: News Watch

## 1. Executive Summary

- **Problem Statement**: Users need a centralized way to aggregate, score, and browse news articles from multiple sources, filtered by keyword relevance and technical usefulness.
- **Target Users**: Engineers and tech enthusiasts tracking news by keyword.
- **Success Metrics**: Articles are scored along three dimensions (relevance, usefulness, recency) with a composite score, and users can browse sorted/filtered results.

## 2. Scope

### 2.1 In Scope

- Fetching news from multiple external providers (Zenn, Qiita, Tech Blog, @IT, CodeZine, ZDNet Japan, 日経クロステック, クラウド Watch, Hatena Bookmark IT hotentry/entrylist feeds)
- User-triggered fetch via `/api/fetch-news` button on dashboard (manual cron via Vercel scheduled deployments supported)
  - Scheduled/API callers require Bearer token authentication (CRON_SECRET); interactive browser requests use HTTP Basic Auth (ADMIN_BASIC_AUTH_USER / ADMIN_BASIC_AUTH_PASSWORD)
- Aggregate news view across the nine registered sources, plus a durable background refresh that reports per-source progress
- LLM-based relevance scoring + LLM-based usefulness scoring + algorithmic recency scoring
- Japanese summary generation (20-40 characters)
- Dashboard display with sort/filter capabilities
- SQLite persistence via Drizzle ORM
- Admin database viewer with Basic Auth protection (username + password)

### 2.2 Out of Scope

- Real-time streaming of news (polling/scheduled fetch is used instead)
- User accounts or personalized feeds (currently global)
- Complex user interactions with article content (read-only display)
- Multi-language support beyond Japanese summaries

## 3. Functional Requirements

### 3.1 News Fetching & Processing

#### FR-001: Trigger Fetching

- **Priority**: Must
- **Acceptance Criteria**:
  - Given the user is on the dashboard page
  - WHEN the user clicks the fetch button
  - THEN the system triggers a background fetch via the `/api/fetch-news` endpoint
  - AND the fetch status is indicated to the user
  - AND Hatena's `hotentry` and `entrylist` feeds fail independently: a fetch or parse failure yields no items for that feed while preserving items and input order from the other successful feed
  - AND the client accepts a fetch response only when the HTTP response is successful, the JSON body has `ok: true`, and `results` is an array whose entries have a finite numeric `fetched` and an `errors` string array; `saved` is optional but must be a finite number when present
  - AND scoring failures are reported separately in each result's optional `scoringErrors` string array only when every article selected for scoring fails to receive an LLM score; partial scoring success does not show a scoring error, even if database persistence fails, while preserving the fetch response; the dashboard visibly labels full scoring failures as 採点エラー and shows a safe retry message without exposing provider exception details
  - AND interactive fetch requests that advertise `Accept: application/x-ndjson` receive newline-delimited progress events over the same POST response, while callers without that header retain the JSON response contract
  - AND streaming progress reports the current fetch/select/score/cleanup stage and monotonically increasing completed/failed scoring counts no more often than needed, with a two-second heartbeat; the final result event preserves the standard fetch result payload
  - AND the dashboard reads progress events from the original request, shows scoring completed/target/failed counts, applies the final result, then awaits `invalidateArticlesAfterFetch` with a short-lived, purpose-limited HMAC capability issued only after an authenticated fetch; the action verifies its signature and expiry before immediately expiring the `articles` cache tag with `updateTag("articles")` and refreshing the dashboard once
  - AND incoming article IDs or source-filter changes do not clear the active fetch progress state before the API and route refresh finish
  - AND the capability signing key uses `CRON_SECRET` when configured, otherwise derives a 32-byte key from the Basic Auth password with PBKDF2-HMAC-SHA256 and 310,000 iterations using a purpose- and username-specific salt
  - AND malformed or interrupted streams and failed cache invalidation show an error without claiming the refreshed list is current
  - AND a non-success HTTP response or malformed response is shown as a fetch error and does not refresh the dashboard
  - AND the streaming fetch route does not rely on cache revalidation registered after its response begins; requests using the legacy JSON response expire the `articles` cache tag with `revalidateTag("articles", { expire: 0 })` before responding, preserving cron compatibility
  - AND after a successful fetch response, the client refreshes the dashboard once, and that first refreshed view includes newly saved articles that meet the display criteria without requiring another fetch operation

#### FR-002: Data Processing with Scoring

- **Priority**: Must
- **Acceptance Criteria**:
  - WHEN news is fetched
  - THEN each article is scored along three dimensions:
    - Relevance (10%): LLM judges NTT Group relevance (0-10)
    - Usefulness (60%): LLM judges technical/engineering value (0-10)
    - Recency (30%): Algorithmic score — within 1 day=10, 3 days=8, 7 days=6, 14 days=4, 30 days=2, older=0
  - AND the weighted composite score (`relevance×0.1 + usefulness×0.6 + recency×0.3`) is stored
  - AND a 20-40 character Japanese summary is generated by the LLM
  - AND the enriched data is saved into the local SQLite database
  - AND if a user preference profile exists (`preference_profiles`), the profile is injected into the LLM scoring prompt and `usefulness` is adjusted within ±2 points only

### 3.2 Article Display

#### FR-003: Dashboard View

- **Priority**: Must
- **Acceptance Criteria**:
  - WHEN the user visits the home page
  - THEN the system renders a list of articles sorted by score or date
  - AND each article shows title, source, score (with tier-based styling), and summary
  - AND the article feed presents title and summary as the primary reading content, with score, source, publication date, keyword, and scoring reason as clearly grouped secondary metadata
  - AND article metadata wraps on narrow screens without horizontal overflow, and score details remain keyboard accessible
  - AND dashboard, bookmarks, and shared page headings use a consistent editorial visual hierarchy, with readable light and dark themes
  - AND the dashboard uses a restrained silver-gray neutral palette for surfaces, text, and structure, with one steel-blue accent for primary actions and focus; status colors remain reserved for their semantic meaning
  - AND the first-refresh cache contract in FR-001 is covered by `tests/api/fetch-news/route.test.ts` and the production-mode regression harness (`pnpm run build` followed by `node scripts/smoke-first-fetch-refresh.mjs --case=warm --expect=fresh`; cold-cache control: `node scripts/smoke-first-fetch-refresh.mjs --case=cold --expect=fresh`)
  - AND clicking the score button opens a Popover showing 3-metric breakdown (関連性/有用性/新しさ with weights × 10%/60%/30%, rendered as horizontal bars)
  - AND the breakdown is accessible via keyboard (Enter/Space on button)

#### FR-004: Loading State

- **Priority**: Should
- **Acceptance Criteria**:
  - WHEN data is being fetched or loaded
  - THEN the system displays a loading indicator

### 3.3 API & Data Access

#### FR-005: Client-side Trigger

- **Priority**: Must
- **Acceptance Criteria**:
  - WHEN a client-side component needs to initiate a server-side action (like fetching news or reactivating a feed)
  - THEN it communicates via a REST API route
  - AND `POST /api/favorites/toggle` and `POST /api/not-for-me/toggle` share request validation, error handling, and cache revalidation through `src/lib/api/create-toggle-route-handler.ts`, while each route preserves its own database operation, cache tag, response key, and log prefix

#### FR-006: Server-side Rendering

- **Priority**: Must
- **Acceptance Criteria**:
  - WHEN the page is requested
  - THEN the server fetches data directly from the database using Server Actions/Drizzle

#### FR-007: API Authentication

- **Priority**: Must
- **Acceptance Criteria**:
  - WHEN a request is made to `/api/fetch-news`
  - THEN the server validates a Bearer token (CRON_SECRET) in the Authorization header for scheduled/API callers
  - AND interactive browser requests may use HTTP Basic Auth (ADMIN_BASIC_AUTH_USER / ADMIN_BASIC_AUTH_PASSWORD), without exposing credentials to client JavaScript
  - AND missing credentials or an unset credential configuration fail closed (401 Unauthorized)
  - AND the admin database viewer (`/admin/db/*`) requires Basic Authentication (username + password)

#### FR-008: Preference Analysis

- **Priority**: Should
- **Acceptance Criteria**:
  - Given at least 5 favorite articles exist (`PREFERENCE_MIN_FAVORITES`)
  - WHEN the user clicks "傾向を分析" on `/bookmarks`
  - THEN the system calls `POST /api/favorites/analyze`
  - AND the favorites and optional explicit "Not For Me" (NFM) items (`src/lib/db/repository/not-for-me-repository.ts`) are analyzed by the LLM (`src/lib/llm/preference.ts`) to extract themes / traits / dislikes / scoring guidance
  - AND text from favorites and NFM items is bounded and sanitized before prompt insertion by removing control characters and prompt delimiters
  - AND `buildFavoritesBlock` and `buildNotForMeBlock` retain separate prompt placeholders while sharing the private item formatter in `src/lib/llm/preference.ts`
  - AND the resulting profile is stored in `preference_profiles` (append-only)
  - AND analysis is rate-limited to once per hour (cooldown), and skipped entirely when favorites and NFM states are unchanged (previous result reused via `favoriteCount`, `favoriteMaxId`, `notForMeCount`, `notForMeMaxId`)
  - AND analysis claims the shared refresh slot before calling the LLM, returning 409 when another refresh or analysis owns it, and releases the slot after analysis and profile persistence finish
  - AND subsequent scoring injects the profile into the prompt, utilizing NFM as explicit negative examples for disliking and scoring guidance (FR-002)

#### FR-009: Aggregate View and Background Refresh

- **Priority**: Must
- **Acceptance Criteria**:
  - The source selector offers `総合` as a display selection; it is not a synthetic source adapter or registry entry.
  - Unknown source responses retain the compatibility fallback: `url` precedes `link`, `publishedAt` precedes `published`, `pubDate`, and `date`, and `author` precedes `creator`.
  - The dashboard restores `総合` from the `source` URL parameter or `source` cookie. Unknown or repeated query values and invalid cookie values fall back to `zenn`; the existing `zenn` default and individual sources remain supported.
  - The aggregate article query passes the ordered `SOURCE_IDS` list to the existing scored-article query, retaining its score filtering, sort order, page limit, and each article's real source name.
  - Selecting `総合` starts or joins an authenticated job through `POST /api/refresh-jobs`. `GET /api/refresh-jobs` restores the active aggregate job after navigation or reload, and `GET /api/refresh-jobs/{jobId}` returns its status without exposing the execution token.
  - Job status is shared among callers using the existing Basic Auth or cron bearer credential; the current application does not have per-user identities.
  - The singleton `refresh_job_slot` serializes an aggregate job against individual `/api/fetch-news` requests. A conflicting request returns a structured `409` and includes the active aggregate `jobId` when available. The interactive client attaches to that job's status rather than starting another fetch.
  - Each job stores a registry-ordered snapshot of source IDs. The Workflow claims and collects up to two sources concurrently, starting pending sources in registry order and filling a free slot as soon as one source settles; recovery of an uncertain source occupies that source's slot, while an unrelated source can continue. Claiming checks active `executing` and `unknown` sources and writes the new claim atomically, so concurrent claims never exceed two; a full slot is a wait/reassignment condition, not a source failure. The outer singleton slot still excludes individual refreshes. Each source persists its selected candidates and provenance; after saving, its strict recency refresh may overlap the next collection, but every collection/recovery and recency step is joined before the collection boundary and immutable batches of up to 50 candidates are frozen across source boundaries. A final batch of 1–49 candidates is flushed after all sources finish. Article content stays in the database; Workflow event inputs contain identifiers and bounded metadata only.
  - Aggregate source collection emits privacy-safe timing metrics for profile/signature preparation, adapter request elapsed time, adapter time excluding the overlapping durable start-checkpoint wait, checkpoint wait, normalization/deduplication, selection, candidate staging, and total collection. The request interval starts when its adapter call is invoked; the checkpoint interval may overlap it, so `adapterRequestElapsedMs` includes the overlap while `adapterMs` excludes it. The workflow-level total spans collection start through the last source checkpoint and reports requested recovery sleep separately, with a completion or failure outcome when collection aborts before its final checkpoint. Candidate staging reports candidate and existing-row counts plus successful existing-candidate and maximum-ordinal Drizzle read-call counts; these are not driver-level SQL execution counts. URL, article payload, and profile content are excluded. Logging failures do not affect collection or checkpoints, and durations are diagnostic measurements rather than an SLA.
  - Candidate staging reads each job's existing candidate URL and merge metadata once inside the source transaction and reads the maximum ordinal once. It uses a transaction-local normalized-URL map for merges and inserts, updating the map after every write so repeated URLs in the same source input merge into the same row. Candidate provenance order, representative-source priority, payload/signature choice, ordinal assignment, source budget, owner/attempt fencing, checkpoint, and atomicity remain unchanged. Candidate writes may still issue one INSERT or UPDATE per input item.
  - Pending candidate signatures are summarized in the database with their counts and first ordinal; this summary only schedules batch-freeze attempts. Each freeze transaction selects the actual pending candidates in ordinal order, verifies job ownership and state, and stores their IDs in that order. Candidate membership updates are conditional on job, signature, and pending state; the returned ID set must exactly match the selected set or the transaction rolls back.
  - Each immutable scoring batch runs as its own durable Workflow step with a persisted status and membership. A completed result is stored by candidate ID before article rows are updated. A replay resumes from the persisted result without repeating the Gemini request. Unknown source fetches use persisted attempt generations to reject stale completions and retry at most twice; the retry limit is persisted and terminal failures are reported as partial results.
  - Unknown in-flight Gemini batch results recover automatically with the same fixed batch ID, a persisted attempt generation, and a maximum of two scoring attempts. `result_ready` results resume article persistence without another Gemini request. Rate-limit waits release the per-attempt owner, use durable Workflow sleep, and reacquire/recheck before sending. At most three wait cycles are allowed; exhaustion records a terminal failed batch and partial job. The job cannot report success while a batch remains running or unknown.
  - Gemini HTTP request attempts across all entry points start at least five seconds apart; a later scoring batch may start while an earlier batch is still waiting for its response. The shared database limiter atomically admits each start against the rolling limit of 15 attempts in 60 seconds. Every dispatched attempt, including provider errors and timeouts, is recorded and counts toward that limit. The shared admission owner is released atomically when the attempt start is persisted; a per-attempt owner token and lease protect its outcome recording and recovery. A failed or ambiguous attempt does not cause a retry to bypass the five-second start cadence. In-flight attempt leases with a recognized execution marker and deployment ID may be recovered after their enforced runtime limit plus a 60-second margin, with started attempts recorded as ambiguous before their lease is released. The Workflow step duration is pinned to 300 seconds by the postbuild check; explicitly bounded request handlers use their declared 60-second limit. Legacy, unknown, or unmarked admission owners and attempt leases remain fail-closed and require proof that the old sender is fenced. Favorites analysis also holds the shared refresh slot for its full analyze-and-save operation.
  - The SDK-generated Workflow run ID is bound to the job using the stored execution-token hash. Each source and candidate batch has durable claim, execution, save, cache-invalidation, completion, failure, and unknown-outcome checkpoints. A redelivered saved source reuses its checkpoint and proceeds without fetching again. An uncertain source attempt is reset only through a compare-and-swap on its persisted attempt generation; at most two automatic attempts are made.
  - Source-scoped fetch, parse, or scoring failures are recorded and reported as partial or failed results; they are not presented as a successful empty feed. A source with saved data has its cache invalidated even if its result also reports a partial scoring error.
  - After saved data is recorded, a separate Workflow step expires the `articles` cache tag with `revalidateTag("articles", { expire: 0 })`. The job revision advances after invalidation so a connected dashboard refreshes its list.
  - Aggregate job polling returns `articleProgress` with `candidateTotal`, `savedCount`, `failedCount`, and `collectionComplete`. `candidateTotal` is the number of unique candidates after normalized-URL deduplication; it may grow while sources are still being collected. The dashboard labels the total as still collecting until `collectionComplete` is true, then shows saved articles against the final candidate total. `savedCount` includes only candidate articles whose database persistence has completed; a batch in `result_ready` has a scoring result ready but is not saved yet. `failedCount` includes only candidates with a recorded terminal failure. A batch or candidate in `unknown` is an unresolved outcome and is not counted as a failure.
  - The aggregate refresh panel shows source progress from terminal source checkpoints only: `invalidated` and `failed` count as processed, while `saved`, `executing`, `unknown`, and `pending` do not. Decorative progress animation does not imply a candidate completion percentage, remains hidden from assistive technology, and respects reduced-motion preferences.
  - A source in `saved` state shows its `resultCount` as the number of candidates selected for scoring without a generic article-list-refresh placeholder; when the count is unavailable, the panel explicitly shows that the candidate count is unknown. The aggregate `candidateTotal` remains visible independently while collection is ongoing and may increase as sources finish collecting.
  - The client polls status only for display. Unmounting stops polling but does not cancel the server job. A `needs_reconciliation` job remains visible and blocks another refresh only when sender ownership cannot safely be released or another non-retryable outcome needs repair. Source GET uncertainty and unknown Gemini batch outcomes are retried automatically within persisted bounds; exhausted retries end as failed or partial.
  - `/api/refresh-jobs` GET/POST each make one bounded automatic reconciliation attempt for an active `needs_reconciliation` job with a known Workflow run ID. Reconciliation requires Workflow status `completed`, `failed`, or `cancelled`, a safe source checkpoint, and no candidate batch in `pending`, `running`, `result_ready`, or `unknown`. It revalidates the article cache for saved sources without fetching/scoring again, then conditionally reconciles the job and matching slot atomically. If the run is missing, unreadable, nonterminal, or any checkpoint/batch is unsafe, the job remains held. A terminal run with a `result_ready` batch is not resumed by this outer recovery path. The authenticated operator endpoint has the same terminal-run and checkpoint guards.
  - Lease expiry is recoverable only when a new owner carries a recognized execution marker and deployment ID. Workflow sender owners use the pinned 300-second step duration plus a 60-second margin (360 seconds); explicitly bounded 60-second request owners use 120 seconds. Old deployment owners with missing metadata, unknown lease kinds, missing deployment IDs, or handlers without a verified runtime cap are never released by age. Recovery uses the shared database clock and assumes its forward drift during one maximum invocation remains within the configured 60-second margin. A crashed single-source request with unknown metadata remains fail-closed; no age-only release occurs.
  - `maxDuration = 60` on the refresh-job API limits only the enqueue request, not the full Workflow. Step-duration SLA is not a product requirement. The 45-second scoring deadline is an application-level limit for a synchronous scoring run; the aggregate Workflow resumes at persisted batch checkpoints. A synchronous source refresh leaves articles that did not receive a score unscored and eligible for a later request.
  - Workflow validation covers timeout/redelivery at candidate collection, after Gemini returns but before result persistence, during article persistence, and while waiting for the shared rate limit. The Workflow must not report a job complete while any candidate batch is pending, running, result-ready, or unknown. Unknown batches recover or reach a persisted terminal failed state after the bounded retry/wait limits; retries and sleeps cannot loop indefinitely.

## 4. Non-Functional Requirements

| Category      | Requirement                   | Target                                                    |
| ------------- | ----------------------------- | --------------------------------------------------------- |
| Performance   | Dashboard load time           | <2s                                                       |
| Performance   | News fetch + score pipeline   | <30s per source                                           |
| Accessibility | Keyboard navigation           | Supported                                                 |
| Reliability   | LLM API failure handling      | Graceful degradation with cached scores                   |
| Security      | Admin dashboard access        | Basic Auth (username + password)                          |
| Security      | News fetch API access         | Bearer token (CRON_SECRET) or interactive HTTP Basic Auth |
| Security      | Favorites analysis API access | Cooldown (1h) + min-count guard (≥5 favorites), no auth   |

## 5. Data Model

### articles (SQLite via Drizzle ORM — `src/lib/db/schema.ts`)

| Field                | Type      | Description                                                    |
| -------------------- | --------- | -------------------------------------------------------------- |
| `id`                 | integer   | Primary key (auto-increment)                                   |
| `title`              | text      | The headline of the article                                    |
| `description`        | text      | A brief description or snippet from the source                 |
| `url`                | text      | Unique URL for deduplication                                   |
| `urlToImage`         | text      | URL to the article's main image                                |
| `publishedAt`        | text      | Publication timestamp                                          |
| `sourceName`         | text      | Name of the news source (e.g., BBC, CNN)                       |
| `author`             | text      | Author of the article                                          |
| `keyword`            | text      | Primary keyword/category for the article                       |
| `summary`            | text      | AI-generated summary (20-40 chars, Japanese)                   |
| `relevance`          | real      | LLM-scored NTT Group relevance (0-10)                          |
| `usefulness`         | real      | LLM-scored technical usefulness (0-10)                         |
| `recency`            | real      | Algorithmic score based on publication freshness (0-10)        |
| `score`              | real      | Composite score = relevance×0.1 + usefulness×0.6 + recency×0.3 |
| `reason`             | text      | LLM-generated explanation (Japanese)                           |
| `sourceId`           | text      | Internal source identifier (e.g., zenn, hatena, qiita, zdnet)  |
| `recencyRefreshedAt` | text      | Timestamp of last recency delta refresh                        |
| `scoredAt`           | timestamp | Timestamp when scoring occurred                                |
| `createdAt`          | timestamp | Timestamp when the record was created in the local DB          |

**Indexes:**

- `idx_keyword`: On `keyword` for fast filtering
- `idx_source_score_pub`: Composite on `source_id`, `score` DESC, `publishedAt` DESC for main dashboard queries
- `idx_created_at`: On `createdAt` for chronological sorting

### keyword_embeddings (Removed)

Vector embeddings and `keyword_embeddings` table have been completely removed.

### preference_profiles (SQLite via Drizzle ORM)

| Field           | Type    | Description                                                                           |
| --------------- | ------- | ------------------------------------------------------------------------------------- |
| `id`            | integer | Primary key (auto-increment)                                                          |
| `version`       | integer | Profile schema version (default 1; old versions ignored on read)                      |
| `analysis`      | text    | JSON-serialized `PreferenceAnalysis` (themes/traits/dislikes/scoringGuidance/summary) |
| `promptSection` | text    | Audit snapshot of the generated prompt section (rebuilt on read)                      |
| `favoriteCount` | integer | Number of favorites at analysis time                                                  |
| `favoriteMaxId` | integer | Max favorite id at analysis time (change detection)                                   |
| `notForMeCount` | integer | Number of not-for-me marks at analysis time                                           |
| `notForMeMaxId` | integer | Max not-for-me id at analysis time (change detection)                                 |
| `model`         | text    | LLM model used for analysis                                                           |
| `createdAt`     | text    | Timestamp when the profile was created                                                |

- Append-only history; active profile = latest row by `id`. No index/FK.

### not_for_me (SQLite via Drizzle ORM — `src/lib/db/schema.ts`)

| Field       | Type    | Description                                            |
| ----------- | ------- | ------------------------------------------------------ |
| `id`        | integer | Primary key (auto-increment)                           |
| `articleId` | integer | Foreign key referencing `articles.id` (cascade delete) |
| `createdAt` | text    | Timestamp when the record was created                  |

**Indexes:**

- `not_for_me_article_id_unique`: Unique index on `articleId`

### refresh_job_slot, refresh_jobs, refresh_job_sources (SQLite via Drizzle ORM)

- `refresh_job_slot` contains the singleton lock owner (`single` or `job`), owner ID, hashed owner token, execution marker/deployment ID, recovery deadline, and acquisition time. Only a recognized, new, bounded execution owner is reclaimed after its verified runtime limit plus margin; legacy or unknown owners remain held until fenced.
- `refresh_jobs` stores the shared owner, hashed execution token, ordered source snapshot, Workflow run ID, job status, current source, progress revision, next eligible time, sanitized error code, and lifecycle timestamps. Statuses include `enqueue_unknown` and `needs_reconciliation` so an uncertain start is not silently restarted.
- `refresh_job_sources` stores one ordered checkpoint per job/source: pending, executing, saved, invalidated, failed, or unknown, together with adapter start, save/cache timestamps, result count, and sanitized error code.
- These job tables do not store article bodies or LLM output. The Workflow receives job ID and execution capability only.

## 6. Architecture

### Component Tree (src/app/)

```
RootLayout (src/app/layout.tsx)
├── ThemeProvider (next-themes)
│   ├── TooltipProvider (shadcn/ui Popover base)
 │   ├── AppHeader (src/components/layout/app-header.tsx - Client)
│   │   ├── Link → News Watch
│   │   ├── AppNav (src/components/layout/app-nav.tsx - Client Desktop)
│   │   │   └── NavItems with aria-current="page"
│   │   ├── ThemeToggle (src/components/layout/theme-toggle.tsx - Client)
│   │   └── AppNavMobile (src/components/layout/app-nav.tsx - Client, icon-only links, md:hidden)
│   ├── RefreshProvider (src/app/refresh-context.tsx - Client Context)
│   ├── Toaster (sonner - richColors, top-center)
│   └── PageShell (src/components/layout/page-shell.tsx - Shared main wrapper)
│
├── / (src/app/page.tsx - RSC)
│   ├── Server Actions (src/app/actions.ts - setSourceCookie: cookie 書き込み)
│   └── PageShell
│   ├── FetchButton (src/app/fetch-button.tsx - Client, data fetch + source selection)
│   │   ├── refresh-response.ts (API response validation, src/app/)
│   │   ├── use-single-refresh.ts (single-source refresh state and request, src/app/)
│   │   └── use-aggregate-refresh.ts (aggregate job state and polling, src/app/)
│   │   ├── SourceFilter (src/components/news/source-filter.tsx - Client)
│   │   ├── FetchAction (src/components/news/fetch-action.tsx - Client)
│   │   └── FetchResult (src/components/news/fetch-result.tsx - Client)
│   └── NewsSection (src/components/news/news-section.tsx - Client, h1 heading)
│       └── ArticleList (src/components/article/article-list.tsx - Client, dimmed via aria-busy + opacity-60 when isRefreshing, mobile boundary = 8px muted band)
│           └── ArticleCard[*] (src/components/article/article-card.tsx - Client, shared editorial feed presentation)
│               ├── Title (link, target=_blank, up to 3-line clamp, swipe gesture area for Not For Me)
│               ├── Summary (3-line clamp, muted, tap area for favorites)
│               ├── Meta row (wraps on narrow screens): Score · Source · MM/DD · Keyword Badge · Reason (truncate)
│               ├── ScorePopover (src/components/article/score-popover.tsx - Client, compact inline trigger in meta row)
│               │   └── ScoreBreakdown (3 metrics + weights as horizontal bars)
│               └── Reason popover (Popover on ⓘ button, tap to open full text)
│
├── /bookmarks (src/app/bookmarks/page.tsx - RSC)
│   └── PageShell
│       ├── PreferenceProfile (嗜好プロファイル; analysis date and metadata)
│       ├── AnalyzeButton (src/app/bookmarks/analyze-button.tsx - Client)
│       └── ArticleList (same as above)
│
├── /admin/db (src/app/admin/db/page.tsx - RSC, Basic Auth protected by src/proxy.ts)
│   └── PageShell width="wide"
│       └── Table list with counts
│
└── /admin/db/[table] (src/app/admin/db/[table]/page.tsx - RSC)
    └── PageShell width="wide"
        └── DataTable (src/app/admin/db/[table]/components/DataTable.tsx - Client)
            ├── Pagination (src/app/admin/db/[table]/components/Pagination.tsx - Client)
            └── RowDetail (src/app/admin/db/[table]/components/RowDetail.tsx - Client Sheet)

Supporting utilities:
├── src/lib/ui/score.ts (scoreTier / SCORE_TIER_LABEL - pure functions)
└── src/components/ui/* (shadcn primitives: Button, Card, Badge, Popover, Sheet, etc.)
```

### Data Flow

```
External feeds and APIs (Zenn, Qiita, Tech Blog, @IT, CodeZine, ZDNet Japan, 日経クロステック, クラウド Watch, Hatena Bookmark IT hotentry/entrylist)
  → src/lib/news/ (source adapters; strict Workflow path distinguishes fetch/parse failures from empty results)
    → src/lib/news/fetch-service.ts (fetchSource shared by the individual API and Workflow)
      → aggregate: persistent refresh_job_candidates / refresh_job_batches → ID-based scoring batches in separate durable Workflow steps
      → individual: src/lib/score-pipeline.ts (sequential LLM batches)
        → src/lib/llm/index.ts (LLM batch scoring: relevance + usefulness + topic + summary)
          → src/lib/db (article persistence)
            → individual: src/app/api/fetch-news/route.ts (auth, JSON/NDJSON, single-refresh slot)
            → aggregate: POST /api/refresh-jobs → src/workflows/aggregate-refresh.ts (durable candidate and scoring-batch checkpoints/cache invalidation)
              → refresh_job_slot / refresh_jobs / refresh_job_sources / refresh_job_candidates / refresh_job_batches / gemini_request_slot / gemini_request_attempts
            → SQLite Database (articles, not_for_me, preference_profiles)
              → src/app/page.tsx (RSC: getScoredArticles → taggedCache; individual source or all SOURCE_IDS; selection restored from URL/cookie)
                → src/components/news/news-section.tsx (Client: isRefreshing → ArticleList dimmed via aria-busy + opacity-60)
                  → src/components/article/article-list.tsx (Client: Rendering + Popover breakdown, 5-tap favorites, 5-swipe NFM via /api/not-for-me/toggle)
              → src/app/bookmarks/page.tsx (RSC: getFavoriteArticlesCached + getLatestPreferenceProfileCached)
                → src/app/bookmarks/analyze-button.tsx (Client: POST /api/favorites/analyze)
              → src/app/api/favorites/analyze/route.ts (min 5件 + cooldown + reuse with favorites & NFM states + shared refresh slot)
                → src/lib/llm/preference.ts (analyzeFavorites with buildNotForMeBlock)
                  → src/lib/db (preference_profiles)
                    → src/lib/score-pipeline.ts (scoreAndSaveTagged: injects profile → LLM scoring prompt)
              → src/app/admin/db/page.tsx (RSC: table list including not_for_me)
                → src/app/admin/db/[table]/page.tsx (RSC: paginated table view)
                  → DataTable + Pagination + RowDetail (Client: read-only browsing)
```

Refresh persistence is divided by lifecycle responsibility. `refresh-job-repository.ts` owns aggregate job and singleton slot lifecycle, while `refresh-source-repository.ts` owns source claims, recovery, adapter checkpoints, and source state transitions. `refresh-candidate-repository.ts` owns candidate staging and read summaries, while `refresh-batch-repository.ts` owns batch freezing, claims, results, retries, and recovery. `refresh-repository-utils.ts` contains shared database retry and state helpers. The original job and candidate repository modules re-export their public functions and types for existing callers. Ownership checks, transaction boundaries, and state transitions remain together in their respective lifecycle modules. The FetchButton delegates response validation and single-source and aggregate refresh state to the modules shown in the component tree.

Aggregate scoring also emits privacy-safe `aggregate-presend-metric` events. Each batch has a durable boundary captured when its five-second cadence and shared rate-limit capacity permit a start; batches may be in flight concurrently. The event records elapsed time to the callback immediately before the SDK `generateContent` call; this interval includes shared admission and attempt-checkpoint database time. Its 1-based internal retry index and job/batch attempt identifiers make callbacks distinguishable and replay events deduplicable. A separate shared-slot wait event reports `requestedWaitMs`, the delay requested by the rate limiter; it is not a measurement of actual sleep duration. These values are diagnostic proxies and do not measure actual HTTP start. Boundary and callback use wall clocks that may come from different workers: `boundaryClockRelation` reports only whether the observed timestamp precedes the boundary timestamp, and a nonnegative interval does not guarantee synchronized clocks. Events contain no prompt, article payload, token, or API key, and logging failures must not affect scoring or checkpoints. Synchronous console logging itself adds small, unmeasured runtime overhead.

Aggregate source collection emits privacy-safe source and staging metrics for profile/signature preparation, adapter request elapsed time, adapter time excluding the overlapping durable start-checkpoint wait, checkpoint wait, normalization/deduplication, selection, staging, counts, and total source elapsed time. Failed stages emit the elapsed time reached before failure. The adapter request interval starts when the request is invoked; `adapterRequestElapsedMs` includes any overlap with the durable start checkpoint, while `adapterMs` subtracts that overlap so stage durations are not double-counted. Candidate staging reads existing normalized URLs and the current maximum ordinal once per source transaction, then uses a transaction-local URL map and ordinal counter. Its stage summary is emitted only after the transaction settles. Metrics contain structural counts and timings, not article URLs, payloads, or profile content; log failures do not alter collection or checkpoint behavior.

**Phase 4 Optimizations**:

- **P6-a/b**: LLM batch calls parallelized via `p-limit` (concurrency=3); `getBatchSize()` computed once per keyword group (O(n²)→O(n))
- **P7-1/2/3**: Sorting delegated to DB; unused `/api/favorites` GET fetch removed; keyword label resolution moved to server (`resolveKeywordLabel()` in query layer)
- **C2/C3/C4**: `deleteOrphanedArticles` handles NULL keywords

### Scoring Formula

```
composite = relevance × 0.1 + usefulness × 0.6 + recency × 0.3

relevance  : LLM 判定 (0-10) — NTT グループとの関連度（企業戦略、技術発表など）
usefulness : LLM 判定 (0-10) — 技術者視点での有用性（嗜好プロファイル注入時は ±2 点の範囲で調整）
recency    : 機械判定 (0-10) — 更新日の新しさ（publishedAt基準）
```

### Technology Stack

- **Framework**: Next.js 16 (App Router)
- **Language**: TypeScript 6 (strict mode)
- **Runtime / Toolchain**: Node.js `24.22.1` only (`package.json` engines); CI runs on Node.js 24.22.1
- **Build-time type checking**: Next.js uses the TypeScript API (`experimental.useTypeScriptCli: false`) because this build environment drops stdout from child processes.
- **Database**: SQLite via Turso (libSQL)
- **ORM**: Drizzle ORM + Drizzle Kit
- **Styling**: Tailwind CSS v4 + **shadcn/ui (Radix + CVA)** + **tw-animate-css**
- **Components**: **Radix UI primitives** + **lucide-react** icons
- **Theme**: **next-themes** (light/dark/system toggle)
- **Toasts**: **sonner** (rich notifications)
- **LLM**: Gemini 3.1 Flash Lite (via `@google/genai` SDK)
- **News Sources**: Zenn, Qiita, Tech Blog, @IT, CodeZine, ZDNet Japan, 日経クロステック, クラウド Watch, Hatena Bookmark IT hotentry/entrylist feeds
- **Deployment**: Vercel

### Dependency Maintenance

- `scripts/dependency-maintenance.sh` runs from the host's weekly JST cron using `.dependency-maintenance/` for its log, lock, isolated temporary clone, pnpm cache/state, and Corepack cache. It retains the host's configured pnpm store. The temporary clone is removed when the script exits.
- The maintenance run limits Vitest to one worker so its coverage tests use less memory alongside the pre-push smoke-test lane.
- It audits dependencies and updates only versions allowed by the existing package manifest ranges. It does not change dependency overrides or use latest-version mode.
- It pushes a lockfile-only update to `origin/master` only after the repository security check, Git hooks, and production schema drift check pass. Audit, update, or validation failures leave the remote branch unchanged.
- The scheduled host provides non-interactive GitHub SSH access, the pinned Node.js and pnpm versions, and the local credentials required by the production schema hook.

## 7. Test Strategy

| Test Type          | Coverage Target                                                          | Measured (2026-08-08)                                |
| ------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| Coverage policy    | High importance: 100% per file by default, low importance: 75% aggregate | Enforced from `scripts/coverage-classification.json` |
| Schema Consistency | Automated                                                                | Automated ✅                                         |

- **CI**: Node.js 24.22.1 で `.github/workflows/ci.yml` が lint / typecheck / vitest / カバレッジ Tier / spec 参照 / スモークテストを実行する（フックは `--no-verify` で迂回可能なため、CI が非迂回の検査ライン）。
- **スモークテスト**: `scripts/smoke-test.sh` が `pnpm build && pnpm start` 後に `/` を検証し、RSC レンダリング中の cookie 書き込み等の実行時エラーを検出する（HTTP 200 は成功判定に使わない）。

### 7.1 Coverage Importance Classes

Coverage policy classifies source files into high or low importance. High importance is the default. Every source file under `src/` with a JavaScript or TypeScript extension must have exactly one explicit classification. SDK-generated workflow files and declaration files are exempt from classification. Files excluded from coverage measurement still require a classification. The checked-in coverage manifest is the source of truth for file membership. Every measured branch arm in high-importance files has an individual test-priority assessment in `scripts/branch-arm-assessments.json`.

| Class    | Scope                                                                                                                                                                                                                                                                                                                                                                                    |  Statement target |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------: |
| **High** | Core scoring and business logic, authorization, cache invalidation, proxy middleware, and other files explicitly listed as high in the manifest                                                                                                                                                                                                                                          | **100% per file** |
| **Low**  | Files whose failure has little effect on user experience, such as loading placeholders, supplementary display, static not-found views, optional bookmark preference analysis, read-only internal database pages that do not block regular news use, and a source-specific adapter whose failure leaves other news sources available. Each low file is listed explicitly in the manifest. | **75% aggregate** |

A file is low importance only when its failure has little effect on user experience. This can include supplementary display or non-essential observability, where present, and read-only internal database pages that do not block regular news browsing or refresh operations. Article rendering, primary controls, shared page layout, refresh outcomes, and error feedback are high importance. All other files are high by default.

Every measured branch arm in a high-importance file is assessed individually, including covered arms. High covers authorization, data integrity, refresh interruption or duplication, and spending controls. Medium covers news retrieval and content, routine operations, and failures with a recovery path. Low covers supplementary display, logging, and minor fallback behavior. Static priority describes the impact if that arm behaves incorrectly. Dynamic coverage only reports whether a test execution entered the arm and does not prove that the test asserted the correct result. The ledger records the source and arm identity, source context, priority, impact, evidence, and review status. Runtime `file + branch key + arm index` identifies an arm in the current coverage report. A stable ledger ID binds the assessment to source context across reports. Missing arm locations are diagnostics and must not be silently mapped to the parent branch line. `node scripts/report-branch-priorities.mjs` lists uncovered arms by default; `node scripts/report-branch-priorities.mjs --all` lists all arms, including covered arms. The legacy `scripts/branch-priorities.json` line-range manifest is retained for migration comparison only. `node scripts/check-coverage-tiers.mjs` enforces 100% branch coverage for high-priority arms, at least 95% for medium-priority arms, and at least 75% for low-priority arms. Low-priority branches join the low tier for reporting. Low-file statement coverage and low-priority branch coverage are checked as separate metrics because their denominators differ. Existing statement targets remain high files at 100% per file and low files at 75% aggregate.

The manifest checker rejects unclassified files, duplicate entries, and stale paths. The Vitest configuration runs this check at load time, including for `vitest related`, so an unclassified new source file fails tests. The coverage checker also rejects a missing or empty report for either class. High importance files must individually reach 100% statement coverage. A source-specific adapter may be low because aggregate refresh continues with other sources when one adapter fails. Shared feed parsers, the source registry, and fetch orchestration remain high because their failure affects multiple sources or the full refresh flow.

### 7.2 適用ルール

- **新規モジュール追加時**: そのファイルを高または低のいずれかに明示登録する。計測除外の対象も分類する。登録がなければ通常のテスト実行を失敗させる
- **高重要度ファイルの分岐優先度**: 計測された全分岐アームを、既カバー分も含めて `scripts/branch-arm-assessments.json` に個別記録する。認証・データ整合性・更新停止や重複・課金制御は高、記事の取得や内容・通常操作・復旧可能な失敗は中、補助表示・ログ・軽微なフォールバックは低にする。優先度は失敗影響の静的判定で、coveredはテスト実行時に通過した事実を示す。識別には実行時のfile/key/indexとsource contextに結び付いた安定IDを使い、arm位置欠損は診断に出す。`node scripts/report-branch-priorities.mjs` は未カバー分岐、`node scripts/report-branch-priorities.mjs --all` は全分岐を表示する。旧 `scripts/branch-priorities.json` は移行比較専用とする。`node scripts/check-coverage-tiers.mjs` は分岐優先度別に高100%、中95%、低75%を検証する。低分岐は既存の低tierに所属するが、statementとbranchは別メトリクスとして判定する。
- **既存モジュール変更時**: 原則として高に分類し、ファイルごとにステートメント100%を満たす。低は合算75%を満たす
- **低重要度の範囲**: 停止しても利用者体験への影響が小さいものだけを低にする。読み込み表示、補助的な表示、静的な404画面、ブックマークを閲覧・保存できるまま任意の傾向分析だけが停止する場合の分析操作、存在する場合は必須でない観測処理などが該当する。個別のニュース取得元専用の処理も、1つの取得元が停止しても他の取得元の更新が続くため低にできる。共通のRSS/Atom解析、取得元レジストリ、取得全体の制御は複数の取得元や更新全体に影響するため高にする。一般利用者のニュース閲覧・更新を妨げない内部DB閲覧画面も低にできる。記事表示、主要操作、共通レイアウト、取得結果・エラー表示は高にする。対象はmanifestで明示し、操作、認証、データ処理、障害表示は高に分類する
- **測定除外**: `src/components/ui/**`, `src/lib/db/index.ts`, `src/lib/db/migrations/**` は計測除外だが高・低分類は必須。SDK生成Workflowと型宣言のみ分類を要しない

### 7.3 Schema Consistency Testing

- **Mechanism**: `tests/db/schema-consistency.test.ts` verifies that all tables defined in `src/lib/db/schema.ts` exist in the database, are present in migration SQL files, and that all defined indexes exist in the database.
- **Automation**: Executed automatically via `husky` pre-push hook (`pnpm exec vitest run tests/db/schema-consistency.test.ts`) to prevent migration omissions.
- **Setup**: `tests/setup-env.ts` automatically applies all migrations to the in-memory SQLite database before running any tests.
- **Safe migration commands**: `drizzle-kit push` is disabled because the local schema is not a complete declaration of every remote table. The read-only production drift check permits only its fixed inventory of known unrelated tables on `news-watch-ponkansh.aws-ap-northeast-1.turso.io`; unknown tables or those names on another host remain drift errors. `pnpm run db:migrate` applies only reviewed additive migrations when the Drizzle ledger matches the local journal. For a divergent shared ledger, `pnpm run db:apply-additive -- <journal-migration-tag>` applies one explicit additive migration atomically and does not modify the shared migration ledger; normal `db:migrate` may continue refusing until that ledger history is reconciled. The allowlist is covered by `tests/db/additive-migrations.test.ts`.

## 8. Non-Goals

- Real-time streaming of news (polling/scheduled fetch is used instead)
- User accounts or personalized feeds (currently global)
- Complex user interactions with article content (read-only display)
- Real-time WebSub/PubSubHubbub push notifications (polling-based discovery is sufficient for daily cadence)
- Full-text search of articles linked from Hatena Bookmark IT feeds (only feed-provided metadata is collected)

## 9. Hidden Features

### 9.1 Overview

- **Unofficial Favorites**: Allows users to bookmark articles by tapping rapidly (5 taps within 4 seconds) on the article body area. A 4-second timeout resets the tap counter to prevent accidental triggers during normal browsing.
- **Data Persistence**: Stored in a dedicated server-side `favorites` table with cascade delete on article removal.
- **Bookmarks Page**: Accessible via hidden route `/bookmarks` (no navigation link on the main dashboard), displaying all bookmarked articles in the shared editorial feed presentation. The empty state explains how to save articles; an existing preference profile shows its analysis date and metadata readably across viewport sizes.
- **Preference Analysis**: `/bookmarks` shows a "傾向を分析" button; it analyzes favorites and explicit "Not For Me" (NFM) items via LLM (`POST /api/favorites/analyze`) and persists the profile to `preference_profiles`. Requires ≥5 favorites; rate-limited to once/hour; reused unchanged when favorites and NFM states have not changed.
- **Unofficial Not For Me (NFM)**: Allows users to mark articles as "Not For Me" by swiping horizontally on the article title area (5 continuous swipes within 4 seconds, horizontal movement dominating vertical movement with a 40px threshold). Stored in the server-side `not_for_me` table with cascade delete on article removal. Visible in the admin database viewer at `/admin/db/not_for_me`. Used indirectly in preference analysis as explicit negative examples.

## 10. LLM-based Scoring & Topic Tagging

### 10.1 Overview

Articles are evaluated using LLM-based relevance (NTT Group relevance) and usefulness scoring, combined with algorithmic recency scoring. Vector embeddings and pre-filtering have been completely removed.

### 10.2 Architecture

- **Scoring Pipeline**: `src/lib/score-pipeline.ts` exports `scoreAndSaveTagged()` which processes batches of articles and saves them to the database.
- **LLM Evaluation**: `src/lib/llm/index.ts` uses Gemini to evaluate each article's NTT relevance (0-10), technical usefulness (0-10), topic (short Japanese label), summary, and reason.

### 10.3 Environment Variables

- `GOOGLE_API_KEY`: Google API key for article scoring (Gemini/Gemma)

### 10.4 Processing Limits & Parallelization

- **Fetch & Scoring Scope**: Fetches all available articles from RSS/API feeds without arbitrary caps. Scoring and selection are governed by `SCORING_BUDGET` (default 40 articles per request, ordered by `publishedAt` descending, with already-scored and unchanged articles skipped).
- **LLM Batching**: Articles are grouped into batches per LLM request across all entry points. Batch requests start five seconds apart without waiting for an earlier batch response; a batch's result persistence and retry state are independent, and the job joins all batches before finalizing.
  - Default batch size: 20 articles per request.
  - **Japanese-optimized batching**: When >50% of articles in a batch contain Japanese characters, batch size is dynamically reduced to 8.
  - `maxOutputTokens`: 500 (single), 16000 (batch).
  - **Timeout**: 30s (single), 25s (batch).
  - **Shared rate limit**: Every Gemini HTTP attempt, including application retries and favorites analysis, uses the shared database admission owner and attempt history. Request starts are spaced by at least five seconds, while earlier HTTP requests may still be in flight under their own leases. At most 15 attempts are allowed in any rolling 60-second window. Failed and ambiguous attempts count. A new in-flight attempt lease with a recognized marker and deployment ID is recovered after its enforced runtime limit plus margin, with started requests counted as ambiguous before atomic release. Unknown and legacy admission owners or attempt leases remain fail-closed, as documented in `docs/gemini-rate-limit-recovery.md`.
  - **Timeout**: Synchronous scoring retains the application-level 45-second deadline; timed-out or failed articles are not persisted as scored and remain eligible for a later request. Aggregate scoring is split into durable, bounded batch steps with persisted result and retry state; Workflow `sleep()` handles shared-rate-limit waits.
  - **Retries**: Batch-specific retries remain bounded (`LLM_BATCH_MAX_RETRIES`). The ID-based aggregate scorer retries the whole batch and validates the exact candidate ID set; it does not fall back to per-article requests.
  - Aggregate batch preparation reads grouped signature counts rather than pending candidate payloads. Freezing selects at most 50 candidate IDs and ordinals, obtains the next batch ordinal with an aggregate query, then inserts the immutable batch and conditionally updates its candidates in the same transaction. It checks returned membership IDs without relying on `RETURNING` order; a mismatch rolls back the batch and candidate updates together.
  - **Fallback**: The legacy synchronous scorer may fall back to individual `scoreArticle()` calls, but those calls also pass through the shared five-second request-start cadence.

### 10.5 Skipping Scored Articles & Tombstone Retention

- **Tombstone Retention**: Physical deletion of low-scored articles is removed from active paths to prevent cascade deletion of favorites/not_for_me rows. Instead, rows act as tombstones. Low-scored articles (`score < DISPLAY_MIN_SCORE`) older than 30 days are pruned by Garbage Collection (`deleteStaleLowScored(5, 30)` / `gcStaleArticles`).
- **Rescore Conditions**: Re-scoring happens only when article content or preference profile changes, determined by cryptographic hashes in `src/lib/scoring-signature.ts`:
  - `content_hash`: SHA-256 of `title + description` (first 16 hex chars).
  - `scoring_signature`: SHA-256 of prompt version, model, and preference section (first 16 hex chars).
- **Batch Upsert State**: When an existing article is updated through batch upsert, its `content_hash` and `scoring_signature` are updated from that article's own values. A later selection skips the article when the stored values match; legacy null values retain their existing compatibility behavior.
- **Selection Module**: `src/app/api/fetch-news/pipeline/select.ts` (`selectForScoring`) filters out already-scored articles with matching hashes, then selects up to `SCORING_BUDGET` by recency.
- **Display Filter**: `getScoredArticles` returns only articles where `score IS NOT NULL AND score >= DISPLAY_MIN_SCORE` (5). Favorites and Not-For-Me items bypass this filter.

### 10.6 Recency Delta Refresh

- fetch-news 実行時に、selectedSources に含まれる sourceId のうち `score IS NOT NULL` の全記事（今回 fetch されたもの＋されなかった既存記事）について recency を再計算し、`score += (newRecency - oldRecency) × 0.3` で差分更新する。1回の呼び出し内では共通の評価時刻を使い、null の recency は 0 として扱う。
- recency と score の両方が既存値と同じ場合は UPDATE を省略し、`recencyRefreshedAt` を変更しない。それ以外の差分更新では `recencyRefreshedAt` を記録する。
- batch 更新に失敗した場合は、個別更新を fallback として試みる。
- relevance / usefulness は再計算せず既存値を維持する。
- recency リフレッシュ日時は `recencyRefreshedAt` カラムに記録する。
- score は 0–10 にクランプする。

### 10.7 Source Filter Pending State

- Source selection remains pending and disabled while its server action completes; on success, the URL is updated after the action. A failed action leaves the current selection and URL unchanged and clears the pending state.
- Source-selection pending state is independent of fetch/API loading state.
