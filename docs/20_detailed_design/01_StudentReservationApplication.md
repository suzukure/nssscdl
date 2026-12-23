# 生徒 Application Component・予約API・認証HTTP 詳細設計

## 1. 適用範囲と正本

初期リリースの生徒本人による月間Schedule取得、単一予約Preview / Confirm、予約履歴Queryの4 Endpointを定義する。`docs/10_basic_design/06a_APICommonPrinciples.md` §2〜5、§8、§10、`docs/10_basic_design/06_APIOverview.md` §11、`05_BookingAndConcurrency.md` §4〜5、`03_ScheduleModel.md`、`04_ReservationModel.md`の業務境界を入力とする。一括予約、キャンセルは本書の対象外である。#840のStudent認証HTTP / Provider Flowは§10で定義する。D1物理Table / Index / SQL / migrationは `02_StudentReservationD1.md` を正とする。

図の正本は `../diagrams/plantuml/c4-student-reservation-components.puml` と `../diagrams/plantuml/student-reservation-sequence.puml`。C4 Level 3は `01_SystemArchitecture.md` の単一Application Worker内の論理責務を示し、別Deploy Unitを意味しない。

## 2. Component責務

| Component | 責務と境界 |
| --- | --- |
| Web/UI Presentation | 日付選択型Calendarと1日分一覧、枠選択時自動Preview、明示Confirm、確定結果・今後の予約・既存本人履歴、競合再確認を表示する。`AC-003-008`の再分類可能性を示し、金額と配送成功を表示しない。 |
| HTTP Router / API Adapter | Path、Method、JSON / Queryの形と型を検証し、Application View / ErrorをHTTPへ変換する。本人Identityや業務状態をRequest値から決定しない。 |
| Student Session / Authorization Guard | 各Requestで`06a_APICommonPrinciples.md` §10のStudent Session、期限・失効、Account / Role、最新access state / lifecycleを検証し、内部生徒IDを解決する。生徒の予約操作可否も確認する。Session失効は401、有効な認証済みSessionにStudent操作権限がない場合は403とする。D1正本・Request解決・Write内部Contextは`02_StudentReservationD1.md` §8を参照する。 |
| Schedule Query Application Service | 公開月と本人の確定状態から、各Slotにつき矛盾しない単一Viewを導出する。 |
| Reservation Preview Application Service | 対象Slot、公開、開始境界、占有、本人月間分類と既存未開始Reservationの区分差分を評価し、確認用ViewとExpected State Tokenを返す。業務状態は変更しない。 |
| Reservation Confirm Application Service | 最新確定状態を再評価し、Expected State一致と業務Guard成立時だけ予約Commandを確定する。結果はCommit済みのViewで返す。 |
| Reservation History Query Application Service | 本人のReservation履歴を安定順序でPage化し、ライフサイクル、欠席、実効分類を分離して返す。 |
| Reservation / Classification Domain Service | `BR-050〜059 / BR-066〜068` の予約可否、Slot View、月間算入、自動分類、実効分類、変更差分を計算する。 |
| Repository / Transaction Port | 確定業務状態の読取と単一予約Commandの原子的Commitを提供する。Guard失敗・Invariant異常では部分Commitしない。D1 Adapterの物理方式は `02_StudentReservationD1.md`。 |
| Audit Port | `REQ-940` に従う予約確定Audit義務を同じ業務Transactionへ渡す。 |
| Notification Intent Port | `REQ-101 / REQ-104` に従う予約確認および必要な区分変更Intentを同じ業務Transactionへ渡す。配送はCommit後の別責務。 |
| Student CSRF HTTP Adapter（設計、未実装） | §10.3〜4の取得GETを担当する。初回隔離評価のsession branchとProduction全契約の境界は§9.2。生成とunsafe POST検証は同じ純粋関数を共有する。 |

RouterはGuardを経ずにServiceへ本人対象を渡さない。Repository / Audit / Notificationの予約Confirm物理D1境界は `02_StudentReservationD1.md` を参照する。

## 3. 共通wire規則

- APIは`/api/...`でVersion Namespaceを設けない。本人APIは`/api/me/...`とし、対象本人を選ぶ`studentId`、メール、Google ID、RoleをRequestへ持たせない。Responseも内部生徒IDを不要に露出しない。本人は毎RequestのGuardから解決する。
- JSON fieldはlowerCamelCase。Resource IDとcursorはopaque stringであり、D1 rowid、内部sort key、保存Modelをwire契約にしない。API ModelとD1保存Modelを分離する。
- Business datetimeはRFC 3339のoffset付き文字列とし、Asia/Tokyoの業務日時として一意に解釈できる値を返す。例は`2026-11-01T10:00:00+09:00`。`{month}`は暦月`YYYY-MM`。時刻の業務判定は信頼できるServer時刻を使う。
- 明示したfieldは必須とする。配列は影響なしなら`[]`、次Pageなしなら`nextCursor: null`。Requestの未定義fieldは`INVALID_REQUEST`として拒否し、本人指定や更新値として利用しない。無効なPath / Query / JSON、型、`limit`も`INVALID_REQUEST`。
- 通常ResponseはJSON。PreviewはHTTP POSTだが業務状態を変えないQuery。ConfirmだけがCommandである。

## 4. `GET /api/me/schedule-months/{month}`

公開済み月のSlotだけを返す。未公開または存在しない月は`SCHEDULE_MONTH_NOT_AVAILABLE`。`slots`はSlot日時昇順、同時刻はServer内の安定順とする。各Slotの`view`は同じ確定状態から導出した次の1値である。

| `view` | 意味 |
| --- | --- |
| `bookable` | 本人が現在新規予約できる。 |
| `reserved_by_me` | 本人のconfirmed Reservationが現在占有する。 |
| `group_lesson` | GroupLessonが占有する。 |
| `unavailable` | その他の予約不可。開始済み、disabled、AdminHold、他生徒の占有等の内部理由を区別しない。 |

Response例:

```json
{
  "month": "2026-11",
  "slots": [{"slotId":"opaque-id","startsAt":"2026-11-01T10:00:00+09:00","endsAt":"2026-11-01T11:00:00+09:00","view":"bookable"}]
}
```

`reserved_by_me`に限り本人表示用の`reservationId`と`classification`（`standard | additional | not_applicable`）を追加してよい。他のViewにはこれらを付けず、他生徒の識別子・個人情報を返さない。不整合な未来Slot状態は予約可能と推測せずfail-closedする（`BR-067`）。

## 5. `POST /api/me/reservations/preview`

Requestは`{"slotId":"opaque-id"}`。Responseは次の形とする。

#865のHTTP実装はexact `POST /api/me/reservations/preview`、Queryなし、
`Content-Type: application/json`、UTF-8 body最大8192 byte、非空stringの`slotId`だけを受け付ける。
欠損・null・未定義field・重複key・不正JSON／UTF-8・超過bodyは`INVALID_REQUEST`。
HTTPSとRequest shapeの検査後、D1 §8.3のSession解決→§10.3のSession-bound CSRF / Origin→
業務認可の順とし、有効なforbidden SessionもCSRF検証後だけ403を返す。
Guard失敗・503またはCSRF不成立ではPreview read / coreへ進まない。
成功時は既存D1 read / pure coreから以下のViewだけを返し、全Responseは`Cache-Control: no-store`。
401だけ§10.2のSession Cookieを除去する。実装とisolated検証範囲は
[`src/README.md`](../../src/README.md) / [`tests/README.md`](../../tests/README.md)を参照し、public routeは有効化しない。

```json
{
  "slot": {"slotId":"opaque-id","startsAt":"2026-11-01T10:00:00+09:00","endsAt":"2026-11-01T11:00:00+09:00"},
  "previewClassification": "standard",
  "classificationChanges": [{"reservationId":"opaque-id","startsAt":"2026-11-08T10:00:00+09:00","before":"standard","after":"additional"}],
  "expectedStateToken": "v1.opaque"
}
```

`previewClassification`は`standard | additional`。`classificationChanges`は今回の予約によって実効分類が変わる**本人の未開始Reservationのみ**とし、`before` / `after`も`standard | additional`。開始日時とReservation IDの安定順で返す。UIは日時、新規分類、全差分を最終確定前に提示し、追加の場合は開始前に再分類され得る旨を示す。金額は示さない。

### 5.1 Expected State Token

ServerはPreview時点の業務Snapshotを決定的にcanonical化し、version prefix `v1.` とfingerprint（例: SHA-256のbase64url値）からなるopaque tokenを生成する。Snapshotには少なくとも、Guardが解決した本人、対象Slotとその日時・対象月、公開・利用可否・現在占有・開始境界を含む予約可否、信頼できる時刻で判定するLesson開始境界に必要な状態、最新の月間標準回数N、新規実効classification、本人の影響する未開始Reservation集合と各変更前後の実効classificationを含める。差分表示が空でも集合を明示的にcanonical化する。実装時はfield順、配列順、日時正規化、値型、versionごとのSnapshot定義を固定し、同一業務状態で同じtokenが得られるようにする。内部Snapshotや保存Modelはwireへ出さない。

Clientはtokenをそのまま保持し、Confirmでは`slotId`とtokenのみ送る。Tokenは認可・改ざん防止の唯一のSecurity boundaryではない。ConfirmはSession本人を再解決し、同じversionのSnapshotを最新確定状態からCommit直前に再計算してfingerprintを比較する。未知version、欠損・不正形式は`INVALID_REQUEST`。一致しても最新業務GuardとTransaction上の一意性・整合性を省略しない。PreviewはSlotの確保や将来のCommitを保証しない。

## 6. `POST /api/me/reservations`

#869の実装範囲はwrite前preparationのみ。Guard解決済み本人・Slot・Expected State Tokenから、
read前のcanonical v1形式検証、共有Primary captureと既存Preview計算による最新token再照合を行う。
現在の業務拒否を優先し、一致時だけimmutableなserver-only prepared stateを返す。
内部分類planは未開始算入対象の全automatic / effective before / afterを保持し、
§5のwire差分は実効値が変化するものだけを維持する。実装・検証範囲は
[`src/README.md`](../../src/README.md) / [`tests/README.md`](../../tests/README.md)を参照する。
#872はprepared stateからDB副作用のないserver-only Transaction write planと、以下の成功Viewのprojectionを生成する。
ID生成・本人一致・全分類Guard対象と実更新対象の分離・Audit / Intent exact encodingはD1正本§2 / §5を参照する。
#873はD1正本§5の内部single-batch executorを実装する。preparation / plan生成成功を予約成立と扱わず、
正常batch応答でのみ成功projectionを返す。応答不明の内部handoffはD1正本§5を参照する。
#874は応答不明時のread-only Primary verificationと最終server-only Transaction Portを実装する。
内部3分類と専用error codeはD1正本§5.1を参照する。HTTP接続・fresh revalidationによるHTTP分類は以下の#880を参照する。

