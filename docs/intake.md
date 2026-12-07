# 購入受付 (intake)

An additional feature inside the existing OhMyFinance shell (sidebar 取引 → 購入受付, `/intake`). The signed-in owner captures
purchase/order requests by hand or from an Excel/CSV file, corrects them later, attaches originals, and the records wait in a
pool. From the record's 店舗・商品URL the existing research worker finds the seller's company and T number (below). Bank/card
statement matching and payment allocation are described in [支払い照合](payment-matching.md); accounting posting remains a later plan. Intake writes no `transactions`,
`financeimports`, `financedrafts`, `financeentries`, `financeresearches` or `suppliers`.

## Records

Twenty-one fields, all optional: 注文・取引ID, 商品・明細ID, 外部注文番号, お客様・案件, 商品・依頼内容, 購入先・店舗, 店舗・商品URL, 購入日
(the day the service bought at the shop), 注文日 (the day the customer ordered and paid the service; cleaned by the same date rule as
購入日; a record stored before this field existed reads it blank and a save records no change for it), 購入金額 (the total), 商品価格, 税額, 送料, その他手数料, 会社名（法人名）, 登録番号（T番号）, 通貨, 購入状況 (受付中 / 購入済み / キャンセル / 返金),
メモ, 受付元・サービス (default 自社受付), サービス内アカウント. Field list, labels and header aliases live in `shared/finance-intake.mjs`
(`FIELDS`), one place to change. The five money fields (`MONEY`: 購入金額, 商品価格, 税額, 送料, その他手数料) drop ¥/￥, commas and
spaces and keep the plain number as a string (zero and negative kept); identifiers (注文ID, 外部注文番号, T番号) stay strings exactly as
written, zero prefixes included.

Extra columns (追加項目): a column the fixed fields do not cover is imported under an owner-given name (`extras: [{ name, column }]`,
up to 30 per import/template) into `record.extra[name]`; the record page shows, searches and edits them (`PATCH … { extra }`), and
history labels their changes `extra:<name>`. The same keep-blank rule applies: a blank extra cell or field keeps the stored value.

Identity: service + account + 注文ID + 商品ID (zero prefixes kept). Rows of a file that share that identity are kept one per row
and flagged 「IDの対応を確認」; rows without an ID are identified by file hash + sheet + row. A hand entry whose identity another
record already holds is kept with its own identity and flagged. Saving the editor recomputes the flag.

Corrections never wipe a known value: a blank cell, an unmapped column or a blank editor field keeps the stored value. Every
save requires the record's `revision`; a stale revision answers 409 and the editor reloads the record. Imports insert by the
unique identity or update with the revision they read; a row another tab changed meanwhile counts as a `conflict` and the next
run plans it again. Archive hides a record from the list (filter アーカイブ shows it); restore brings it back.

## Files

Originals (`POST /api/finance-intake/files?name=`) and attachments (`POST /api/finance-intake/records/:id/documents?name=&kind=attachment`)
are stored by SHA-256 under `OMF_DATA_DIR/intake/<ownerId>/<sha256>` (`~/.ohmyfinance/intake/...` when `OMF_DATA_DIR` is unset),
≤ 10 MB, same bytes = same document, one file. Accepted: PDF, PNG, JPEG, WebP, XLSX, XLS, CSV/TSV (UTF-8 first, then Shift_JIS;
`application/vnd.ms-excel` also accepts text because Windows labels .csv that way). Downloads verify the hash
(`GET /api/finance-intake/documents/:id/file`).

Import: sheet + header row → headers, first 20 rows and a guessed column mapping (`GET files/:id/sheet`) → preview
(`POST files/:id/preview` with `mapping`, `defaults`, optional `extras`: 新規 / 追加・更新 / 変更なし, nothing written) → import
(`POST files/:id/import`, optional `template: { name }` saves the column mapping, defaults and extras as an owner template).
Templates: `GET/PUT templates` (with `extras`). Batches: `GET batches` (with `extras`).

## File kinds (plan omf-order-mapping pieces 2-4)

Some customer order files are known by their own layout: `shared/finance-intake-filetypes.mjs` holds one table per kind (sheet,
header row 1, column → field or extra, the status table, what the kind computes). `recogniseFile` reads row 1 of each sheet only —
never every row — so a file that uploads today still uploads; `applyFileType` turns the rows of the kind's sheet into orders, notes
and checks. Kinds: `proxy-shop-order-list` (ショップ注文リスト), `proxy-auction-remittance-list` (オークション送金リスト), `proxy-order-sheet` (注文シート).

