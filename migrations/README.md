# Database migrations

Production D1 schemaの正本は番号順に一度だけ適用するversioned migrationとする。適用済みファイルを変更しない。

#841は[Student認証D1物理設計](../docs/20_detailed_design/02_StudentReservationD1.md) §8.1 / §8.6の基盤を追加する。

| Version | 内容 |
| --- | --- |
| `0001_students.sql` | Student FK接続点・lifecycle・削除後非復活 |
| `0002_student_security_access.sql` | lifecycleと独立した利用可否 |
| `0003_student_accounts.sql` | Student専用Principal・固定binding |
| `0004_student_sessions.sql` | hash・期限・失効制約、Index、不変属性・失効後非復活Trigger |
| `0005_student_session_access.sql` | 共有参照面 `student_session_access_v1` |
| `0006_command_guards.sql` | 認証・予約共通のCHECK assert Table |
| `0007_schedule.sql` | 公開月・LessonSlot |
| `0008_reservations.sql` | 生徒月間設定・Reservation・3例外Table |
| `0009_slot_occupancies.sql` | 現在占有・Reservation/Slot複合FK |
| `0010_management_details.sql` | AdminHold / GroupLessonの1対1詳細参照 |
| `0011_audit_notifications.sql` | 成功Audit・Intent・初回配送Outbox |
| `0012_reservation_indexes.sql` | 予約系Index・予約確認Intentのpartial UNIQUE |
| `0013_student_provider_identity.sql` | 生徒連絡先・Google stable binding・登録mode singleton |
| `0014_student_preauth_invitation.sql` | 生徒pre-auth・Invitationとpending招待のpartial UNIQUE |
| `0015_student_google_magic_flows.sql` | 生徒Google flow・Magic Link Challengeと各pendingのpartial UNIQUE |
| `0016_student_registration_proofs_rate_events.sql` | 生徒Registration proof・Rate Limitイベントと時間窓Index |

#867は詳細設計 §2〜3のProduction予約DDLを追加し、`command_guards`を再作成・再定義せず再利用する。
`tests/fixtures/d1/migrations/`の番号・test-only schemaは独立であり、Productionの適用履歴へ流用しない。

完了確認は`PRAGMA foreign_key_check`と[`validation/student_auth.sql`](validation/student_auth.sql)の両方が0行であることを必須とする。
後者はread-onlyのIntegrity Queryで、versioned migrationではない。欠落・矛盾をactiveへ自動補完しない。
制約・Index・View・Triggerの確認は`tests/d1/student-auth-migration.test.ts`に含む。
予約migrationの完了確認には[`validation/reservation.sql`](validation/reservation.sql)の全read-only scanの合計が0行であることを必須とする。
同fileのセミコロンで区切られた各statementを独立実行し、巨大なcompound SELECTへ再結合しない。
各scanは同じ`{violation, entity_id}`形を返し、FK確認・認証scanも別途0行を必須とする。
月・日本時間日時、未来confirmedと現在占有、詳細参照、分類・欠席・例外、Intent宛先・義務状態・Outbox claim整合、
共有Guard定義をread-onlyで検査する。正常な取消履歴やpickup後のOutbox欠損を異常にしない。
失効Intentの残存Outboxから削除義務を推測せず、pickup時の通知義務Guardは詳細設計 §6に従う。
`tests/d1/reservation-migration.test.ts`は既存認証Schemaを保持してProduction `0007`〜`0012`を一度だけ順次適用し、
FK / CHECK / UNIQUE / Index / JSONと検出後の非修復を検証する。DB/migration **partial evidence**であり、
Confirm Command・実D1・System / Acceptance TC全体のPassを証明しない。
Studentと初期SecurityAccessの同一batch作成、発行前後のGuard、停止・削除時の一括失効は §8.4のCommand責務であり、DDLだけでCommand成功を証明しない。

`npm run d1:local`はtest-only設定の2つの隔離local DBへ適用する。
`npm run test:d1`の共通setupはProduction認証 `0001`〜`0006`を`AUTH_DB`へ適用し、
予約migration testは同じfile-isolated DBへProduction予約 `0007`〜`0012`を追加適用する。
#1173は詳細設計 §9.1の連絡先・binding・登録modeのみを追加する。初期mode行の投入・backfillはせず、欠損をopenと解釈しない。
`tests/d1/student-provider-identity-migration.test.ts`は既存の有効な認証・予約行を保持して`0013`を追加適用し、DDL・制約・Index・既存Integrityを検証する。
#1191は詳細設計 §9.1 / §9.3のpre-auth・Invitationを追加する。初期行の投入・backfillは行わない。
`tests/d1/student-preauth-invitation-migration.test.ts`は有効データのある`0001`〜`0013`から更新し、新2表のDDL制約・既存行・Session View・Integrityを確認する。
#1193は詳細設計 §9.1 / §9.3のGoogle flow・Magic Link Challengeを追加する。初期行の投入・backfillは行わない。
`tests/d1/student-google-magic-migration.test.ts`は有効データのある`0001`〜`0014`から更新し、両表のDDL・既存schema / row / Session View / Integrity保持を検証する。
#1195は詳細設計 §9.1 / §9.3のRegistration proof・Rate Limitを初期行の投入やbackfillなしで追加する。
`tests/d1/student-registration-proofs-rate-events-migration.test.ts`は有効データのある`0001`〜`0015`から更新し、両表のDDL・時間窓Indexと既存schema / row / ledger / Session View / Integrityの保持を照合する。
全Production schemaを要求する隔離評価の履歴・fingerprint・空table・readback検査は`0016`まで同期する。認証のみ・予約のみのmigration試験は独立のままとする。
追加migrationの検証範囲はlocal D1の保存面と既存データ保持とする。実行時の期限判定、招待の再発行・消費と原子性、Provider連携、実環境への適用は後続の検証対象とする。
既存Preview testの予約fixture適用履歴は維持する。
本変更はProduction binding / route / deploy / Provider flow / auth Adapterを接続しない。
対象環境での検証・activation Gateは詳細設計 §8.6を正とする。