#880のisolated `ReservationConfirmHttpAdapter` はexact `POST /api/me/reservations`、Queryなし、
`Content-Type: application/json`、UTF-8 body最大8192 byteを受け付ける。
Requestは非空stringの`slotId` / `expectedStateToken`の2 fieldだけとし、field順は問わない。
欠損・null・型不正・extra field・duplicate key・不正JSON／UTF-8・超過は400 `INVALID_REQUEST`、
非HTTPSは503 `SERVICE_UNAVAILABLE`とし、いずれもSession解決前に拒否する。
§10.3のSession解決→Session-bound CSRF / exact Origin・Fetch metadata→forbidden判定を経て、
#869 `prepare(slotId, expectedStateToken, { studentId })`を1回、成功時だけ#874 `commit(prepared, context)`を1回呼ぶ。
Contextは同じRequestの解決結果をそのまま渡す。tokenのcanonical形式検証と現在業務拒否の優先順位は#869を維持する。
成功時は最終Portのexact committed resultだけを201で返し、全Responseは`Cache-Control: no-store`。
401だけ§10.2のCookieを除去し、内部error / Session / raw read setを公開しない。

exact internal `REVALIDATION_REQUIRED`の場合だけ、同じRequestでfresh Primary Session解決を1回行う。
失効は401、forbiddenは403、DB / integrity失敗は既存503とし、認証成功後だけ同じ入力とfresh本人で
read-only preparationを1回行う。安全に確定した`RESERVATION_NOT_AVAILABLE` / `RESERVATION_WINDOW_CLOSED`は409 / reload、
`RESERVATION_STATE_CHANGED`は409 / repreview、DB / integrity失敗は既存503へ変換する。
再preparation成功で業務理由を証明できなければ503 `SERVICE_UNAVAILABLE`へfail-closedする。
CSRF再検証・write retry・ID / plan再生成は行わず、その他のTransaction errorではfresh revalidationもしない。
実装・partial evidenceは上記READMEを参照する。default Worker / public routeは未接続、Schema変更はない。

Requestは`{"slotId":"opaque-id","expectedStateToken":"v1.opaque"}`。正常時HTTP `201 Created`。Response例:

```json
{
  "reservation": {"reservationId":"opaque-id","startsAt":"2026-11-01T10:00:00+09:00","endsAt":"2026-11-01T11:00:00+09:00","reservationState":"confirmed","classification":"standard"},
  "slot": {"slotId":"opaque-id","startsAt":"2026-11-01T10:00:00+09:00","endsAt":"2026-11-01T11:00:00+09:00","view":"reserved_by_me"},
  "classificationChanges": []
}
```

`classificationChanges`のitemは§5と同形で、同じTransactionで実効分類が変わった本人の未開始Reservationを返す。Serverは本人の予約操作可否、公開月、Slot利用可否と占有、開始前、月間分類・既存Reservationへの差分、未来Slot Invariantを最新状態で再検証する。Preview後にSnapshotの業務上の意味が変わった場合は全体未適用の`RESERVATION_STATE_CHANGED`で再Previewへ戻す。Slotが現在予約不可、開始境界を越えた等の業務拒否も状態を推測して上書きしない。`standard → additional`と逆方向に同じ規則を適用する。

正常Commitは、新規ReservationとSlotOccupancy、必要な再分類、AuditLog、予約確認NotificationIntent 1件、必要な区分変更NotificationIntentを1つの業務Transactionで確定したことを意味する。`201`は外部Providerの受付・配送完了を表さず、Responseに配送成功fieldを設けない。UIは確定業務状態を画面に表示し、メール配送と混同しない。通知失敗で確定済み予約をRollbackしない。具体的なTransaction Guardと通知pickup境界は `02_StudentReservationD1.md` を参照する。

## 7. `GET /api/me/reservations`

#888のisolated `ReservationHistoryHttpAdapter` はHTTPS / exact GET・Path / bodyなしを検査し、
未定義・重複Queryを拒否する。`limit`はdecimal digitsのみで既定50、1〜100。
毎Requestで既存`StudentAccessGuard.authorize()`を使い、本人IDだけをQuery Serviceへ渡す。
GETではSession CSRFを要求せず、401 Cookie除去と全Responseの`Cache-Control: no-store`は既存HTTP共通処理を再利用する。
ApplicationはD1正本§4の順序・`limit + 1`・cursorを使い、型・件数・重複・日時・enum異常を
`INTEGRITY_STATE_UNAVAILABLE`、不正cursorを`INVALID_REQUEST`、D1 / signing利用不能を`SERVICE_UNAVAILABLE`とする。
`TC-F-005-01`はApplication / D1 / HTTP partial evidenceのみ。default Worker / public routeは未接続で503を維持する。

Queryは`limit`（任意、既定50、1〜100の整数）と`cursor`（任意、opaque string）のみ。`startsAt DESC`、同値はopaque `reservationId`に対応するServer内部の安定tie-breakerで全順序とし、sort keyをwireに露出しない。Cursorはその全順序における直前Page末尾の位置を表す。初回はcursorなし、次Pageは返された`nextCursor`をそのまま送る。不正なcursorは`INVALID_REQUEST`。Page間に状態が変化した場合のSnapshot固定は約束しない。

```json
{
  "items": [{"reservationId":"opaque-id","startsAt":"2026-11-01T10:00:00+09:00","endsAt":"2026-11-01T11:00:00+09:00","reservationState":"confirmed","attendanceState":"none","classification":"standard"}],
  "nextCursor": null
}
```

`nextCursor`は続きがあるときだけopaque string、それ以外は`null`。`reservationState`は`confirmed | student_cancelled | school_cancelled | system_cancelled`、`attendanceState`は`none | absent`、`classification`は現在の実効区分`standard | additional | not_applicable`。取消、欠席、分類対象外を単一状態に統合しない。本人の履歴のみを返す。

## 8. Application Error contract

失敗時は以下の共通JSON envelopeを返す。`message`は利用者向け、`retry`は次の行動を表す安定値`none | repreview | reload | later`。HTTP statusだけを業務分岐の唯一の情報にしない。

```json
{"error":{"code":"RESERVATION_STATE_CHANGED","message":"表示後に状態が変更されました。内容を再確認してください。","retry":"repreview"}}
```

| code | HTTP | 適用と`retry` |
| --- | --- | --- |
| `INVALID_REQUEST` | 400 | Path / Query / JSON / token形式が不正。`none`。 |
| `UNAUTHENTICATED` | 401 | 有効な認証済みSessionがない。`none`。 |
| `FORBIDDEN` | 403 | 認証済みだがStudent role / self-scope操作権限がない。`none`。 |
| `SCHEDULE_MONTH_NOT_AVAILABLE` | 404 | 指定月が公開済みでない。`none`。 |
| `RESERVATION_NOT_AVAILABLE` | 409 | 対象Slotが予約不可または本人の新規予約条件を満たさない。`reload`。 |
| `RESERVATION_WINDOW_CLOSED` | 409 | Server時刻でSlot開始以降。`reload`。 |
| `RESERVATION_STATE_CHANGED` | 409 | Preview後の重要状態または分類影響が変化した。`repreview`。 |
| `SERVICE_UNAVAILABLE` | 503 | Maintenance、環境identity / feature exposureのfail-closed、D1障害等。`later`。 |
| `INTEGRITY_STATE_UNAVAILABLE` | 503 | 永続化済みInvariant違反等の整合性異常。`later`。 |

#831の人間判断で確定した、Schedule Query HTTP統合に使用する利用者向け`message`は以下とする。既存code / HTTP / retry / 認可・fail-closedの意味は変更しない。

| code | message |
| --- | --- |
| `INVALID_REQUEST` | 入力内容を確認してください。 |
| `UNAUTHENTICATED` | 認証が必要です。 |
| `FORBIDDEN` | この操作は利用できません。 |
| `SCHEDULE_MONTH_NOT_AVAILABLE` | 指定された月の予定は利用できません。 |
| `SERVICE_UNAVAILABLE` | 現在サービスを利用できません。時間をおいて再度お試しください。 |
| `INTEGRITY_STATE_UNAVAILABLE` | 現在予定情報を利用できません。時間をおいて再度お試しください。 |

#608の人間判断を#865で同期した、単一予約Previewの409固定messageは以下とする。
既存code / HTTP / retryの意味は変更しない。`CSRF_INVALID`の固定messageは§10.8を参照する。

| code | message |
| --- | --- |
| `RESERVATION_NOT_AVAILABLE` | この枠は現在予約できません。予定を再読み込みしてください。 |
| `RESERVATION_WINDOW_CLOSED` | この枠の予約受付は終了しました。予定を再読み込みしてください。 |

404では未公開と不存在を区別せず、401ではSession失効理由を説明しない。503ではD1障害内容や永続化Invariantの具体的異常を説明しない。

`FORBIDDEN`の利用者向け`message`は「この操作は利用できません。」とし、内部Role、lifecycle、Resourceの存在を説明しない。Security Suspensionや削除等でSessionが失効した場合は`UNAUTHENTICATED`を使い、403のために失効Sessionを有効扱いしない。Confirmではtokenと最新Snapshotが異なる場合に`RESERVATION_STATE_CHANGED`を使う。Preview時点から予約不可なら`RESERVATION_NOT_AVAILABLE`、開始済みなら`RESERVATION_WINDOW_CLOSED`を使う。認証・利用可否などのGuardを先に評価し、token一致だけで確定しない。409では安全に導出できるときだけ`error.latestSlot`（§4の本人向けSlot itemと同形）または再Previewに必要な本人向け情報を付けられる。これは完全な競合列挙を保証しない。SQL Error、Constraint / Table / Column名、内部Invariant code、他生徒の識別子・個人情報を返さない。内部診断は技術Log / Monitoringへ分離する。

## 9. UI / API FlowとTraceability