- Upload (`POST files`) answers `fileType { kind, name, sheet, headerRow, service, otherService }` for a known kind (else `null`) and
  `fileTypeNear { kind, name, sheet, column, expected, found }` when the first sheet's title is a kind's but a header differs: the
  file is then not a kind and the importer works as today, naming the column.
- `GET files/:id/sheet` without a sheet opens the kind's sheet; on the kind's sheet and header row it answers the kind's `mapping` and
  `extras` (instead of the guessed mapping) and `fileType`. Another sheet or header row is read exactly as today.
- Preview and import on the kind's sheet and header row (unless the body carries `fileType: 'off'`) use the kind's mapping, extra
  columns and fixed values: account blank, currency JPY, and the service name of the person's latest batch of that kind once one
  exists (the first import names it; the importer prefills the name used for the other kind, else the company name). A request that
  names another service, an account, another currency, another mapping or extra columns, or carries a template answers 409 naming
  「列の割り当てを自分で変える」; nothing is stored. The rows pass through `applyFileType` and `planImport` runs with `clearBlank`:
  only a value the kind itself lists as present and blank is cleared (a later table change), a blank cell never clears a stored
  value. Preview adds `fileType`, `summary { orders, totalRows, otherRows, unknownStatus, … }`, `checks [{ key, label, sum, total,
  ok, info? }]` and `notes`; a batch stores `fileType` and `checks { summary, checks, notes }`. A total that does not match is shown
  with both numbers and kept on the batch; the import still runs. A list without its total row has no total checks (the note
  `total-row-missing` says the totals were not checked).
