# テスト仕様

本ディレクトリは、`docs/00_requirements/` の要求ベースラインに対応する要求ベーステスト仕様を管理する。

## 現行ベースライン

- 要求仕様: v1.24
- 対象REQ: 64（機能44 + 非機能20）
- 対象AC: 242
- 対応済AC: 239
- AC未対応: 3
- 機能TC: 142
- 非機能TC: 42
- 合計TC: 184
- AC Coverage: 98.8%（239/242）

全主・補足テスト仕様（02*/03*）の定義TCと全追跡表（04*）の有効なAC→TC対応を重複排除して集計する。集計方法は `04b_BulkReservationTraceability.md` §2を参照する。Issue #1082の事後スクール都合キャンセル・通知6 ACに続き、Issue #1084で月間回数除外の解除・設定のAC-308-002/003を補完し、Issue #1088で欠席設定・解除の確定前区分影響提示AC-315-005を補完した。Issue #1092で既存TC-F-004-01を拡張して生徒キャンセル時の区分単調性AC-004-006を補完した（新TC追加なし）。#1108で新規6 AC・5 TCを追加し、初回日付・Calendar/1日一覧・自動Preview/Confirm・今後の予約表示を追跡した。残りの `AC-301-010`, `AC-913-005`, `AC-913-006` は未対応のまま親Issue #551で管理する。このCoverageは仕様上の対応率であり、テスト実行の成功率ではない。

v1.5までのベース仕様に対し、v1.6 / v1.7の変更は `02b_RequirementsV1.6V1.7TestSpecification.md` および `04a_RequirementsTestTraceability_v1.6_v1.7.md` で、一括予約を追加したv1.18 / v1.19の変更は `02c_BulkReservationTestSpecification.md` および `04b_BulkReservationTraceability.md` で追補する。v1.20は既存REQ / ACの通知ライフサイクル意味を明確化し新規AC IDを追加しないため、既存TCを拡張して回帰確認した。v1.21は認証・所有確認・Security Noticeの通常通知再送対象外境界を新規ACと `02_FunctionalTestSpecification.md` の追加TCで確認する。v1.22は通常通知のRetry上限後の管理者対応を既存の通知要求・テストへ反映した。v1.23は#1108の生徒単一予約UI変更に伴う新規6 AC・5 TCと既存TCの操作手順修正を反映した。v1.24は生徒Google認証の対象限定を既存TC-F-202-01 / 204-02 / 205-01に反映し、件数は変更しない。

## 適用方針

- 文書構成は **ISO/IEC/IEEE 29119-3:2021 (Test documentation)** の考え方を、GitHubでレビューしやすいMarkdownへ簡略化して適用する。
- IEEE 829 は廃止済みのため、新規成果物の基準には使用しない。
- 本仕様は主に **システムテスト／受入テスト** のブラックボックス観点を定義する。
- 要求の正本は `docs/00_requirements/` とし、本テスト仕様は要求を再定義しない。
- トレーサビリティは既存の `POL → BR → REQ → AC` に `TC` を追加し、`POL → BR → REQ → AC → TC` を追跡可能にする。
- POL/BRの対応は `docs/00_requirements/07_TraceabilityMatrix.md` を正本とし、本ディレクトリでは AC → TC の対応を追加管理する。

## 文書一覧

- `01_TestPlan.md` — テスト計画、範囲、環境、データ、開発単位の検証・完了、開始／終了基準、優先度
- `02_FunctionalTestSpecification.md` — 機能要求に対するテストケース仕様（ベース）
- `02a_ReservationOwnershipTestSpecification.md` — 要求v1.5で追加された生徒本人予約の所有者同一性テスト
- `02b_RequirementsV1.6V1.7TestSpecification.md` — 要求v1.6/v1.7で追加された予約区分影響事前表示・Schedule競合説明性テスト
- `02c_BulkReservationTestSpecification.md` — 要求v1.18/v1.19で追加された生徒一括予約テスト
- `03_NonFunctionalTestSpecification.md` — 非機能要求に対するテストケース仕様
- `04_RequirementsTestTraceability.md` — v1.5までのREQ / AC とテストケースのベース対応、CON / OOS の確認方法
- `04a_RequirementsTestTraceability_v1.6_v1.7.md` — v1.6/v1.7の追加AC・回帰拡張
- `04b_BulkReservationTraceability.md` — v1.18/v1.19の一括予約追加AC・回帰拡張と現行Coverage Summary

## ID規約

- 機能テスト: `TC-F-<REQ番号>-<連番>` 例: `TC-F-003-01`
- 非機能テスト: `TC-NF-<REQ番号>-<連番>` 例: `TC-NF-911-01`
- Scope Guard / Review: `TC-SG-<CON|OOS>-<番号>`

## 更新ルール

1. 要求変更時は影響する POL / BR / REQ / AC / CON / OOS を確認する。
2. ACの追加・変更・削除時は `04_RequirementsTestTraceability.md` または現行要求への追補Traceabilityを同一変更で更新し、READMEのCurrent Coverageを一致させる。
3. 実装固有のAPI Path、画面部品名、DB物理名は詳細設計・自動テスト側へ寄せ、本要求ベーステスト仕様では期待する業務結果を正とする。
4. 未決設計に依存するテスト手順は、期待結果を変えずに詳細化する。
5. 追補を追加した場合は、次回の大規模改訂時にベース仕様へ統合するかを確認し、複数文書間のTC ID重複・Coverage Driftを検査する。