Sequence正本はPlantUMLを参照する。各RequestでGuardを通す。初回JST月GETから最初の予約可能日を選び、日付選択で1日分一覧へ移動する。bookable枠選択で自動Previewし、日時・新規分類・既存未開始本人予約への全差分を確認した後だけ明示Confirmを許す。`201`では確定状態と今後の本人予約を表示する。`409`では安全な最新Slot Viewまたは再取得案内から新Preview・人間再確認へ戻す。開始済み等は既存履歴で確認する。Google / Magic Linkの認証HTTP / Provider Flowは§10、永続化・Session発行合成はD1正本§9を参照する。

### 9.1 #608 Browser presentationと状態遷移（#892／#1108）

対象は `/student` の公開月確認→単一Preview→明示Confirm→本人履歴である。標準HTML / CSS / Browser JavaScriptと既存TypeScript / Workers構成を最小選択とし、新SPA framework、router、状態管理package、汎用design system、E2E専用基盤を先行導入しない。配信・buildのexact方式は、既存CIで新Browser sourceのbuild / lint / testが可能なことを後続実装Issueが確認して定める。本設計は未検証の配信方式を固定しない。

#894のread-only実装は `src/web/` の標準HTML / CSS Grid / TypeScriptを採用する。今回限定の人間判断による総作業量比較は次のとおりであり、実測工数やlibraryの品質評価ではない。

| 候補 | 再利用と今回追加になる責務 | 判断 |
| --- | --- | --- |
| FullCalendar Standard 6.1.21 Vanilla global（MIT） | month / list / navを再利用できるが、固定bundleと日本語localeの供給・整合値・same-origin配信・更新、UTC-coercion補正、個別a11y・履歴が必要。 | 今回見送り |
| EventCalendar standalone（MIT） | dayGrid / listを再利用できるが、bundle / style / version / 権利・配信・時刻mapping・個別a11y・履歴が必要。 | 今回見送り |
| HTML / CSS Grid / Browser APIs + 既存TypeScript | button / Gridを再利用し、小さい月暦・4状態・本人履歴だけを実装する。third-party供給・更新・framework / bundle pipelineを増やさない。 | 採用 |

`npm run build` はWorker dry-run前に `tsc -p src/web/tsconfig.json` でBrowser ES modulesを `dist/student/` へ生成し、HTML / CSSを同directoryへコピーする。server moduleをBrowser buildへimportしない。#922段階1は評価専用configのWorker-first assetsを準備し、固定origin / URL / MIMEとbuild存在を検査する（詳細・正式normal部分実証と未検証境界は `../../tests/README.md` の#922節）。#537の隔離専用entrypoint / configからだけ参照する。通常 `wrangler.jsonc` のassets / route、`src/index.ts` の全503は変更しない。HTTPS / asset serving / Browser統合はこのbuildで成立したと扱わない。

Calendarの日位置・曜日は `YYYY-MM` とUTC getterを用い、業務時刻をUTC解釈しない。RFC3339 `+09:00` を厳密に検査しJSTを端末timezoneと独立して表示する。4 Slot Viewは同一投影を用い、`bookable`以外は新規予約不可。他生徒PIIや内部占有理由は表示しない。

#1108では従来のCalendar/List排他モードを廃止し、月間カレンダー下に「選択日の時間枠一覧」を常設する。初回はJST当月GET→最初の`bookable`日選択。当月200空き0または404 `SCHEDULE_MONTH_NOT_AVAILABLE`だけ翌月を最大1回確認する。401は古い要求でも認証停止、403/503/通信断・不正応答は空きなしと扱わず探索しない。手動月変更は指定月1回のGETとその月の最初のbookable日選択に限り、予約可能日なし／404では日付未選択を案内する。初回自動選択・手動月変更だけではPreview/Confirmや日別一覧へのscrollを行わない。遅延した初回応答は手動変更を上書きしない。

各日セル内に全Slotの`○` bookable／`×` unavailable／`済` reserved_by_me／`グ` group_lessonを左から開始時刻順（同時刻は安定順）に表示する。凡例には「左から開始時刻が早い順」と明記し、グループレッスンは同日記号列の下に各開始／終了時刻と「グループレッスン」を文字で併記する。選択日セル全体の背景色＋「選択中」文字・native button状態・accessible labelを同期し、色だけに依存しない。明示的な日付選択時は対象日の全Slot一覧へ非アニメーションでscrollし、見出しにkeyboard focusを移す。枠0件でも案内する。カレンダーへ戻る操作だけなら選択月日・枠・有効Previewは維持する。320 CSS pxではカレンダー内の局所scroll・折返しで情報を省略しない。

月GETと履歴GETはsame-origin/no-storeで別々の要求世代を照合する。明示月／日／枠変更では旧Preview/tokenを無効化するが、**201後の同月read-only再取得は月変更ではないため予約確定した日付を維持**する。後着旧GET・取得失敗によって201成功・直近成功目印を消したように見せない。Historyは既存cursorでPage取得し、再読込はcursorなし、Page間Snapshot固定を主張しない。内部error messageは出さず§8の固定案内を使う。401は要求世代に関係なく認証停止、本人情報・memory CSRF/token・直近成功強調を破棄する。

| Browser状態 / 操作 | 表示・遷移と送信条件 |
| --- | --- |
| 初回表示 | JST当月GET、bookable0／404のみ翌月GET1回、最大2か月。最初のbookable日を選択。障害を空き0件と誤認せず、日付自動選択だけではPreview/Confirm/scrollなし。 |
| 明示月変更 | 指定月GET1回と最初のbookable日選択。空き0・404なら日付未選択を案内。旧枠/Preview/token無効。追加翌月探索・自動scrollなし。 |
| 明示日付選択／戻り | 日別全Slot一覧へ移動・focus。日付変更で旧Preview/tokenを無効化。カレンダーへ戻るだけでは月日枠・有効確認を変更しない。 |
| bookable枠選択／再選択 | 旧Preview/tokenを直ちに無効化し、必要時§9.2 Session CSRF取得GET→§5 Preview POSTを自動Query。専用Previewボタンなし。年月日・Slot・要求世代を照合。 |
| Preview中／200確認 | 取得中・失敗・現在選択との不一致では「予約する」無効。正常200の必須field／型／日時／分類・`classificationChanges`全件の日時とbefore/after・tokenを検証・提示し、AC-003-008の追加注意も表示した後だけ「予約する」を有効化。後着旧CSRF/Preview/旧finallyは新世代のbusy/確認状態を上書きしない。 |
| Confirm中 | 明示「予約する」1回で§6の`slotId/expectedStateToken`のみをPOSTし、tokenは送信前に消費。結果判明まで月日枠変更と二重Confirmを抑止し、書込み自動再送なし。 |
| 201成功 | 同月・同日を維持しCommit済みの予約と区分・全差分を提示。未開始の間、カレンダー「済」と日別詳細／確認領域下の「今後の予約一覧」を更新し、直近1件だけ文字色＋「今回予約」で強調。Schedule／Historyを独立にread-only再取得し、取得失敗や404は201失敗・空予約と読み替えない。通知Intent commitと配送成功は別。 |
| 今後の予約一覧・本人履歴 | `GET /api/me/schedule-months/{month}`の`reserved_by_me`だけから、**表示月内の未開始・本人confirmed**を日時昇順に投影。見出し「今後の予約一覧」に「表示月：YYYY年MM月」を併記。取得成功で0件なら空案内。開始済みはSchedule上`unavailable`になり得るため一覧外。開始済み・取消・欠席等は既存§7本人履歴を維持し、全履歴cursor走査や月別APIは追加しない。 |
| 強調・失敗・競合 | 直近成功IDはPreview/tokenと別のJS memory1件のみで月日移動でも対象月へ戻れば強調可能。次201で置換、reload/401で消去。409はfresh Schedule→新Preview・人間再確認。403は利用不可、503／通信断／結果不明は予約成功を推測・自動Confirm再送しない。read-only状態確認だけ許容。 |

Expected State TokenはUI memoryのみでSnapshot・独自TTLを扱わない。Previewは書込みを伴わないQuery、ConfirmだけCommand。Session/CSRF/本人Guard、分類・占有・時刻・業務競合再検証、D1原子性は§3〜8のまま。旧要求世代の応答・終了処理で新しい確認を再有効化しないが、古い401でも停止する。未受信201をread-only履歴から「今回成功」と推定しない。

Native control／label／live region／可視focus、calendar内部局所scroll、日別一覧折返しとkeyboard・320pxの操作性を維持。実Browser scroll/focus／本人による操作評価と、既存synthetic/DOM partial evidenceは別の保証。#926は旧明示Previewの歴史的実装証拠であり、新UI契約の成功証明ではない。#929の独立予約入口、旧read-only WorkerのPOST 503、§9.3 Gate A〜Dは不変。

### 9.2 Browser Session / CSRFと隔離composition

#928は `tests/fixtures/reservation-student-service.ts` に非公開・non-runnableのfactoryを置き、既存D1 / HTTP部品だけを合成する。3 GETは既存read-only factoryへ委譲し、固定trusted config不備は全ルート503、許可POST内は§5〜6の契約を維持する。synthetic compositionの検証範囲・既存trace・封印条件は [`tests/README.md`](../../tests/README.md) の#928節を正とする。実local D1証明#931、Worker activation#929、実Chrome#930の順とし、このfactoryで実CommitやGate全体のPassを主張しない。

#931のfile-isolated local D1試験は同READMEの#931節を正とする。既存Production migrations・厳密seed・実Session / CSRFを使い、このfactoryのPreview → Confirm → DB照合 / 本人Historyを検査する。#928のsynthetic成功と実行済みD1証拠を区別し、試験追加だけで実CommitのPassを主張しない。public route・read-only評価Workerの境界は変更しない。

Session Cookieと取得GET / unsafe POSTのProduction正本は§10.2〜4、D1 Guard / Write predicateはD1正本§8、履歴cursor署名は同書§4を参照する。UIはHttpOnly Cookieを読まず、全APIをHTTPSの同一originへsame-origin fetchする。canonical originはServer設定の完全一致値とし、Request Hostから作らない。CSRF取得GETのsame-origin検証とunsafe POSTのOrigin / `X-CSRF-Token` / Fetch Metadataを省略しない。