- `fileType: 'off'` (the importer's 「列の割り当てを自分で変える」, or choosing a saved template) imports the kind's sheet as an
  ordinary mapping: total rows become records, as before. Navi's `preview_intake_import` and `apply_intake_import` take the same key.
- Every order of a kind carries the extra ファイルの種類. Extras keep the customer's words as the file writes them; only 購入状況 is
  translated, by the status table (주문완료・결제완료・현지도착・2차결제대기・2차결제완료・국제배송・처분 → 購入済み, 거래취소 → キャンセル;
  any other word → 受付中, reported with its count and kept in 元のステータス).

**ショップ注文リスト** (HTML text with an `.xls` name): the first sheet's first cell starts with `구매 주문 리스트` and the second
sheet's row 1 is the list's 21 headers. One record per order row (column 0 a number, 주문번호 filled); the `합계` row and any other
row are left out and counted. 결제일 → 注文日, 주문일 → 購入日, 현지주문총액 → 購入金額 (until the customer answers which amount is
paid) and extra 現地注文総額, 지불액 → extra 支払金; 주문자 → 購入アカウント; 결제방식 and 송료지불 as written. 물품정보 → 商品・依頼内容
with numeric character references (`&#215;`, which the text reader keeps) turned into their characters; the original row keeps the
cell as read. Checks: ten sums of
the order rows against the `합계` row (its first cell spans six columns, so each sum sits one column left of its header) and
현지주문총액 per card against the fourth sheet (a card line `LABEL` matches 결제방식 `…(LABEL)` or `LABEL`) and in all.

**オークション送金リスト** (HTML text with an `.xls` name): the first sheet's first cell starts with `경매 송금 리스트`, the second
sheet's first 21 headers are the list's and any header after them is blank (one row may spill four cells to columns 21-24). An
order row is a `YAHOO` row with a 送金日; a row paid under another auction is a `YAHOO` row whose 送金日 is `-`. 決済日 → 注文日,
送金日 → 購入日, 送金量 → その他手数料, 配送料 → 送料, the second 送金額 (by position) → 購入金額 and extra 全体合計, the first → extra
総送金額; Bid ID → 入札アカウント, 送金 ID → 購入アカウント, STORE → 出品者区分. A row paid under another auction is its own order with
its own status, 決済日, price, quantity and tax; its paying row is where the merged cell of the first 送金額 column that covers it
starts (merged cells by sheet position, less the range start): 購入日 = the paying row's 送金日, extra まとめ払い先 = the paying
auction, no 購入金額, 送料, その他手数料 or 購入アカウント. The paying order keeps its 送金額 as written (the whole payment) and gets
extra まとめ払い件数 (auctions the payment covers). Reported, the row still imports: a claim text naming another auction than the
merged cell (kept in 元の請求先表記), a row with cells beyond the headers (kept in the original row), a cancelled paying row, a
paid-under row with no merged cell (blank 購入日). Checks: 落札価 × 数量, 数量 and 消費税 over every auction, 送金量, 配送料, 追加 and
差し引き over the paying rows, against the total row (first cell over seven columns: each sum three columns left of its header); the
two 送金額 sums are information, with the payments that are not the sum of their lines listed (price × quantity and tax of every
auction in the payment plus the paying row's 送金量, 配送料 and 追加, less its 差し引き).

**注文シート** (xlsx; sheet names are not read): a sheet whose row 1 is `伝票番号, 一次決済日, 送金日, 商品金額, 商品url, 国内送料,
サービス手数料, フリマ手数料, 取引手数料, 処理担当者`, or the 7-header form without the three fees. When both forms are present the
10-header sheet is read and the other is compared with it (same 伝票番号, equal 商品金額 and 国内送料 per order; a difference is
reported). One order per row (伝票番号 filled). 一次決済日 → 注文日, 送金日 → 購入日 (date cells through the typed reader), 商品金額 →
商品価格, 国内送料 → 送料, the fees and 処理担当者 as extras. The links of 商品url are split at line breaks: the first is 店舗・商品URL,
all of them are kept in 商品URL（全件） with one space between them (the order page shows an extra on one line; the cell as written
stays in the original row) and their number in リンク数; a link written twice stays twice. 購入金額 = 商品金額 + 国内送料 and
購入状況 = 購入済み when 送金日 is filled, else 受付中 (the file has neither a paid total nor a status). Reported: links on two
websites (the first link's website is kept), a link that is not https (imported as written), an amount that is not a number. An
import writes extras without the 2,000-character limit of a hand edit; the order page sends only the extras that changed, so
saving another field of a many-link order works.

## 会社・登録番号の調査 (URL → company + T number)

The record page's card 「会社・登録番号の調査」 sends the record's 店舗・商品URL (https only) to the owner's research worker:
`POST /api/finance-intake/records/:id/research { revision, researchRevision, requestId, instruction? }` queues one lookup per record
(`GET` the same path reads it: `{ research, connected, settings, stale }`). The worker (`research-worker/`) claims it after statement
and evaluation jobs (`POST /api/finance-research/worker/intake/claim`, then `intake/:id/progress` and `intake/:id/result`), reads
the page with its usual tools, answers in `report.supplier { shopName, legalName, invoiceNumber }` with literal citations, and
verifies the number with `verify_invoice` when the NTA API id is configured (`registry`, as-of date = the record's 購入日 or today JST).
The page shows 法人名 / T番号 / 国税庁API照合 (登録あり（基準日 …） | 照合不一致 | 未照合（接続設定なし）) and the quotes;
「この会社とT番号を受付に保存」 (`POST …/research/confirm { revision, researchRevision, confirm: true }`) writes `values.supplierName`
and, when non-blank, `values.invoiceNumber` with a history line `kind: research` and marks the research `confirmed`. Nothing else is
written: no Supplier, no FinanceResearch row, no draft, no ledger entry.

States: idle → queued → working → ready | failed → confirmed; `failure` says why a row failed: `research_failed` (the worker gave
up), `not_claimed` (queued for 10 minutes with no connected intake-capable worker), `worker_lost` (a lease a full lease past its expiry with no re-claim).
Queued work remains claimable while a capable worker is connected but busy on earlier jobs.
Recovery happens at read time (page read or re-queue), by compare-and-set, with no new watcher: a late worker result meets 409, a
late claim finds nothing, and the page offers 「もう一度調べる」 (history keeps every attempt, up to 20).

Worker update: the new worker reports `intakeResearch: true` in its status (`research-worker/run.mjs`). Until the deployed PM2 worker
(`OhMyFinance-research`) is restarted on the released tree, the page says 「ワーカーの更新が必要です」 and queueing answers 409; an
agent without a recent call shows 「調査担当に接続できません」. The worker's own rules, such as which saved page reads it sets aside
(Collections, below), also change only with that restart: an old worker beside a new server keeps the old rule.

## Collections

Scheduled website and seller research uses a separately designated worker account. Its own per-order research takes priority. Among scheduled jobs the worker takes first lookups before repeats, websites before sellers, and the newest order first within each group. A waiting job remains queued while the worker is offline. An expired lease can be claimed once more. Results use the job's context and captured public pages. A PDF the worker read from a public address with its page reader (`read_page`) is marked `publicPage` and counts as a public page, so a number printed only in a PDF on the shop's own site is accepted. Mail attachments, the order archive, a printed page and attached documents carry no mark. A T number that the quoted page prints with spaces between its characters, as the tax office's page does, is accepted when the T and the 13 digits are the same and stand on one line. The server discards unused private sources and rejects a result that cites one. The worker must be restarted on a release that changes this rule: an old worker sends PDFs unmarked and they are refused.

The operator commands use `MONGO_URI`. Preview a change first or append `--apply` to write it. Removing a listed account retains its lookup rows and stops offering its jobs.

```sh
npx tsx scripts/manage-lookups.ts worker set <email-or-user-id>
npx tsx scripts/manage-lookups.ts worker show
npx tsx scripts/manage-lookups.ts accounts add <email-or-user-id>
npx tsx scripts/manage-lookups.ts accounts remove <email-or-user-id>
npx tsx scripts/manage-lookups.ts accounts show
```

The account list is stored in `financeintakelookupaccounts`. Website and seller jobs live in `financeintakelookups`, scoped by account. Captured pages live in `financeintakelookupevidence`, in two slots per lookup row. Known numbers live in `financeknownnumbers`, one store for every account: an entry holds a site or seller, its company, number and kind, and no account id. A finished lookup that found a number writes a `confirmed` entry; a site row (代引き) of any listed account's current customer list writes a `list` entry. An entry is never deleted: `removed` marks one whose later lookup found no number or whose list row is gone, and `shared` marks a list site set aside as a mall. `lookupId`, `loadIds` and `sourceRow` trace an entry for developers and never reach a customer.

For listed accounts the server scans new and edited orders at startup and every minute. Set `OMF_INTAKE_SELLER_PASS_MS=0` to disable the pass. The initial scan takes 500 orders at a time, ordered by update time and record ID. Subsequent passes look back ten minutes for late writes. A number is taken from three pools in order: the confirmed store, then the customer lists, then the web search. Each distinct HTTPS host gets one website lookup in its account only when neither pool answers it. A list row answers when every row for that host agrees and carries a company and a number with a valid check digit (not 無 or 対象外); when the account's orders on that host name more than one shop, the entry is set aside and the site is searched. An order answered from a pool shows `pool` (`confirmed` or `list`) and one note: 保存済みの番号（調査日 …）, お客様の表より for the account's own list, or 保存済みの番号（銀行・カードの表）. A block without `pool` is the web search's own line. The account's own found result, private ruling or correction always wins, and a correction never enters the store. A newly loaded list replays every listed account once. When the store changes, a waiting row the scan queued leaves the queue once its answer is stored; a row the customer re-read or corrected, a retry and a claimed row stay. A website or seller lookup that failed is queued again 12 hours after the failure and 12 hours after each further failure, three retries in all (`retries` on the row counts them); after the third failed retry it stays failed until a person retries it. Before a retry the store is read: a failed lookup the store answers is not retried, nor is a failed seller lookup the scan queued whose site sells its own goods (the site's company is the seller); a seller the customer asked for and an address with a fixed ruling keep their tries. The same site or seller is retried for one listed account at a time. A failure of the worker itself during an outage keeps its own rule: it is retried after the JST day changes and is not counted; if another lookup delivered a report between two outages of the same lookup, that rule ends for the row and the 12-hour rule takes over. A website lookup that finished without saying who sells there is searched once more on the next JST day, outside the count. A failed line carries 次回の定期処理でもう一度調べます while another automatic try is coming. A seller lookup that finished with no company found (会社情報は見つかりませんでした) is retried under the same rule: it is queued again 12 hours after it finished and 12 hours after each further finish or failure, on the same `retries` count (tries already spent on failures are not given again) and under the same holds: the store, a site that sells its own goods, and one listed account at a time, where a store that came out without a company for one listed account is not searched for another within the wait. Its line carries the same note while a try is left; after the third try it stays 会社情報は見つかりませんでした without the note until the customer re-reads it. This rule leaves every other finished lookup alone: a seller lookup that finished 個人 or 特定できません, a company found without a number, and a site lookup that finished without a company. A developer can retry failed lookups by reason, and a customer's re-read queues at once, whatever the wait and the count.

The list, the order's 購入サイトと販売者 section and Navi's intake reads show the website and seller results. The list searches those texts. For one order, `GET /api/finance-intake/records/:id/seller` returns its website block and one seller block per item link. A stored company or T number stays on the order and is labelled separately. These reads leave the order's revision and history intact. The company, number and website name come from captured pages. Another site's evidence is identified by its host.

The scheduled lookup reads the tax office's public detail page for the number printed by the business. The account's lookup row keeps the registration name, registration and end dates, source address and the JST day the worker captured it. Each order compares its own 購入日 with those dates. Orders with an unknown purchase day or bought after capture show the status on the capture day. A differing registered name appears beside the result. The existing per-order card uses its own Web-API verification.

The scheduled pass also reads pages captured before this reader shipped. When the worker omitted the matching page, it receives one follow-up job with just the public detail address. A missing page after that attempt or a page whose wording could not be read has its own status. The developer can retry either reason under サイトと販売者. Orders keep the company and number while waiting.

A page read that failed is saved like any other read: a shop's waiting room answers with an empty page, and the browser then shows its own error page under an address that is not https. Before the worker checks its saved pages it sets these aside: a web page after the job's first source that has no text or no title, or whose address is not https. The answer is checked against the pages that remain, so a failed read nobody quoted no longer costs the whole answer; an answer that quotes a page set aside goes through the worker's one correction step, like any quote that is not in the captured pages. The worker notes what it set aside (source id, address, and the reason `empty_text`, `empty_title` or `not_https`) in `skipped-sources.json` in its job folder, beside `evidence.json`, which keeps every read in full; the notes are not sent to the server. Every other fault in the saved pages still fails the job as `evidence_invalid`, and the server checks the whole posted list again. A public page whose title tag cleans to nothing is saved under its host. This holds for every job of the research worker (per-order research, evaluation, intake research, website and seller lookups) and takes effect when the PM2 worker `OhMyFinance-research` is restarted on the released tree.

The pass queues a seller lookup for each business item address, or once per Seller ID for an auction store, within the listed account. Item addresses are searched only on a site whose kind is 出店者が販売 or 出店者と個人, and not when the store already holds that seller. On a site that sells its own goods the site's company is the seller. While a site has no kind its items wait: the seller line shows the site's failure, or 販売者の種別を確認できませんでした when the site finished without one. A seller the account itself already found (a company or a private ruling on its own row) keeps its own line meanwhile. An account whose own seller row holds no answer, such as a failed lookup, shows the seller the store holds and gets the `number` row that reads its tax-office page. The kind may be quoted from a parent, child or `www` host of the same site, not from another shop's host on the same platform. A new order updates that seller's item address and requeues a failed Seller ID. When a website lookup finishes, older orders on that site also receive their seller lines. An order sheet retains a line for every item link.

Auction remittance lists supply their own STORE mark. For other auction links the server reads the auction's public page. It checks the auction ID and store flag in the page's item data. The pass allows three seconds between reads, handles the newest orders first and ends its page step on HTTP 403 or 429. Refusals, server errors and connection failures become eligible again on the next JST day. A missing page or an unrecognised store flag stays on the order with its reason. 開発者 → サイトと販売者 shows the counts per account and lets a developer reread pages for a chosen reason.

`financeintakerecords` (unique ownerId+key; `extra` per record), `financeintakedocuments` (unique ownerId+hash), `financeintakebatches`
(with `extras`; a file-kind import adds `fileType` and `checks`), `financeintaketemplates` (unique ownerId+name; with `extras`), `financeintakeresearch` (unique ownerId+recordId). All
owner-scoped by `financeUser`; collector tokens never reach these routes; the worker routes are scoped to the agent's owner.

Backup: full MongoDB plus the complete `OMF_DATA_DIR` directory, as for the finance collections (docs/finance-mapping-preview.md).
The older JSON backup screen does not cover intake.

## Verification

```sh
node --test scripts/finance-intake.test.mjs
npm run build
OMF_TEST_INTAKE_ONLY=1 node scripts/finance-integration.cjs
```

The integration's legs 19 and 20 are mandatory: 19 drives hidden real Chrome through `collector/browser.mjs` (needs
`npm ci` in `collector/` and Google Chrome); 20 runs one real `ResearchWorker.cycle()` with `OMF_TEST_RESEARCH_CLI` (claude CLI
path), `OMF_TEST_CLAUDE_CONFIG_DIR` (a subscription CLI login; the worker passes no API key) and `OMF_TEST_RESEARCH_PAGE` (a public
https seller page printing a T number). `OMF_TEST_INTAKE_MUTANT=1` skips both (the fixture's mutant runs).

Through the hub: `node scripts/zoomer-verify.mjs --run-fixture omf-intake.mjs --cwd <tree>` (never run the fixture directly).

The intake unit tests also exercise `ResearchTools.document()` with a stubbed extractor and `api('progress')` with captured
fetch calls, without a model or network request. The fixture reverts each reviewed tools change in memory and requires its
behavior assertion to fail. HTTP checks include a connected busy worker versus disconnected expiry, non-HTTPS URLs, the
research-history and active-job limits, and extra-column names that conflict with fixed fields.

## Typed Excel cells, purchase dates and same-file reimport (plan omf-monthly-reconciliation-20261020 F1)

The identifier sentence under Records holds for text cells and CSV/TSV, which are read as text. For XLSX/XLS **number** cells it
is qualified as follows. Only the intake sheet reader (`sheetOf` → `readWorkbook(bytes, { intake: true })` and
`sheetRows(workbook, sheet, { intake: true, notes })`) reads cell types; every position, blank row and original byte stays as before.

- Text cells: unchanged, zero prefixes included (`00123`).
- Integer number cells shown as General or in scientific notation: the actual value when it has at most 15 digits
  (`123456789012`, not `1.23457E+11`). Other number formats keep their formatted text: an intentional zero-padding format
  (`00000`) keeps `00123`, `#,##0` gives `12,800` (the money cleaning still applies).
- Number cells of 16 or more digits: Excel keeps only 15 significant digits, so the last digits are not in the file. The display
  text is kept (for example `1.23457E+15`), the cell is listed in `cellNotes.imprecise` and the preview warns
  (`imprecise-number`). No digit or zero is guessed; keep such IDs as text in the source file. The original file is retained by
  SHA-256 as before.
- The leading zeros of a number cell are not in the file either. An identifier field (注文・取引ID, 商品・明細ID, 外部注文番号,
  T番号, アカウント) mapped to a column with number cells gets the non-blocking preview warning `numeric-id`.
- Date-formatted number cells become `yyyy-mm-dd` (with ` HH:MM[:SS]` when a time is set), from the serial and the workbook's
  1900 or 1904 date system, in XLSX and XLS. A time-only format keeps its display.
- 購入日 normalization (`normalize`, also on hand edits): an unambiguous year-first date — `yyyy/m/d`, `yyyy.m.d`,
  `yyyy年m月d日`, `yyyy-m-d` — with an optional trailing local time becomes `yyyy-mm-dd` when it names a real day and time.
  `m/d/yy`, zoned timestamps (`…Z`, `+09:00`), impossible days (`2026/02/30`) or times and era dates stay exactly as written
  (the payments purchase view lists them as 日付未確定).

`GET files/:id/sheet` adds `cellNotes { numericColumns, dateColumns, imprecise (first 20: row, column, shown), impreciseCount }`.
`POST files/:id/preview` adds `warnings`, `cellNotes`, per row `identityChanged` and `provenanceConflict`, and the counts
`identityChanged` and `provenanceConflicts`. The importer shows these as notices; nothing is rejected.

The bank statement reader is not changed: `financeBankStatementService` (upload, preview, import and collector capture) calls
`readWorkbook`/`sheetRows` without options and keeps the released display text (`1.23457E+11`, `10/5/26`), so the keys of
existing bank rows do not move. The fixture reads the same workbook through the bank routes and requires the released text and
transaction-ID key; a deliberately changed default is caught.

Template headers: a saved template is still applied by column position. When its stored headers differ from the current
sheet's (NFKC, trimmed, position by position) the importer shows which columns differ; the mapping stays editable and preview and
import are not blocked. A template saved without headers is not compared.

Same-file reimport: when a corrected reading of the same file gives a row a new identity — the cells stored for that file row
(hash + sheet + row) differ from the current reading, with the same service and account — and exactly one active record came
from that row **and still carries the identity its stored reading produced** (fold of review omf-monthly-patch-opus55-20261020
F1: its key equals the external key of the stored cells under the current mapping and defaults, or that row's file-row key for
an ambiguous legacy row, and the current reading gives another key), that record is updated instead of a new one being created — its id, allocations, provenance and history are kept, its key becomes the
new identity, the history entry carries `identity { before, after, by: 'file-row' }` and the preview marks the row
（同じファイル行の受付のIDを変更）. This is how a record imported under an E-notation ID is corrected by reimporting its original file.
A second import of the same file with the same reading under another mapping or default (another service) is not a re-reading
and behaves exactly as before. A record whose identity no longer is its stored reading's — an order ID corrected by hand (even
when only another cell such as a date reads differently now), or a record already repaired from another file the released reader
had merged into it — is never re-keyed by a reimport: the row takes the conflict exit below and becomes its own record with
identity review, the hand-corrected or repaired record unchanged. Repeating the import is stable. Never merged: two or more records on that file row, a record already matched by
another row of the same import, or a new identity another record already holds — the row is flagged `provenanceConflict` (the
record ids, also kept as `conflict` in the history entry the import writes) and set to identity review. Archived records are not rebound. A key another record took meanwhile is counted as a
conflict like a revision change. There is no database migration: earlier records are found only when their original file is
imported again, and how many deployed records carry an E-notation ID is unknown (no production read was made).

## Evidence origin and staleness after edits (plan omf-monthly-reconciliation-20261020 F4)

`shared/finance-intake-evidence.mjs` decides where the shown 会社名 / T番号 come from: `research-confirmed` only while the stored
values equal `research.confirmed` and the 店舗・商品URL equals the researched URL (`research.context.merchantUrl`); `file-manual`
for stored values without that correspondence (imported, typed, or edited after confirmation); `candidate` for a value shown from
an unconfirmed report; `none`. Changing a value back restores the correspondence.

`GET records/:id/research` adds `research.context { merchantUrl, recordRevision }` and `attribution { origin, origins,
sourcesCurrent, differs }`. `stale` is now also true for a **confirmed** research once the stored 会社名, T番号 or the URL differ
from what was confirmed; the unconfirmed rule (record revision or URL changed since the lookup) is unchanged. The record page then
says which values changed after saving, labels the citations 調査時の根拠（現在の値と異なる）, shows 保存後に変更あり instead of
受付に保存済み and keeps 「もう一度調べる」. Nothing is hidden: report, citations and history stay. The research queue, worker
claim/progress/result and confirm write are unchanged, and registry verification is still only the equality of the active NTA row
with the number and legal name — a page citation is not a registry check.

**Registry basis date (fold of review omf-monthly-patch-opus55-20261020 F4).** The NTA registry check is made as of one day:
`registry.asOf`, the research-time 購入日, or the research day for an undated record. `attribution.registryBasis { asOf,
purchaseDate, current }` names it; it is current only while the record is undated (or its date unreadable) or its valid 購入日
equals that day. When the 購入日 later moves (a hand edit, or a typed reimport that now reads a legacy date), `purchaseDate` is
in `differs`, a confirmed research is stale and keeps 「もう一度調べる」, `research.verified` in the owner read is false and the
record page says 基準日 X の照合です。現在の購入日 Y では未確認です。 — while unchanged 会社名/T番号 keep their origin
`research-confirmed` (value origin and registry date validity are separate). Restoring the date restores the correspondence.
No research, worker, NTA call or confirm write changed; nothing is re-checked automatically. A research that found no supported
values (queued, working, failed, no supplier) has no differences, so no 調査時の根拠 / 調査後に変更あり label appears for it.

Verification: `node --test scripts/finance-intake.test.mjs scripts/finance-intake-evidence.test.mjs`; through the hub
`node scripts/zoomer-verify.mjs --run-fixture omf-monthly-reconciliation.mjs --cwd <tree>` (never directly).