初回評価では有効Sessionから `GET /api/auth/student/csrf` の `scope: "session"` を取得し、CSRF tokenをmemoryだけに保持する。storage / URL / Logへ保存しない。#896は#865 `src/http/student-session-csrf.ts` の生成式を一つの純粋関数 `createStudentSessionCsrfToken` へ抽出し、取得と検証で共有する（domain separationを変更しない）。未公開の `src/http/student-session-csrf-get.ts` は既存 `StudentSessionResolver` を注入し、実Session解決後だけ生成する。**Productionのsession / preauth双方の契約は維持する**。先行session branchは評価専用入口に限定し、Sessionなしではtokenを返さず401へfail-closed、不正 / 失効Sessionも401、判定不能は既存503とする。preauthの発行 / 再利用やAuth flowの完了は証明せず、Production取得Endpointへの接続は全契約実装・検証後の別責務とする。#898のtest-owned seed、#899の非公開3 GET service、#902の専用入口 / config / lifetime鍵の準備と部分証拠は `../../tests/README.md` を参照する。実localhost HTTPS Listener / cert検証とtrusted seedのpersistent D1 runtime proofは `../../tests/README.md` の#904 / #906 opt-inを参照する。Session付きread-only 3 GETのHTTPS検証runnerは `../../tests/README.md` の#908 opt-inを参照し、正式実証と補助fixtureを区別する。#914の同一cert / port直列handoffと非永続BrowserContextのCookie / read-only GET検証は同READMEの#914節を参照する。#914の正式実証と#922のDOM証拠を区別する。#922段階1は同一Contextの実read-only DOMと別の合成DOM検証コードを準備し、2026-10-10の[正式normal単発CI #38025821104](https://github.com/suzukure/nssscdl/actions/runs/38025821104)で実Chrome / 同一HTTPS assets / 本人read-only DOM・失効401・正常owned cleanupを部分実証した。別の承認による[正式intentional単発CI #38029294402](https://github.com/suzukure/nssscdl/actions/runs/38029294402)で、本人/別本人のGETと本人DOM成功直後の指定例外についてBrowser・Worker停止、同一unit正常終端・owned cleanup・期待exit1も実証した。実cursor複数ページ・実404 asset-missing・実403 / 通信断・予期しない障害やtimeout時cleanupは未実証で、Preview / ConfirmとGate全体の判定は後続に残す。

| composition案 | 初回評価への判断 |
| --- | --- |
| default Workerをflagで評価用に切り替える | 採用しない。通常 `src/index.ts` の503と `wrangler.jsonc` のremote binding / routeなしを維持し、fixture / 評価routeへの到達を開かない。 |
| 評価専用entrypoint / configで既存Adapterを明示合成する | 採用する。HTTPS local Worker / 隔離local D1へ既存4 API、Production StudentAccessGuardとProduction Repository / Transaction Adapterを接続する。exact file / command、cert / origin整合は後続で実証する。 |
| 固定fake Guard / HTTP debug loginでBrowser操作する | 採用しない。D1本人解決・失効・Write predicateの証明にならず、認可迂回になる。既存単体mapping fixtureの用途をBrowser評価へ昇格しない。 |

operator / trusted test setupだけが隔離DBへ架空Student / Account / Session / 公開Slotをseedする。全Production migrations（[適用順の正本](../../migrations/README.md)）と既存Self Scope / single-batch Guardを再利用し、test-only番号をProduction番号として流用しない。Session tokenの生成・hash保存はD1 §8.2を満たし、test-owned BrowserContextへ§10.2属性のCookieを設定する。通常HTTPにseed / login入口を設けず、identity header / query / env、token allowlist、allow-all Guardで本人を注入しない。実利用者data・Production resource / credentialは使わない。

cursor用鍵はoperator / trusted server setupでWeb CryptoのHMAC-SHA-256署名鍵を生成し、評価環境専用のserver-only `CryptoKey`を既存Codec constructorへ注入する。localではtest lifecycle内で保持し、Browserへ渡さず終了時に破棄する。remote provisioningは#537の承認済みsecret store手順の責務で、通常vars / Request / Query由来の鍵、source hardcode、Production鍵共有、client bundleへの混入を禁止する。setup権限を通常Student / Admin Roleに渡さない。Session / CSRF / HMAC key、メール・PIIをURL、Log、Screenshot / trace等のArtifact、証跡に残さない。

後続compositionのproofは、(1) default entrypointのimport / build artifact / route / configから評価fixtureへ到達不可、(2) defaultへの `/student` / CSRF / 4 APIを含む実Requestが503、(3) 評価側が実GuardとProduction D1 Adapterを使い、seedはtest entrypointに限定され、任意identity入力で迂回不可、(4) config / binding / secret identity不一致でfail-closed、(5) Production Provider・Scheduled side effectへ接続不可、を静的検査とruntime assertionで確認する。UI非表示だけをproofとしない。fake Providerの観察とReservation / Audit / Intent / outboxのCommit観察は分離し、実配送を主張しない。

### 9.3 評価Gateと後続責務

#1104の人間用Operatorは `tests/evaluation/booking-operator.mjs` の明示opt-inだけを入口とする。credential-free controllerとBrowser/Workerを別の非root User transient unitへ置き、controller側の同一Runのseed capabilityを保持したまま、Browser/Worker unitの同一Invocation終端・cgroup空・両port閉鎖後に独立D1 readbackを行う。既存予約Worker/config、empty-only seed、TLS/NSS・公開Playwright APIを再利用し、formal system.slice / 120秒child・180秒ownerは変更しない。準備5分・人間操作20分・cleanup3分・総30分（controller User unitのhard cap）、未知・中断・期限切れでは単発所有停止後に保持する。手順・finite fixtureと実WSLg操作の証拠境界は `../../tests/README.md` の#1104節を正とする。実機実行は別Goで、実装／CIからGate A〜D・#930 401・#608受入を主張しない。

#929は `tests/evaluation/reservation-worker.ts` / `wrangler.reservation.jsonc` の独立localhost入口で#928 factoryを利用する。固定HTTPS `127.0.0.1:8789`、専用 `EVALUATION_BOOKING_DB`、6静的資産・既存3 GET・Preview / Confirmの2 POSTだけを許可し、Origin / Session / CSRF / Transactionの判断は既存Adapterへ委譲する。read-only `worker.ts` / `wrangler.jsonc`、8788の証拠・seed / snapshot・通常Production全503は維持する。strict config検査とisolated HTTP fixtureの証明範囲・専用persist境界は `../../tests/README.md` の#929節を正とする。実HTTPS / Chrome・owned cleanupを起動せず、新proof infrastructureを追加しない。実D1の先行部分証拠#931とsynthetic HTTP応答を区別し、実画面の統合証明は#930へ残す。

Gate A〜Dの評価責務・検証層分担は [`01_TestPlan.md` §7.1](../40_test/01_TestPlan.md#71-608初回隔離評価のgate892)、証跡・完了判定は同§9 / §12を正本とする。deploy / migration / rollback / cleanupの共通正本は `../10_basic_design/01_SystemArchitecture.md` §6とする。

正常1予約は同じ本人・対象buildのUI Preview→明示Confirm一回→同じ予約IDの本人History / DB readbackを統合して評価する。拒否時のAPI / Browser認証・認可・UI停止と同じ拒否操作のD1不変確認、Browser固有の代表試験、環境管理の安全性確認はTestPlanの因果境界・同一性条件に従って分担できる。D1原子的Transactionの正本は `../10_basic_design/05_BookingAndConcurrency.md` §5と `02_StudentReservationD1.md` のままとし、ここに別の検証ルールを定義しない。

2026-10-12の#994（source / Proof SHAはTestPlan §7.1）は正常系positive partialに限定する。#1054のCookieなし401は `bn-month-ot; evidence=unproved`、#1055の合成401は原因探索であり、401 Browser負例の成功へ算入しない。Gate A残件〜D / #608 Done / Production Readyは未達で、#1071の文書同期は#930の実行実証Doneを意味しない。

| 後続の責務単位 | 依存・Doneの引継ぎ |
| --- | --- |
| #608 read-only presentation | §9.1の月選択 / calendar・list / 4 View / 本人履歴。既存wireとAC→TCを維持し、配信・build方式の既存CI適合、keyboard / focus / narrow viewportを検証する。 |
| #537 CSRF取得 | §9.2の共有生成関数・session branch・preauth fail-closedを局所検証する。Production全契約は§10.3〜4を維持し、未実装分と非公開proofを明示する。 |
| #537 trusted seed / isolated runtime composition | CSRF取得と既存Adapterに依存し、HTTPS / cert / exact origin、実Guard、Production migrations、専用entrypoint / config / key、静的・runtime隔離proofを揃える。UI実装を同じrunへ詰め込まない。 |
| #608 Preview / Confirm interaction | read-only presentationとCSRF取得に依存し、確認state・全差分・二重操作抑止・201 / 409 / 401 / 403 / 503・結果不明からの回復を既存TCで検証する。実画面での合成評価は次の責務。 |
| #537 local Browser / 実画面操作評価 | UI interactionと隔離compositionに依存し、Gate Aの正常・競合・失効・障害・fake ProviderとCommitの分離、利用者による探索的評価を証跡化して#608 / #537へcheckpointする。 |
| #537 必要時remote deploy / rollback proof | Gate A後、具体差分・費用・復旧 / 撤収方法の人間承認に依存する。Gate BのD1証拠とdeploy / migration / check / rollback / cleanup手順・実行identityを残す。Gate C / Dは別判定のまま保持する。 |

後続Issueは本設計のmain反映後にfresh R/C/P/Bと実績から独立単位・依存順・受入条件を確定して起票する。本設計で起票・実装・承認・deploy済みとはしない。§10の残Auth flow / preauth全実装は#537の認証後続責務へ引き渡し、session先行実装をProduction readinessとしない。

### 9.4 Traceability

| 詳細設計箇所 | 上位識別子 | 既存要求ベースTest |
| --- | --- | --- |
| §2〜4・§9.1 Schedule / Self Scope | REQ-001 / 002 / 006、AC-001-001〜005 / AC-002-001〜005 / AC-006-001、BR-015 / 017 / 018 / 067 / 068 / 090 | `docs/40_test/02_FunctionalTestSpecification.md` の対応TC |
| §5〜6・§9.1 Preview / Confirm | REQ-003 / 101 / 911、AC-003-001〜008 / 016〜022、AC-101-001〜002、BR-050〜059 / 066〜068 / 112 | 同上、および `02a_ReservationOwnershipTestSpecification.md` / `02b_RequirementsV1.6V1.7TestSpecification.md`（TC-F-003-08〜09） |
| §7・§9.1 今後の予約一覧・本人履歴 | REQ-005、AC-005-001〜003、BR-062 / 066 / 067 / 068 | `02_FunctionalTestSpecification.md` の対応TC |
| §9.1 Browser操作・日時表示 | REQ-902 / 903 / 907、AC-902-001〜003 / AC-903-001 / AC-907-001〜002 | `03_NonFunctionalTestSpecification.md` のTC-NF-902-01〜02 / TC-NF-903-01 / TC-NF-907-01〜02（初回対象の部分証拠） |
| §8 Error / Audit | REQ-914 / 940、POL-014、BR-111 | `03_NonFunctionalTestSpecification.md` の対応TC |

`REQ-911 / 914 / 940`、`OOS-001 / 002`を含む既存POL→BR→REQ→AC→TCの関係は変更しない。予約確認のwireに月間回数・料金は含めず、管理者代理予約を導入しない。D1物理Schema / migration / Transaction Guardは `02_StudentReservationD1.md` で確定する。単一予約Application実装は、詳細設計・基盤確定後に#608配下の後続実装Issueとして切り出す。#536は本体build / test / PR CI基盤、#537は操作評価環境、#538はAI Developer runtime適合を扱う。

## 10. Student認証HTTP・Provider Flow契約（#840）

### 10.1 適用範囲・Component・入力

本節は`../10_basic_design/06a_APICommonPrinciples.md` §10のStudent境界を具体化する。Session物理正本・共有predicateは`02_StudentReservationD1.md` §8、Provider flowの永続化・原子的合成は同書§9を正とする。Admin認証、認証方法の明示追加／統合、プロフィール変更、Invitation管理Command全体は定義しない。新規登録に必要な氏名・所有確認済み連絡先と登録許可の接続だけを含む。Production migration / Adapter / route activationは行わない。

| Component / Port | 入力・出力と責務 |
| --- | --- |
| Student Auth HTTP Adapter | wire、Cookie、CSRF / Originを検証し、安全なApplication結果だけを返す。Clientの`studentId / accountId / role / providerResult`を受け付けない。 |
| Student Auth Application Service | Login / Registration / Logoutを制御し、検証済みidentity、既存binding、登録許可をD1 Transaction Portで再照合する。 |
| Google OIDC Port / Adapter | Server保持のcode verifier / nonce hash、callback codeからREQ-202適格の検証済み`{issuer, subject, verifiedEmail}`または§10.8の分類を返す。raw tokenをApplicationへ返さない。 |
| Magic Link Mail Port / Adapter | Commit済みChallengeの宛先と短期リンクだけを送る。Provider受付／結果不明／失敗を抽象化し、AccountやSessionを作成しない。 |
| Turnstile Port / Adapter | tokenと信頼する送信元から`verified / rejected / unavailable`を返す。Clientの成功flagを信用しない。 |
| Auth Transaction Port / D1 Adapter | Rate Limit予約、pre-auth / Challenge、binding、登録、Session発行・失効を同一業務D1で処理する。 |
| Magic Preview Read Port / D1 Adapter | 現在のpre-authとMagic ChallengeをPrimaryで読み、確認用emailまたは安全な失敗分類を返す。 |
| Student Session / Authorization Guard | §2およびD1 §8.3のRequest解決を担当する。Auth成功のResponseを次Requestの認可ticketにしない。 |

外部credential、endpoint、client ID、canonical Application originは環境ごとにServer設定から与え、Request Host / forwarded header / Client redirect URLから作らない。未設定・環境不一致は503でfail-closedする。Provider設定変更・Secrets投入は本Issueでは行わない。Google / Turnstile / Resendの実Provider compatibilityは§10.10の未検証事項とし、Adapter実装で公式契約を確認する。

### 10.2 Cookie・Session発行／削除

| Cookie | 属性と寿命 |
| --- | --- |
| `__Host-student_session` | opaque token（D1 §8.2）。`Secure; HttpOnly; SameSite=Lax; Path=/`、Domainなし。`Max-Age = max(0, expires_at - Response時のServer UTC秒)`、最大2592000秒。 |
| `__Host-student_preauth` | 独立した32 byte乱数のcanonical base64url 43文字。`Secure; HttpOnly; SameSite=Lax; Path=/`、Domainなし。最大1800秒、D1の固定expiryに合わせ残秒を設定する。SessionでもActorでもない。 |

`Lax`はGoogleのcross-site top-level GET callbackを受けるために選択し、CSRF対策は§10.3を併用する。Student Cookieだけを読む。Admin CookieからStudent Actorを導出せず、同名Cookieが複数ある場合は曖昧に選択しない（Sessionは401、pre-authはflow失敗）。本契約のHTTPはHTTPSのみとし、local / isolated fixtureでもSecureを弱めてProduction契約へ混入させない。

新Session CookieはD1の発行Commit成功後だけ設定する。通常Request、CSRF取得、Idle経過で更新・延長しない。再Loginは新Sessionを作り、同Browserが提示した期限切れ等の旧Student Sessionがある場合は新発行と同じbatchでその旧Sessionだけを失効させる。他BrowserのSessionは維持する。pre-auth tokenをSessionへ昇格しない。

Cookie削除は同じname / Path、Domainなし、`Secure; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`で行う。Sessionが期限切れ・失効・利用不能なら401でSession Cookieを削除する。D1障害・判定不能の503では削除しない。LogoutはServer失効が確定した後だけCookieを除去して成功とする。pre-auth CookieはLogin / Registration成功、期限切れ・明示的なflow終了で除去する。callbackのstate / browser不一致だけで他の正当なflowを失効させない。停止・削除時は他BrowserのCookieを直接消せないため、Server一括失効を正本とし次Requestで除去する。

**CSRF取得GET限定の例外（#1199、方式B）**：pre-authの期限切れ除去より§10.3の応答規則を優先する。期限切れ確認後も旧Cookieの削除headerは返さず、再発行成功時だけ新Cookieで置換する。遅延した失敗応答で並行GETが設定した新Cookieを消さないためである。Sessionの401での除去、Login / Registration成功・明示的flow終了時の除去は従来どおりとする。

### 10.3 CSRF・Origin・共通wire

認証関連Page / API / callbackは`Cache-Control: no-store`と`Referrer-Policy: no-referrer`を返す。CORSによる他originへのcredential / CSRF公開は行わない。JSON Requestは`Content-Type: application/json`、objectの未定義field・重複key・Query parameterの重複を400で拒否する。記載したfieldは必須、`?`付きfieldだけ任意で、省略とnullを混同しない。Request bodyはUTF-8で最大8192 byteとし、超過は400。token / Cookie / code / state / nonce / verifier / email / Provider本文をアクセスLog、Audit、URL診断、エラーへ反射しない。

Session-bound CSRF tokenは`base64url(SHA-256(UTF8("student-csrf-v1:" + rawSessionToken)))`（paddingなし43文字）とする。pre-auth用は独立domain `student-preauth-csrf-v1:`とraw pre-auth tokenから同様に導出する。DB保存のSession hashからは生成しない。tokenを`GET /api/auth/student/csrf`で`{"csrfToken":"…","scope":"session"}`または`scope:"preauth"`として返し、UIはmemoryだけに保持する。Sessionが提示された場合はD1 §8.3を評価し、有効ならsession用、不正／失効なら401を返す。Session Cookie不提示の場合だけ有効pre-authを再利用し、なければ新規pre-authをCommitしてCookieとtokenを返す。pre-auth期限を延長しない。

#1199の非公開GETは不正・重複を含むSession提示時にpre-authへfallbackしない。Session不提示時のpre-auth重複は400 `AUTH_FLOW_INVALID`、有効行の再利用は200でSet-Cookieなし、欠損・単一の形式不正・未知・期間外は新規発行とする。新規・再発行ではD1 §9.2のCommit成功を確認し、応答時に固定期限の残秒が正の場合だけ200で新Cookieとそのtoken由来のCSRFを返す。暗号処理失敗、確定Rollback、Commit結果不明、D1障害・判定不能、応答時の期限到達は§10.8の503とし、Set-Cookie（削除を含む）もCSRF tokenも返さない。旧期限の延長・復活、同一Requestでの再試行をしない。匿名unsafe入口は無効pre-authを発行し直さずflow失敗とする。

CSRF取得GETは設定originと一致するOrigin、またはOrigin欠損かつ`Sec-Fetch-Site: same-origin`を要求する。cross-site、null Origin、その他の欠損は403。通常Page navigationはこのAPIの代替ではなく、Pageからsame-origin fetchで取得する。

#896の非公開session branchは§9.2の限定実装とする。Fetch Metadataが明示された場合は`same-origin`以外を403で拒否し、HTTPS / canonical設定originとRequest URLの不一致・設定異常は既存503、exact Method / Path・Query / body条件の不成立は400とする。成功・失敗とも本節のno-store / no-referrerと§10.2のCookie規則を適用し、既存unsafe POSTの検証契約は変更しない。preauth-only / Cookieなしも401であり、上記Production preauth契約の実装・公開を意味しない。

`POST / PUT / PATCH / DELETE`等、GET / HEAD / OPTIONS以外の全Student Cookie利用Request（業務QueryのPOST Previewを含む）では、設定originとの完全一致Originと`X-CSRF-Token`を必須とする。tokenはcanonical形式を検査してconstant-time比較する。`Sec-Fetch-Site`が存在してsame-origin以外なら拒否する。Originのsuffix一致、Referer fallback、Host由来allowlistを使わない。認証済み業務操作はSession検証→CSRF→業務認可、匿名Login開始・Magic要求／preview／consume・登録はpre-auth検証→CSRFの順とする。Google callback GETはこのheader検証の例外で、§10.5のstate / nonce / PKCE / browser bindingを必須とする。Magic Link bearerはpre-auth CSRFを置き換えない。OPTIONS / HEAD / GETでSession発行・Logout・Magic consumeを実行しない（検証済みGoogle callbackだけは別契約）。

### 10.4 EndpointとUI wire

認証入口Pageは`/student/login`、Magic着地Pageは`/student/login/magic`、登録Pageは`/student/register`とする。Page GETでMagic / Invitationをconsumeしない。認証後は`/student`へ進み、Client指定return URLは受け付けない。

| Method / path | Request | 成功Response |
| --- | --- | --- |
| `GET /api/auth/student/csrf` | body / Queryなし | §10.3の200 JSON。必要時pre-auth Cookie。 |
| `POST /api/auth/student/google/start` | `{invitationToken?: string}`、pre-auth CSRF | `200 {"authorizationUrl":"…"}`。UIがtop-level navigationする。 |
| `GET /api/auth/student/google/callback` | `code` + `state`、または`error` + `state`。Provider補助parameterはAdapterだけで扱う | 成功時Session Cookie + `303 Location: /student`、新規時`303 Location: /student/register`（proofはServer保持）。 |
| `POST /api/auth/student/magic/request` | `{email: string, turnstileToken: string, invitationToken?: string}`、pre-auth CSRF | `202 {"status":"accepted"}`。配送・登録有無は返さない。 |
| `POST /api/auth/student/magic/preview` | `{token: string}`、現在Browserのpre-auth CSRF | 未消費の有効Challengeから`200 {"email":"…"}`。consumeせず確認対象だけを返す。 |
| `POST /api/auth/student/magic/consume` | `{token: string}`、現在Browserのpre-auth CSRF | 既存Login: Session Cookie + `200 {"next":"student"}`。新規: `200 {"next":"registration"}`（proofはServer保持）。 |
| `GET /api/auth/student/registration` | pre-auth Cookie、§10.3のsame-origin GET検証 | 有効proofから`200 {"email":"…"}`。生Provider token、内部IDを返さない。 |
| `POST /api/auth/student/registration` | `{name: string}`、pre-auth CSRF | Session Cookie + `201 {"next":"student"}`。nameはtrim後1〜100 Unicode code point、制御文字不可。本人識別根拠にはしない。 |
| `POST /api/auth/student/logout` | `{}`、Session CSRF | 当該Session失効Commit + Cookie除去、`204`。 |

Magic LinkのメールURLは設定originの`/student/login/magic#token=<opaque>`とする。UIはfragmentをmemoryへ取り込んで直ちに`history.replaceState`でURLから除去し、外部resourceを読まず、preview POSTで有効Challengeの認証先emailを表示し、「このメールで認証する」確認操作後にだけconsume POSTを送る。previewとconsumeはそれぞれリンクを開いたBrowserの§10.3のpre-auth CSRF検証を必要とする。要求元Browserへのbindingは設けない。previewの照合と返却値は§10.6、consumeの再照合はD1 §9.2に従う。メールscannerのGETでは認証しない。Invitation入口も`/student/login#invitation=<opaque>`で同じURL除去を行い、選んだGoogle start / Magic requestへだけ渡す。Invitationのメール送信／管理EndpointとAdmin認証は別責務。

同BrowserではGoogle start / Magic consumeでpre-auth内の古い登録proofをsupersedeする。Magic consumeは同じbatchで当該Browserの未完了Google flow（claimedを含む）もsupersedeし、遅れて戻るGoogle callbackが新proofを上書きしない。既存Student Sessionを持つBrowserは匿名認証flow開始前にLogoutを完了する。匿名Endpointへ有効Student Sessionを併送した場合は`AUTH_FLOW_INVALID`を返し、Account切替・統合を暗黙に行わない。

### 10.5 Google OIDC Authorization Code Flow

1. startはpre-auth / CSRF / Originと送信元Rate Limitを検証する。Serverは独立した32 byte乱数のstate、nonce、code verifierを生成する（各canonical base64url 43文字）。D1でpre-auth hash、purpose `student_google_login`、state hash、nonce hash、verifier、固定callback URI、任意Invitation hash、開始時刻と600秒期限を保存する。任意招待はStudent招待表で照合し、有効行だけのhashを保持する。未知／期限切れ／使用済み／supersededはNULLへ解決し、既存Loginの条件にしない。旧未完了Google flowを同BrowserでsupersedeしてからCommitする。
2. Google OIDC AdapterはServer設定のauthorization endpointへ`response_type=code`、`client_id`、固定`redirect_uri=<origin>/api/auth/student/google/callback`、`scope=openid email`、state、nonce、`code_challenge=base64url(SHA-256(ASCII(verifier)))`、`code_challenge_method=S256`を付ける。offline access / refresh token / profile scopeを要求しない。authorization URLのoriginもServer設定と照合する。
3. callbackはstate / codeまたはerrorの形を検証し、pre-auth Cookie hashとstate hash、purpose、期限、未claim / 未消費 / 非supersededをPrimaryで照合する。codeとerrorの併存、state欠損／重複、不正Browserは`AUTH_FLOW_INVALID`。callback失敗のProvider messageは使わない。正当に対応するflowだけをD1条件付き更新＋`changes() = 1` CHECK assertで一度claimする。
4. claim Commit後、Adapterだけがtoken endpointへHTTPS formで`grant_type=authorization_code`、code、同じredirect URI / client ID、保存verifierとServer secretの`client_secret`（client_secret_post）を送る。credentialをauthorization URLへ付けない。D1 Transactionを外部呼出中に保持しない。code交換・Google Loginを自動Retryしない。失敗／応答不明／途中終了のclaimを未使用へ戻さず、利用者はstartから再操作する。
5. ID tokenの署名（許可algorithmはRS256のみ、Server設定のtrusted issuerの鍵）、issの設定値との完全一致、audへの当該client ID包含、azpがある場合の当該client ID一致（aud複数ならazp必須）、整数exp / iat（`iat <= now < exp`）、nbfがあれば`nbf <= now`、nonce hash一致、非空stable sub、email、`email_verified = true`をAdapterが検証する。鍵取得先をtokenのURL fieldから選ばず、署名未検証claimを使わない。時刻はServer UTC、期限等値を無効とし許容clock skewは0秒とする。access / refresh / ID tokenと不要claimは業務DBへ保存せず処理後破棄する。署名／nonce／claim不成立は認証拒否、鍵取得不能等は利用不能として分ける。
   署名・上記claim検証後に§10.6の単一正規化を適用し、REQ-202の方式Aを判定する。Gmail以外は検証済みtoken内の有効な非空hdだけを根拠とし、URL指定やメールの見かけからWorkspaceを推定しない。hdは一時利用後に破棄する。不成立は既存bindingを照会せず AUTH_FLOW_INVALID とし、後続UIで存在非開示のMagic Link案内を行う。
6. 検証済み`{issuer, subject, verifiedEmail}`とServerのflow IDをApplicationへ渡し、§10.7のbindingを実行する。既存Accountならflow消費・bindingの最終再照合・§8.4 Session発行を同じPrimary batchでCommitする。新規ならServer pre-authに登録proofを保存してflowを消費する。proofの期限は元Google flowとpre-authの期限の小さい方で、Sessionはまだ発行しない。

stateを知るだけ、Google成功flag、ClientからPOSTされたID tokenではこのFlowを成立させない。error callbackもvalid state / browser照合後に当該flowを終端化する。callback errorは§10.8の安全なcodeだけを持つ`303 /student/login?error=<code>`とし、code / state / Provider error本文をLocationへ付けない。

#1203の非公開[Application / Port](../../src/application/student-google-flow.ts)は同一Requestで検証済みのpre-auth hash、信頼するplatform IP、Server設定の固定callback URIを使う。start、code、errorはそれぞれ§10.6の同じ `reserveGoogleSource` で独立に予約し、予約Commit確認後だけD1 §9.2の該当batchへ進む。後段の失敗で予約を戻さない。正常Commit応答を確認したstartだけがstate / nonce / S256 challengeとURIを、codeだけがflow ID / verifier / nonce hashとURIをServer内部へ返す。error終端のCommitは認証成功を意味しない。callback codeやProvider error本文はこのPortへ渡さない。

#1217の非公開[Application](../../src/application/student-google-provider.ts)は#1203のCommit後だけ[Adapter](../../src/infrastructure/student-google-oidc.ts)に接続する。Workers標準のFetch互換PortとWeb Cryptoを使い、追加依存なしで固定HTTPS先から公開鍵を取得し、kidに一意に対応するRSA署名鍵で検証する。redirectは禁止。交換と鍵取得にはServer設定の通信期限を適用し、通信断・timeout・応答欠損や矛盾は AUTH_PROVIDER_UNAVAILABLE、明示的なcode拒否（400 invalid_grant）は AUTH_FLOW_INVALID とする。失敗時はD1 §9.2の終端結果を確認し、消去不明なら結果不明を維持する。成功時は#1219の非公開最終consumeへ進む。同一Requestで確認したclaimのBrowser、state hash、ID、nonce hash、固定URI、verifier、claim時刻、元の固定期限と任意Invitation hashを検証済みidentityとともにD1 §9.2へ渡す。公開接続は後続。

#1219は既存Loginと新規所有確認のいずれかを一回の最終batchで確定する。旧Session失効対象は同一RequestでServerが特定したid / hashだけを受ける。既存Loginでは正常Commit確認後に限り新Session tokenと期限を内部返却し、所有確認ではproof保存の成否だけを返す。Loginと所有確認に共通する失敗処理は§10.8を正とする。

### 10.6 Magic Link・悪用防止・配送

emailは単一のaddr-specとする。制御文字はtrim前に拒否し、前後空白を除去してから内部空白、display name、複数addressを拒否する。

- local-partはASCII atextの非空atomを単一dotで連結する形式に限定する。atextはASCII英数字と `` !#$%&'*+-/=?^_`{|}~ ``。先頭・末尾・連続dot、引用符付きlocal-part、非ASCII local-partは受理しない。有効な文字と大小文字を保持し、Provider固有のdot除去・plus除去・alias統合・local-partのcase foldingは行わない。
- domainは非空のdomain名とし、WHATWG URLのhostname変換でIDNA ASCII lowercaseにする。IPv4／IPv6 domain literalとURL固有のuserinfo・port・path・query・fragment・escapeを拒否する。URL parse成功に加え、変換結果のdomain名構文を確認し、末尾dotがあれば不正入力として拒否する。IDNA変換で末尾dotになるUnicode文字も対象とする。canonical IPv4および非canonicalな数値表記からIPv4に変換されたhostを含め、IP hostは拒否する。
- 表示／配送先の`email`はtrim後の原文、`email_key`は保持したlocal-partと変換後domainを`@`で連結した一致keyとする。Non-Gmailも同じ規則で受理する。Student認証・Invitation・将来の連絡先変更と一意性判定・送信先Rate Limitはこの単一規則を共用する。所有確認、binding許可、配送可能性にはそれぞれ別の確認が必要となる。

requestの順序はwire / pre-auth CSRF / Origin→送信元Rate Limit→Turnstile検証→送信先Rate Limit予約→Challenge保存→Commit後Mail Portである。送信元はplatformから得る信頼する接続元であり、Clientの`X-Forwarded-For`等を使用しない。Turnstile AdapterはServer secretに加え設定hostname / action `student_magic_request`への一致を検証する。Turnstile失敗・利用不能なら送らない。

送信先制限は`AC-210-002`の60秒1回・rolling 3600秒5回・rolling 86400秒10回（設定可能）。送信元は初期rolling 60秒20回・3600秒100回、Google start / callbackは送信元rolling 60秒30回とし、環境設定で変更可能、Account恒久lockにしない。Request予約はD1時刻Tで`T-window < accepted_at <= T`を数え、同じbatchで上限assertと新行保存を行う。メール制限keyは`SHA-256(UTF8("student-magic-destination-v1:" + email_key))`、送信元は`SHA-256(UTF8("student-auth-source-v1:" + platform正本のIP文字列))`をlowercase hexにした値とし、bucketを別列で区別して平文をRate Limit表へ保存しない。IPv6はplatformのcanonical表現を使い、表現の違いで同一送信元制限を分割しない。登録有無にかかわらず同じ送信先予約処理を行い、配送抑止／失敗でも成立した予約を返還しない。

送信元予約の独立CommitとTurnstile検証成功を確認した後に限り、送信先予約と同じ`first-primary` sessionでD1 §9.2の計画用候補を事前に読める。候補だけで送信許可・正常抑止を決めたり予約処理を省いたりしない。Accountの存在・利用可否、登録許可、送信可否は送信先予約の`acceptedGuard`成立後に同じbatch内の最新状態で判断する。正常な上限到達時は登録有無や候補の業務上の不整合にかかわらずChallengeを作成・失効せず正常抑止する。事前読取不能・応答不正・無効pre-authによるbatch未実行は正常抑止と区別する。

送信先制限、未登録Invitation Only、有効でない招待、停止・削除済みAccount、配送失敗／結果不明でもrequestは同じ202 / JSONとする。送信元制限だけ429、Turnstile拒否は400、Turnstile／D1共通障害は503（Account lookupより前の共通処理）。登録有無によりstatus、header、body、配送待ち時間を変えない。Responseはメール送信を待たず、Commit後の1回のbest-effort送信をWorkerのpost-response実行へ渡す。durable Delivery RecoveryをこのFlowの前提にせず、途中終了・配送失敗は公開再要求で回復する。事前読取を含むAccount Enumeration防止策はHTTP接続前に判断し、接続時に登録済み／未登録の公開応答とレスポンス時間傾向を比較検証する。

#1205の非公開[Application / Port](../../src/application/student-magic-request.ts)は当該Requestで検証済みのpre-auth hashと信頼するplatform IPをwire入力から分離する。`reserveMagicSource`の独立Commit確認後だけTurnstile Portへ進み、`verified`のときだけ送信先Commandを実行する。送信元制限は待ち秒数を伴う`AUTH_RATE_LIMITED`、検証拒否は`AUTH_CHALLENGE_REJECTED`、利用不能・結果不明は`SERVICE_UNAVAILABLE`とする。送信元予約を返還しない。D1 §9.2で送信可能な保存を確認できた場合だけ、現在の配送先とmemory上のtokenをServer内部へ返す。正常抑止、未実行、確定Rollback、結果不明に配送材料はない。HTTP応答、実検証・配送は未接続。

Challenge tokenはSessionと独立した32 byte乱数（canonical base64url 43文字）。DBはASCII tokenのSHA-256 lowercase hexだけを保存し、`purpose = student_magic_login | student_magic_register`、Student scope、正規化配送先、既存ならaccount IDと現在login address、任意Invitation hash、D1発行時刻と900秒期限をbindingする。新要求は同じ宛先・Student scopeの古い未使用Magic Challengeをpurposeに関係なくsupersedeし、Google / Invitation / メール変更purposeを失効させない。

#1223の非公開[Application / Port](../../src/application/student-magic-preview.ts)は、現在のRequestでServerが検証したpre-auth hashとMagic bearerを別々に受ける。既存のcanonical検査後にbearerをhash化し、両hashをD1 §9.2の一度のPrimary読取りに渡す。両purposeの有効Challengeから確認用の保存配送先だけを `{email}` で返す。previewは読取り専用で、認証・登録・Account利用可否を確定しない。表示結果はconsumeの入力や許可根拠に使わない。失敗は§10.8に従う。

consumeはtoken hash、purpose、`created_at <= T < expires_at`、未消費／非supersededを同じPrimary batchでassertする。login purposeは保存accountと現在Magic login addressの一致もassertし、メール変更後の旧リンクで認証しない。Challenge消費・binding／利用可否Guard・Session発行を同じbatchに合成する。register purposeは新規所有確認proofを現在Browserのpre-authへ保存しChallengeを消費する。proof期限は元Challengeとpre-authの期限の小さい方で延長しない。未知／期限切れ／使用済み／superseded／purpose不一致はいずれも`AUTH_FLOW_INVALID`とし、Tokenを復活・別purposeへ転用しない。

#1212の非公開[Application / Port](../../src/application/student-magic-login.ts)は既存Login専用。現在のRequestでServerが検証したpre-auth hashと、同Browserの失効対象として特定済みの旧Sessionのid / hash（対象なしならnull）を、Magic bearerと分けて受ける。§10.7の発行ContextはD1 §9.2でChallenge hash・purposeとAccount・roleから組み立て、単独発行口を設けない。正常Commitを確認した場合だけ新Session tokenと期限を当該Request内に返す。結果不明時は再発行しない。匿名unsafeのSession併送判断は§10.10に残す。

#1215の非公開[Application / Port](../../src/application/student-magic-register.ts)はregister専用。現在のRequestでServerが検証したpre-auth hashとMagic bearerを分けて受け、両hashだけをD1 §9.2へ渡す。正常Commitを確認した当該Requestにだけ所有確認の成功を返す。proofはServer内に保持し、Actor・Session・登録許可を生成しない。登録確定は§10.7、HTTPのSession併送判断は§10.10を参照する。

Mail AdapterはProvider受理／結果不明／最終失敗を内部で区別し、公開202にProvider message IDを出さない。安全かつ冪等と公式契約で確認した一時障害だけREQ-912の最大3回・exponential backoff / Retry-Afterを適用できる。受理後・結果不明・Permanent Errorを盲目的再送せず、未検証なら自動Retryしない。生tokenは送信処理memoryだけに置き、永続outboxや通常予約通知へ入れず処理終了時に破棄する。Magic配送失敗は通常Dashboard／管理者手動再送対象外とする。

### 10.7 Binding・Registration・Session issuance内部Context

§10.5で適格と判定されたGoogleは`(issuer, subject)`のStudent bindingを最優先する。既存bindingが停止／削除等で利用不能なら新規登録へfallbackしない。未bindingの場合だけ、一意なActive Studentの同一正規化verified連絡先emailへ自動linkする。既存bindingのStudentとemail一致先が別Studentでもmerge・付替え・連絡先の上書きをしない。未verified emailをlinkに使わない。Magic loginは現在連絡先と同期したStudent Magic login addressを使い、Client emailからActorを直接生成しない。

登録proofはServer検証済みidentityとその所有確認email、元flow ID / purpose / 期限、pre-auth hash、任意Invitation hashを保持する。Registration GETはこのemailを返し、Clientにemail / subject / roleの編集権を与えない。登録POSTの同じbatchで最新binding／verified連絡先を再読込し、既存一意Accountへ解決できればそちらを利用して重複作成しない。異なるemailのAccount統合は行わず`AUTH_FLOW_INVALID`。同じidentity / emailへの並行登録はUNIQUEとCHECK Guardで一方のみ確定し、Rollback後のPrimary再照合で再操作を案内する。

新Studentが必要な場合だけ最新Registration modeを読む。Openなら所有確認済みemailから作成、Invitation Onlyなら`purpose = student_invitation`、72時間期限、未消費／非supersededの招待が必要。同じbatchで招待を消費する。Openでは招待を登録許可として使わず消費もしない。Invitation emailは登録許可／配送先でありGoogle認証emailとの一致条件にしない。新連絡先はProvider flowで所有確認したemailとする。招待は既存StudentのLogin条件には使わず、既存Login成功時にconsumeしない。招待管理側は再発行時に同じInvitationの旧Tokenをsupersedeし、期限を新発行から72時間として新hashを渡す。

新規の場合は新しいStudent ID / Account ID、active lifecycle、SecurityAccess active、氏名とverified連絡先、Student専用AuthMethodを同じbatchで作成する。削除済みの同emailは個人情報削除・匿名化完了と一意性解放後だけ再利用し、旧ID／履歴／Sessionへ再接続しない。proof消費、必要な招待消費、binding、§8.4 Session発行のどれかが不成立なら全Rollbackする。

Session issuanceへ渡す内部型は`{accountId, roleScope: "student", sourceFlowId, sourcePurpose}`とする。`accountId`は同じbatchで作成または既存bindingから解決した`student_accounts.id`、残りはServer永続flowから得る。Account IDだけのClient入力やProvider tokenを受け付けない。発行AdapterはD1 §8.4のpredicateを初期／最終assertし、flow消費／binding再照合も同じ成功境界で確認する。以後の業務Request ContextはD1 §8.3の`session_id / token_hash / student_id`へ収束し、source flowを認可ticketに使わない。

#1221の非公開[Application / Port](../../src/application/student-registration-confirm.ts)は入力の氏名を検証し、同一RequestでServerが検証済みのpre-auth hashと特定済み旧Session id / hashを別の内部Contextから受ける。Google・Magic双方の既存proofをD1 §9.2で登録確定へ接続する。新Sessionのtokenと固定期限はbatch応答をすべて照合した場合だけ内部返却する。

### 10.8 Error・失効・Logout

§8のJSON envelopeとretry値を再利用する。新auth codeのmessageは以下の固定文とし、Provider Adapterの生errorは公開しない。

| code | HTTP / retry | message・適用 |
| --- | --- | --- |
| `AUTH_FLOW_INVALID` | 400 / none | 認証を完了できませんでした。認証操作を最初からやり直してください。Token／state／binding／登録許可不成立を区別しない。 |
| `CSRF_INVALID` | 403 / reload | 操作を確認できませんでした。画面を再読み込みしてください。Origin / CSRF不成立。 |
| `AUTH_RATE_LIMITED` | 429 / later | 要求が多すぎます。時間をおいて再度お試しください。送信元制限だけ。`Retry-After`は超過した送信元windowが解放されるまでの秒数（複数なら最大、最小1）を返す。 |
| `AUTH_PROVIDER_UNAVAILABLE` | 503 / later | この認証方法を利用できません。別の認証方法を使うか、時間をおいて再度お試しください。Google経路の到達不能・鍵取得不能等。 |
| `AUTH_CHALLENGE_REJECTED` | 400 / reload | 確認を完了できませんでした。画面を再読み込みしてください。Turnstile拒否。 |

不正JSON等は既存`INVALID_REQUEST`、D1 / Turnstile障害・環境Gateは既存`SERVICE_UNAVAILABLE`（代替経路が必ず解決するとは案内しない）、永続化Invariant異常は既存`INTEGRITY_STATE_UNAVAILABLE`。Mail障害だけはrequestの202へ隠蔽し内部観測する。code検証不成立／Google利用者取消は`AUTH_FLOW_INVALID`、Google利用不能は`AUTH_PROVIDER_UNAVAILABLE`へAdapterで分類する。HTTP status／生Provider文字列だけからAccount状態や原因を推測しない。

非公開Magic previewは不正形式・未知・期間外・消費済み・superseded・対象外purpose・pre-auth不成立を共通の `AUTH_FLOW_INVALID` で返す。Server Context不正・hash処理失敗・読取り不能／応答不正は `SERVICE_UNAVAILABLE`、D1 §9.2で検出した保存値の不整合は `INTEGRITY_STATE_UNAVAILABLE` とする。全失敗でemailや内部材料を返さず、同一Request内で再試行しない。

Google検証成功後、最終consumeが未実行または確定Rollbackの場合だけ、D1 §9.2の同一有効claim限定のverifier消去を最大1回試行する。消去の正常Commitを確認できれば元の最終consume失敗分類を保持し、終端不成立が確定すれば終端の安全な分類を返す。終端結果不明はcallback全体を `unknown / SERVICE_UNAVAILABLE` とし、元の最終consume確定失敗は内部で区別する。最終consume自体の結果不明では追加終端・Primary再照合を行わない。いずれも再交換・最終consume再試行・Session/proof再発行を行わず、先行claimとRate Limitの正常Commitは維持する。

#1221の登録確定は未実行・確定Rollback・結果不明を区別する。独立した根拠でRollbackが確定した場合だけPrimaryを一度再照合して分類し、登録候補の切替えや再実行を行わない。結果不明では追加の読取・書込み・成功材料の返却を行わない。先行するproof発行・元flow消費・Rate LimitのCommitは維持する。

業務RequestはD1 §8.3の順序で、欠損／未知／失効／期限切れ／停止／削除は401 `UNAUTHENTICATED`、有効な認証済みSessionに操作権限がない場合だけ403 `FORBIDDEN`、判定不能は503とする。Student専用Cookieに未知tokenやAdmin tokenを入れた場合はStudent lookup不存在の401であり、Admin認証が成功したことにしない。停止・解除後の古いSessionを403のために復活させない。

Logoutでは有効SessionとCSRFを確認し、Primary batchのD1時刻で当該id / hashを失効させ、同じbatchの最終assertで失効を確認する。並行Logout／停止ですでに失効していれば非復活を保ったまま204、他Sessionは失効させない。Request開始時から未知／失効Sessionの場合は401とCookie除去（Logout成功とは表示しない）。batch／再照合が失敗・応答不明なら503として成功を推測せず、Server失効確認後にだけCookieを除去する。

### 10.9 Traceability・後続実装の検証観点

以下は既存AC / TCを具体化する設計検証観点であり、新しいProduct要求・TC identifierを導入しない。

| 設計 | 上位識別子・既存TC | 確認観点 |
| --- | --- | --- |
| §10.2〜3・§10.8 | POL-006、REQ-207 / 211、AC-207-002〜003 / AC-211-001〜005、TC-F-207-02〜03 / TC-F-211-02〜03 | Cookie属性・30日等値・非延長、Session/pre-auth CSRF非互換、Origin欠損／null／cross-site、POST Preview適用、失効後401、503でCookie維持、Logoutの両Commit順。 |
| §10.5・§10.7 | BR-090 / 097 / 121、REQ-202 / 205、AC-202-001〜002 / AC-205-001〜002、TC-F-202-01〜02 / TC-F-205-01〜02 | state／nonce／PKCE不成立・callback replay／wrong Browser、Google取消／障害、方式Aとhd非保存、同email link、stable binding優先・異email非merge、raw token／不要claim非保存、Admin非昇格。 |
| §10.6 | BR-094〜095 / 114、REQ-203 / 210、AC-203-001〜004 / AC-210-001〜007、TC-F-203-01〜03 / TC-F-210-01〜06 | 900秒等値、single-use／supersede／purpose、scanner GET無変更、別Browser consume、メール変更後旧リンク拒否、Rate Limit並行予約、Turnstile / Provider呼出順、登録済／未登録／停止／配送失敗の公開応答と時間傾向の同等性。 |
| §10.7 | BR-091 / 096 / 127、REQ-201 / 204 / 319、AC-201-001〜003 / AC-204-001〜003 / AC-319-001、TC-F-201-01〜02 / TC-F-204-01〜03 / TC-F-319-01 | 登録mode再検証、招待72時間等値／再発行、Google異email許可、既存Login不変、並行登録、一意性・削除後新ID、proof／招待／Sessionの全Rollback。 |
| §10.1・§10.8 | POL-007 / 014、REQ-209 / 912 / 914 / 934 / 935 / 940 / 951、AC-209-001〜002 / AC-912-003〜005 / AC-914-004〜005 / AC-934-001 / AC-935-001 / AC-951-001、TC-F-209-01〜02、TC-NF-912-02〜04 / TC-NF-914-03〜04 / TC-NF-934-01 / TC-NF-935-01 / TC-NF-940-01〜04 / TC-NF-951-01 | Provider交換Port、Google自動Retryなし、結果不明非再送、共通障害503、安全な固定error、token非反射・個人情報最小化、24時間削除優先。 |

#1223の[Magic preview部分証拠](../../tests/README.md#1223-magic-preview部分証拠)は§10.3〜4・§10.6〜8の別Browser、両purposeの読取りと失敗分類、状態不変、明示consumeでの再照合を扱う。

#1221の[共通登録確定部分証拠](../../tests/README.md#1221-googlemagic共通の登録確定部分証拠)は§10.7〜8の最新本人解決、登録許可、単一Commitと失敗分類を扱う。

#1219の[Google最終consume部分証拠](../../tests/README.md#1219-google最終consume部分証拠)は§10.5・§10.7〜8のbinding、Session / proofの排他発行、確定失敗終端と結果不明の分類を対象とする。

#1215の[Magic register部分証拠](../../tests/README.md#1215-magic-register部分証拠)は§10.6〜8の登録用Challenge消費、proof発行と失敗分類を対象とする。

#1212の[Magic login部分証拠](../../tests/README.md#1212-magic-login部分証拠)は§10.2・§10.6〜8の既存Login、旧flow終了、Session発行と失敗分類を対象とする。HTTP・Cookie発行、登録、Logout、管理操作は含まない。

#1205の[部分証拠](../../tests/README.md#1205-magic-request部分証拠)は§10.6の予約・Challenge保存と§10.7〜8の送信判断・失敗分類に限る。公開応答と時間傾向、consume・登録・Session発行は含まない。

#1203のGoogle開始・単回claim・error終端と送信元予約の[部分証拠](../../tests/README.md#1203-google-flow部分証拠)は上表の§10.5、招待有効性、送信元制限と失敗境界に限る。

#1199の非公開GET・匿名unsafe検証の部分証拠は [tests/README.md](../../tests/README.md#1199-生徒認証csrf部分証拠) を参照する。

#1197の共通プリミティブ試験と既存TCへの部分証拠の対応は [tests/README.md](../../tests/README.md#1197-生徒認証の共通プリミティブ部分証拠) を参照する。

既存POL→BR→REQ→AC→TC、CON-001〜003 / 006、OOS-006 / 009の意味は変更しない。図の正本は`../diagrams/plantuml/c4-student-auth-components.puml`と`../diagrams/plantuml/student-auth-sequence.puml`。

### 10.10 Handoff・未検証事項

D1 §9.1 / §9.3のpre-auth・Invitationの保存面は#1191の`0014`で追加し、Google flow・Magic Link Challengeの保存面は#1193の`0015`、Registration proof・Rate Limitの保存面は#1195の`0016`で追加する。#1197ではD1 §8.2と本書§10.2〜3・§10.5〜6の共通プリミティブを実装し、既存Sessionのhash・形式検査・CSRF導出で共用する。#1199でpre-authのCookie発行・HTTP CSRF分岐と匿名unsafeの検証を隔離実装する。#1201で送信元予約と送信先予約のbatch部品を隔離実装する（D1 §9.2）。信頼する送信元の取得・環境設定の接続、招待発行・再発行、mode provisioning、Magic previewのHTTP／UI接続、Registration GETおよび公開登録の接続は後続実装とする。#1223のMagic previewは非公開の読取りPortまで。#1221の招待消費と共通登録確定は非公開Portまで。Googleの非公開実装は#1203のstart / claim、#1217のProvider検証・失敗終端、#1219の最終consumeと確定失敗終端まで。途中終了・消去不能・消去結果不明の期限CleanupはD1 §9.3を参照する。匿名CommandのHTTP接続前に、Session併送の各状態・拒否順・競合時のbatch内再assertを人間判断で確定する。#1199の暫定検証をその判断に代用しない。

#841はD1 §8のProduction migration、#842は本HTTP契約と#841のD1正本へのProduction StudentAccessGuard接続を担当する。§9のProvider flow保存契約のmigration／実装も、有効化する認証flowに先行して揃える（§8だけでProvider flow完成としない）。#843は削除Command全体、#844はAdmin認証詳細を担当する。実装担当が本契約のpure部分・isolated fixtureを始めるための追加Product判断はない。

非公開の注入試験では実Provider通信・対象D1検証・route activationをしない。Googleの設定issuer／endpoint／RS256・鍵取得・client_secret_post・S256対応、Turnstile hostname / action、Resendの受付／結果不明／安全なRetry根拠は実Providerで未検証。これらをProviderが保証するという記述ではなく、Adapterが満たす検証契約とする。設定・互換性を確認できない経路はfail-closedし、外部事実と本契約が矛盾する場合は推測で変更せず人間判断へ戻す。

#892初回評価のsession CSRF取得先行・未対応preauth fail-closedと非公開compositionの境界は§9.2を参照する。これは本節のProduction認証契約の縮小やAuth flow完了を意味しない。

#840 / #841 / #842とD1 §8.6の対象環境検証が完了するまではProduction / Production相当Reservation Adapter / public routeを有効化しない。隔離試験の結果を実D1・実Provider・Browser System / Acceptance試験のPassへ読み替えない。
