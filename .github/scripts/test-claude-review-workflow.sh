#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
workflow="$repo_root/.github/workflows/claude-review.yml"
export workflow
test_dir="$(mktemp -d)"
trap 'rm -rf "$test_dir"' EXIT

# Git Bash on Windows does not reproduce the POSIX permissions of bootstrap
# scripts written by `git show`, nor enforce chmod 000 read checks. Keep these
# checks enabled on the Linux Actions runner unless running as root.
posix_permissions=true
case "$(uname -s)" in MINGW*|MSYS*) posix_permissions=false ;; esac

assert_bootstrap_matches() {
  local terminator="${1:?terminator is required}"
  local script_path="${2:?script path is required}"
  local output_path="$test_dir/bootstrap-${terminator,,}.sh"

  awk -v terminator="$terminator" '
    /^          #!\/usr\/bin\/env bash$/ { candidate = 1; block = "" }
    candidate { line = $0; sub(/^          /, "", line); block = block line ORS }
    candidate && $0 == "          " terminator { printf "%s", block; exit }
  ' "$workflow" | sed '$d' > "$output_path"

  if ! cmp -s "$script_path" "$output_path"; then
    echo "Bootstrap copy mismatch for $script_path (terminator: $terminator)." >&2
    exit 1
  fi
}

extract_step_run() {
  local step_name="${1:?step name is required}"
  local output_path="${2:?output path is required}"

  awk -v step_name="$step_name" '
    $0 == "      - name: " step_name { step = 1 }
    step && /^        run: \|$/ { run = 1; next }
    run && /^      - name: / { exit }
    run && /^  [[:alnum:]_-]+:$/ { exit }
    run { line = $0; sub(/^          /, "", line); print line }
  ' "$workflow" > "$output_path"
  if [ ! -s "$output_path" ]; then
    echo "Could not extract $step_name step." >&2
    exit 1
  fi
}

extract_job_if() {
  local job_name="${1:?job name is required}"
  local output_path="${2:?output path is required}"

  awk -v job_name="$job_name" '
    $0 == "  " job_name ":" { job = 1; next }
    job && /^  [[:alnum:]_-]+:$/ { exit }
    job && /^    if: >-$/ { condition = 1; next }
    condition && /^    [[:alnum:]_-]+:/ { exit }
    condition {
      line = $0
      sub(/^      /, "", line)
      print line
    }
  ' "$workflow" > "$output_path"
  if [ ! -s "$output_path" ]; then
    echo "Could not extract $job_name job if condition." >&2
    exit 1
  fi
}

assert_bootstrap_matches VALIDATOR "$repo_root/.github/scripts/validate-claude-review-output.sh"
assert_bootstrap_matches SUMMARIZER "$repo_root/.github/scripts/summarize-claude-usage.sh"
assert_bootstrap_matches REVIEW_GATE "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh"
assert_bootstrap_matches RISK_CLASSIFIER "$repo_root/.github/scripts/classify-claude-review-risk.sh"
grep -Fq 'git show "${BASE_SHA}:.github/scripts/classify-claude-review-execution.sh" > "$RUNNER_TEMP/classify-claude-review-execution.sh"' "$workflow"

# This mock is intentionally limited to Claude Review workflow fixtures.
# Cross-workflow gates remain covered by test-ai-workflow.sh.
gh() {
  if [ "$1 $2" = 'api /apps/reviewer' ]; then
    printf '%s\n' "${MOCK_REVIEWER_APP_ID:-99}"
  elif [ "$1 $2" = 'pr view' ]; then
    if [ "${MOCK_PR_FAIL:-false}" = true ]; then
      return 1
    fi
    case "${MOCK_CASE:-valid}" in
      no-links)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[],"closingIssuesReferences":[]}'
        ;;
      foreign-link)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[],"closingIssuesReferences":[{"number":36,"url":"https://github.com/other/repo/issues/36"}]}'
        ;;
      malformed-link)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[],"closingIssuesReferences":[{"number":36}]}'
        ;;
      pr-paused)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[{"name":"human-review-required"}],"closingIssuesReferences":[{"number":36,"url":"https://github.com/owner/repo/issues/36"}]}'
        ;;
      machine-state)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[{"name":"ai-followup-in-progress"}],"closingIssuesReferences":[]}'
        ;;
      draft)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":true,"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","labels":[],"closingIssuesReferences":[]}'
        ;;
      stale)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","labels":[],"closingIssuesReferences":[]}'
        ;;
      bad-head)
        printf '%s\n' '{"number":37,"state":"OPEN","isDraft":false,"headRefOid":"invalid","labels":[],"closingIssuesReferences":[]}'
        ;;
      closed)
        printf '%s\n' '{"state":"CLOSED","labels":[],"closingIssuesReferences":[{"number":36,"url":"https://github.com/owner/repo/issues/36"}]}'
        ;;
      merged)
        printf '%s\n' '{"state":"MERGED","labels":[],"closingIssuesReferences":[{"number":36,"url":"https://github.com/owner/repo/issues/36"}]}'
        ;;
      state-missing)
        printf '%s\n' '{"labels":[],"closingIssuesReferences":[]}'
        ;;
      unknown-state)
        printf '%s\n' '{"state":"DRAFT","labels":[],"closingIssuesReferences":[]}'
        ;;
      *)
        printf '%s\n' '{"number":37,"title":"Test","body":"Closes #36","url":"https://github.com/owner/repo/pull/37","author":{"login":"dev[bot]"},"baseRefName":"main","headRefName":"ai/issue-36","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"OPEN","isDraft":false,"changedFiles":1,"files":[{"path":"x","additions":1,"deletions":0}],"commits":[],"closingIssuesReferences":[{"number":36,"url":"https://github.com/owner/repo/issues/36"}],"comments":[],"reviews":[],"labels":[]}' |
          jq --arg head "$expected_head" --arg base "${MOCK_CONTEXT_BASE_SHA:-${MOCK_BASE_TIP_SHA:-}}"             '.headRefOid = $head | .baseRefOid = $base'
        ;;
    esac
  elif [ "$1" = api ]; then
    if [ "${MOCK_API_FAIL:-false}" = true ]; then
      return 1
    fi
    if [ "$*" = "api --paginate --slurp repos/owner/repo/actions/runs?head_sha=${expected_head}&per_page=100" ]; then
      printf '%s\n' '[{"total_count":0,"workflow_runs":[]}]'
      return
    fi
    if [ "$*" = 'api user/323046280' ]; then
      local developer='{"id":323046280,"type":"Bot","login":"nssscdl-chatgpt-dev[bot]"}'
      printf '%s\n' "${MOCK_DEVELOPER_BOT:-$developer}"
      return
    fi
    if [ "$*" = 'api users/reviewer%5Bbot%5D' ]; then
      local reviewer='{"id":99,"type":"Bot","login":"reviewer[bot]"}'
      printf '%s\n' "${MOCK_REVIEWER_BOT:-$reviewer}"
      return
    fi
    if [ "$2" = 'repos/owner/repo/pulls/37' ]; then
      if [ -n "${MOCK_SOURCE_PR_JSON:-}" ]; then
        printf '%s\n' "$MOCK_SOURCE_PR_JSON"
      else
        jq -cn --arg head "$expected_head" '
          {number:37,state:"open",draft:false,
           head:{sha:$head,ref:"ai/issue-36",repo:{full_name:"owner/repo"}},
           base:{ref:"main",repo:{full_name:"owner/repo"}},labels:[]}'
      fi
      return
    fi
    if [[ "$2" =~ ^repos/owner/repo/git/ref/heads/ ]]; then
      base_ref="${2#repos/owner/repo/git/ref/heads/}"
      if [ -n "${MOCK_BASE_REF_LOG:-}" ]; then
        printf '%s\n' "$base_ref" >> "$MOCK_BASE_REF_LOG"
      fi
      base_sha="${MOCK_BASE_TIP_SHA:-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}"
      if [[ "$*" == *'--jq .object.sha'* ]]; then
        printf '%s\n' "$base_sha"
      else
        jq -cn --arg sha "$base_sha" '{object: {sha: $sha}}'
      fi
      return
    fi
    if [ "$2" != 'repos/owner/repo/issues/36' ]; then
      echo "Unexpected Issue API target: $*" >&2
      return 2
    fi
    issue_labels='[]'
    if [ "${MOCK_ISSUE_PAUSED:-false}" = true ]; then
      issue_labels='[{"name":"human-review-required"}]'
    fi
    jq -cn --argjson labels "$issue_labels" \
      '{number: 36, title: "Closing Issue", state: "OPEN", body: "requirements", labels: $labels}'
  elif [ "$1 $2" = 'pr diff' ]; then
    if [ "${MOCK_DIFF_FAIL:-false}" = true ]; then
      return 1
    fi
    if [[ "$*" == *'--name-only'* ]]; then
      printf '%s\n' "${MOCK_CHANGED_PATH:-x}"
    elif [ "${MOCK_FULL_DIFF:-false}" = true ]; then
      printf '%s\n' 'diff --git a/x b/x' 'new file mode 100644' '--- /dev/null' '+++ b/x' '@@ -0,0 +1 @@' '+changed'
    else
      echo "Unexpected PR diff invocation: $*" >&2
      return 2
    fi
  else
    echo "Unexpected gh invocation: $*" >&2
    return 2
  fi
}
export -f gh

expected_head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export expected_head
extract_step_run 'Normalize trusted review source' "$test_dir/normalize-review-source.sh"
assert_source() {
  local action="$1" expected="$2" event_machine_state="${3:-false}" output="$test_dir/source-$1.outputs"
  local expected_ref="${4:-ai/issue-36}"
  : > "$output"
  : > "$test_dir/source-$1.summary"
  GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$output" \
    GITHUB_STEP_SUMMARY="$test_dir/source-$1.summary" \
    EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION="$action" \
    EVENT_MACHINE_STATE="$event_machine_state" \
    bash "$test_dir/normalize-review-source.sh"
  grep -Fqx "continue=$expected" "$output"
  grep -Fqx 'source_kind=pull_request' "$output"
  grep -Fqx 'pr_number=37' "$output"
  grep -Fqx "reviewed_head_sha=$expected_head" "$output"
  grep -Fqx "event_machine_state=$event_machine_state" "$output"
  grep -Fqx "head_ref=$expected_ref" "$output"
  grep -Fqx 'base_ref=main' "$output"
  if [ "$expected" = true ]; then
    grep -Fqx "base_sha=$expected_head" "$output"
  else
    grep -Fqx 'base_sha=' "$output"
  fi
}
for action in opened ready_for_review reopened; do
  assert_source "$action" true
  grep -Fqx 'human_candidate=false' "$test_dir/source-$action.outputs"
done
human_source="$(jq -cn --arg head "$expected_head" '
  {number:37,state:"open",draft:false,user:{login:"owner",type:"User",id:81},author_association:"OWNER",
   head:{sha:$head,ref:"human/issue-36-local",repo:{full_name:"owner/repo",id:40}},
   base:{ref:"main",repo:{full_name:"owner/repo",id:40,owner:{login:"owner",type:"User",id:81}}},labels:[]}
')"
export MOCK_SOURCE_PR_JSON="$human_source"
assert_source ready_for_review true false human/issue-36-local
grep -Fqx 'human_candidate=true' "$test_dir/source-ready_for_review.outputs"
for edit in '.user.id=82' '.user.type="Bot"' '.user=null' '.author_association="COLLABORATOR"' \
  '.base.repo.owner.type="Organization"' '.head.repo.id=41' '.head.ref="human/issue-36"' '.base.ref="release"'; do
  MOCK_SOURCE_PR_JSON="$(jq -c "$edit" <<< "$human_source")"
  : > "$test_dir/human-source-invalid.outputs"
  if GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$test_dir/human-source-invalid.outputs" \
    EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=ready_for_review EVENT_MACHINE_STATE=false \
    bash "$test_dir/normalize-review-source.sh" > /dev/null 2>&1; then
    echo "Unexpected owner-managed route for $edit." >&2
    exit 1
  fi
  [ ! -s "$test_dir/human-source-invalid.outputs" ]
done
for edit in '.head.repo.full_name="other/repo"' '.draft=true' '.state="closed"' \
  '.labels=[{name:"human-review-required"}]' '.labels=[{name:"ai-followup-in-progress"}]' \
  '.head.sha="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"'; do
  MOCK_SOURCE_PR_JSON="$(jq -c "$edit" <<< "$human_source")"
  GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$test_dir/human-source-blocked.outputs" \
    GITHUB_STEP_SUMMARY="$test_dir/human-source-blocked.summary" \
    EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=ready_for_review EVENT_MACHINE_STATE=false \
    bash "$test_dir/normalize-review-source.sh"
done
if grep -Eq '^(continue|human_candidate)=true$' "$test_dir/human-source-blocked.outputs"; then
  echo 'Blocked owner-managed PR became a review candidate.' >&2
  exit 1
fi
MOCK_SOURCE_PR_JSON="$(jq -cn --arg head "$expected_head" '
  {number:37,state:"open",draft:false,
   head:{sha:$head,ref:"ai/issue-36",repo:{full_name:"owner/repo"}},
   base:{ref:"main",repo:{full_name:"owner/repo"}},
   labels:[{name:"ai-followup-in-progress"}]}'
)"
export MOCK_SOURCE_PR_JSON
assert_source ready_for_review false
grep -Fq '通常のClaudeレビューを実行しません' "$test_dir/source-ready_for_review.summary"
assert_source opened false
assert_source unlabeled false
MOCK_SOURCE_PR_JSON="$(jq -c '.labels=[{name:"unrelated"}]' <<< "$MOCK_SOURCE_PR_JSON")"
assert_source ready_for_review true
assert_source ready_for_review false true
grep -Fq '通常のClaudeレビューを実行しません' "$test_dir/source-ready_for_review.summary"
assert_source opened false true
for edit in '.draft=true' '.state="closed"' '.head.repo.full_name="other/repo"' '.labels=[{name:"human-review-required"}]'; do
  original_source="$MOCK_SOURCE_PR_JSON"
  MOCK_SOURCE_PR_JSON="$(jq -c "$edit" <<< "$original_source")"
  assert_source ready_for_review false
  MOCK_SOURCE_PR_JSON="$original_source"
done
MOCK_SOURCE_PR_JSON="$(jq -c '.head.sha="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"' <<< "$MOCK_SOURCE_PR_JSON")"
GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$test_dir/source-stale.outputs" \
  GITHUB_STEP_SUMMARY="$test_dir/source-stale.summary" \
  EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=ready_for_review \
  EVENT_MACHINE_STATE=false \
  bash "$test_dir/normalize-review-source.sh"
grep -Fqx 'continue=false' "$test_dir/source-stale.outputs"
MOCK_SOURCE_PR_JSON='{"number":37,"state":"open","draft":false}'
if GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$test_dir/source-malformed.outputs" \
  EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=opened \
  EVENT_MACHINE_STATE=false \
  bash "$test_dir/normalize-review-source.sh" > /dev/null 2> "$test_dir/source-malformed.err"; then
  echo 'Malformed fresh PR facts passed review source normalization.' >&2
  exit 1
fi
MOCK_SOURCE_PR_JSON="$(jq -cn --arg head "$expected_head" '
  {number:37,state:"open",draft:false,
   head:{sha:$head,ref:"ai/issue-36",repo:{full_name:"owner/repo"}},
   base:{ref:"main",repo:{full_name:"owner/repo"}},labels:[{}]}'
)"
if GITHUB_REPOSITORY=owner/repo GITHUB_OUTPUT="$test_dir/source-bad-label.outputs" \
  EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=ready_for_review \
  EVENT_MACHINE_STATE=false \
  bash "$test_dir/normalize-review-source.sh" > /dev/null 2> "$test_dir/source-bad-label.err"; then
  echo 'Malformed fresh PR labels passed review source normalization.' >&2
  exit 1
fi
unset MOCK_SOURCE_PR_JSON
if MOCK_BASE_TIP_SHA=invalid GITHUB_REPOSITORY=owner/repo \
  GITHUB_OUTPUT="$test_dir/source-invalid-base.outputs" \
  EVENT_PR_NUMBER=37 EVENT_HEAD_SHA="$expected_head" EVENT_ACTION=opened \
  EVENT_MACHINE_STATE=false \
  bash "$test_dir/normalize-review-source.sh" > /dev/null 2> "$test_dir/source-invalid-base.err"; then
  echo 'Malformed fresh base facts passed review source normalization.' >&2
  exit 1
fi
MOCK_CASE=valid
export MOCK_CASE
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head")"
jq -e '.continue == true and .reason == ""' <<< "$review_entry" > /dev/null

for link_case in no-links foreign-link malformed-link; do
  MOCK_CASE="$link_case"
  if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
    > "$test_dir/entry-gate-$link_case.out" 2> "$test_dir/entry-gate-$link_case.err"; then
    echo "Expected $link_case to fail before Claude review." >&2
    exit 1
  fi
  [ ! -s "$test_dir/entry-gate-$link_case.out" ]
done
grep -Fq '同じリポジトリのclosing Issueがない' "$test_dir/entry-gate-no-links.err"
grep -Fq '同じリポジトリのclosing Issueがない' "$test_dir/entry-gate-foreign-link.err"
grep -Fq 'PRメタデータが不正' "$test_dir/entry-gate-malformed-link.err"

for closed_case in closed merged; do
  MOCK_CASE="$closed_case"
  review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head")"
  jq -e '.continue == false and (.reason | contains("PR状態が"))' <<< "$review_entry" > /dev/null
done

MOCK_CASE=state-missing
if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
  > /dev/null 2> "$test_dir/entry-gate-state-missing.err"; then
  echo 'Expected Claude review entry to fail closed when PR state is missing.' >&2
  exit 1
fi
grep -Fq 'PR状態を確認できないため、Claudeレビューを停止します。' "$test_dir/entry-gate-state-missing.err"

MOCK_CASE=unknown-state
if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
  > /dev/null 2> "$test_dir/entry-gate-state-unknown.err"; then
  echo 'Expected Claude review entry to fail closed for an unsupported PR state.' >&2
  exit 1
fi
grep -Fq '未対応のPR状態DRAFTのため、Claudeレビューを停止します。' "$test_dir/entry-gate-state-unknown.err"

MOCK_CASE=pr-paused
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head")"
jq -e '.continue == false and (.reason | contains("PR"))' <<< "$review_entry" > /dev/null
MOCK_CASE=machine-state
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" ready_for_review)"
jq -e '.continue == false and (.reason | contains("machine-state"))' <<< "$review_entry" > /dev/null
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" opened)"
jq -e '.continue == false and (.reason | contains("machine-state"))' <<< "$review_entry" > /dev/null
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" unlabeled)"
jq -e '.continue == false and (.reason | contains("machine-state"))' <<< "$review_entry" > /dev/null
MOCK_CASE=valid
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" ready_for_review true)"
jq -e '.continue == false and (.reason | contains("machine-state"))' <<< "$review_entry" > /dev/null
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" ready_for_review false)"
jq -e '.continue == true' <<< "$review_entry" > /dev/null

for blocked_case in draft stale; do
  MOCK_CASE="$blocked_case"
  review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head")"
  jq -e '.continue == false and (.reason | length > 0)' <<< "$review_entry" > /dev/null
done
MOCK_CASE=bad-head
if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
  > /dev/null 2> "$test_dir/entry-gate-bad-head.err"; then
  echo 'Expected malformed current PR HEAD to fail closed.' >&2
  exit 1
fi
grep -Fq 'PRメタデータが不正' "$test_dir/entry-gate-bad-head.err"
MOCK_CASE=valid
MOCK_PR_FAIL=true
export MOCK_PR_FAIL
if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
  > /dev/null 2> "$test_dir/entry-gate-pr-api-failure.err"; then
  echo 'Expected PR metadata lookup failure to fail closed.' >&2
  exit 1
fi
grep -Fq '現在のPRメタデータを取得できない' "$test_dir/entry-gate-pr-api-failure.err"
unset MOCK_PR_FAIL

MOCK_CASE=valid
MOCK_ISSUE_PAUSED=true
export MOCK_CASE MOCK_ISSUE_PAUSED
review_entry="$(bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head")"
jq -e '.continue == false and (.reason | contains("Issue #36"))' <<< "$review_entry" > /dev/null
unset MOCK_ISSUE_PAUSED

MOCK_API_FAIL=true
export MOCK_API_FAIL
if bash "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" owner/repo 37 "$expected_head" \
  > /dev/null 2> "$test_dir/entry-gate-api-failure.err"; then
  echo 'Expected Claude review entry to fail when a closing Issue cannot be fetched.' >&2
  exit 1
fi
grep -Fq 'closing Issue #36を取得できないため、Claudeレビューを停止します。' "$test_dir/entry-gate-api-failure.err"
unset MOCK_API_FAIL

gate_runner_temp="$test_dir/gate-runner"
mkdir "$gate_runner_temp"
cp "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" "$gate_runner_temp/"
extract_step_run 'Gate Claude review entry' "$test_dir/gate-entry-step.sh"
extract_step_run 'Recheck Claude review HEAD before verdict' "$test_dir/gate-verdict-step.sh"
for gate_phase in entry verdict; do
  gate_step="$test_dir/gate-$gate_phase-step.sh"
  for gate_case in valid stale closed draft pr-paused; do
    MOCK_CASE="$gate_case" RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
      PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" EVENT_ACTION=opened EVENT_MACHINE_STATE=false \
      GITHUB_OUTPUT="$test_dir/gate-$gate_phase-$gate_case.outputs" \
      GITHUB_STEP_SUMMARY="$test_dir/gate-$gate_phase-$gate_case.summary" \
      bash "$gate_step" > /dev/null
    expected_continue=false
    [ "$gate_case" = valid ] && expected_continue=true
    grep -Fqx "continue=$expected_continue" "$test_dir/gate-$gate_phase-$gate_case.outputs"
    if [ "$expected_continue" = false ]; then
      grep -Fq '理由:' "$test_dir/gate-$gate_phase-$gate_case.summary"
    fi
  done
  for link_case in no-links foreign-link malformed-link; do
    if MOCK_CASE="$link_case" RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
      PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" EVENT_ACTION=opened EVENT_MACHINE_STATE=false \
      GITHUB_OUTPUT="$test_dir/gate-$gate_phase-$link_case.outputs" \
      GITHUB_STEP_SUMMARY="$test_dir/gate-$gate_phase-$link_case.summary" \
      bash "$gate_step" > /dev/null 2> "$test_dir/gate-$gate_phase-$link_case.err"; then
      echo "Expected $gate_phase to reject $link_case." >&2
      exit 1
    fi
    [ ! -s "$test_dir/gate-$gate_phase-$link_case.outputs" ]
  done
  if MOCK_CASE=valid MOCK_PR_FAIL=true RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
    PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" EVENT_ACTION=opened EVENT_MACHINE_STATE=false \
    GITHUB_OUTPUT="$test_dir/gate-$gate_phase-failed.outputs" \
    GITHUB_STEP_SUMMARY="$test_dir/gate-$gate_phase-failed.summary" \
    bash "$gate_step" > /dev/null 2> "$test_dir/gate-$gate_phase-failed.err"; then
    echo "Expected $gate_phase PR API failure to stop review." >&2
    exit 1
  fi
  [ ! -s "$test_dir/gate-$gate_phase-failed.outputs" ]
done
MOCK_CASE=valid RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" EVENT_ACTION=ready_for_review EVENT_MACHINE_STATE=true \
  GITHUB_OUTPUT="$test_dir/gate-ready-race.outputs" \
  GITHUB_STEP_SUMMARY="$test_dir/gate-ready-race.summary" \
  bash "$test_dir/gate-entry-step.sh" > /dev/null
grep -Fqx 'continue=false' "$test_dir/gate-ready-race.outputs"
grep -Fq 'machine-state PR' "$test_dir/gate-ready-race.summary"
# Model a HEAD update after the event gate has accepted the paid attempt.
MOCK_CASE=valid RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" EVENT_ACTION=opened EVENT_MACHINE_STATE=false \
  GITHUB_OUTPUT="$test_dir/gate-during-entry.outputs" \
  GITHUB_STEP_SUMMARY="$test_dir/gate-during-entry.summary" \
  bash "$test_dir/gate-entry-step.sh" > /dev/null
MOCK_CASE=stale RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head" \
  GITHUB_OUTPUT="$test_dir/gate-during-verdict.outputs" \
  GITHUB_STEP_SUMMARY="$test_dir/gate-during-verdict.summary" \
  bash "$test_dir/gate-verdict-step.sh" > /dev/null
grep -Fqx 'continue=true' "$test_dir/gate-during-entry.outputs"
grep -Fqx 'continue=false' "$test_dir/gate-during-verdict.outputs"
grep -Fqx "        if: steps.verdict-entry.outputs.continue == 'true'" <(sed -n '/      - name: Submit reviewer verdict/,/      - name: Record verdict/p' "$workflow")
grep -Fq "        if: steps.submit-verdict.outcome == 'success'" "$workflow"
grep -Fq -- '"--squash", "--match-head-commit", self.head' "$repo_root/.github/scripts/merge-approved-pr.py"

extract_step_run 'Resolve review identities' "$test_dir/resolve-review-identities.sh"
(
  git() {
    case "$*" in
      "show $expected_head:.github/workflows/claude-review.yml")
        if [ "${MOCK_OLD_BASE:-false}" = true ]; then
          echo 'name: Claude Review'
        else
          cat "$workflow"
        fi ;;
      "show $expected_head:.github/scripts/evaluate-claude-review-entry-gate.sh")
        cat "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" ;;
      *) return 2 ;;
    esac
  }
  export -f git
  export repo_root RUNNER_TEMP="$gate_runner_temp" GITHUB_REPOSITORY=owner/repo
  export GITHUB_OUTPUT="$test_dir/review-identity.outputs" GITHUB_STEP_SUMMARY="$test_dir/review-identity.summary"
  export BASE_SHA="$expected_head" PR_NUMBER=37 REVIEWED_HEAD_SHA="$expected_head"
  export EVENT_ACTION=ready_for_review EVENT_MACHINE_STATE=false REVIEW_APP_SLUG=reviewer GITHUB_ACTOR=owner
  export HUMAN_CANDIDATE=true GITHUB_EVENT_PATH="$test_dir/review-event.json"
  printf '%s\n' '{"sender":{"type":"Bot","id":82,"login":"reviewer[bot]"}}' > "$GITHUB_EVENT_PATH"
  run_identity() {
    : > "$GITHUB_OUTPUT"
    bash "$test_dir/resolve-review-identities.sh"
  }
  run_identity
  grep -Fqx 'mode=human' "$GITHUB_OUTPUT"
  grep -Fqx 'developer_slug=nssscdl-chatgpt-dev' "$GITHUB_OUTPUT"
  grep -Fqx 'bot_ids=323046280,99' "$GITHUB_OUTPUT"
  MOCK_API_FAIL=true HUMAN_CANDIDATE=false run_identity
  grep -Fqx 'mode=legacy' "$GITHUB_OUTPUT"
  MOCK_API_FAIL=true MOCK_OLD_BASE=true run_identity
  grep -Fqx 'mode=legacy' "$GITHUB_OUTPUT"
  MOCK_ISSUE_PAUSED=true run_identity
  grep -Fqx 'mode=blocked' "$GITHUB_OUTPUT"
  for assignment in 'MOCK_DEVELOPER_BOT={}' 'MOCK_REVIEWER_BOT={}' 'GITHUB_ACTOR=reviewer[bot]'; do
    if (export "$assignment"; run_identity) > /dev/null 2>&1; then
      echo "Invalid identity reached review for $assignment." >&2
      exit 1
    fi
    [ ! -s "$GITHUB_OUTPUT" ]
  done
)
grep -Fq "if: steps.review-identity.outputs.mode == 'legacy'" "$workflow"
grep -Fq 'developer_app_slug: ${{ steps.dev-token.outputs.app-slug }}' "$workflow"
grep -Fq 'allowed_bots: ${{ steps.review-identity.outputs.developer_slug || steps.dev-token.outputs.app-slug }}[bot],${{ steps.review-token.outputs.app-slug }}[bot]' "$workflow"
grep -Fq 'VERIFIED_REVIEW_BOT_IDS: ${{ steps.review-identity.outputs.bot_ids }}' "$workflow"
grep -Fq "startsWith(needs.review.outputs.head_ref, 'ai/issue-')" "$workflow"
[ "$(bash "$repo_root/.github/scripts/check-claude-followup-target.sh" owner/repo 37 99 "$expected_head" reviewer human/issue-36-local)" = skip ]

# #919 fixtures live in this existing formal suite; no new runner or paid call.
python3 -B "$repo_root/.github/scripts/fixtures/merge-approved-pr.py"

validator="$repo_root/.github/scripts/validate-claude-review-output.sh"
valid_structured_review='{"verdict":"approve","summary":"Reviewed.","blocking_findings":[],"non_blocking_findings":[],"linked_issues_checked":["#59"]}'

human_escalation_step="$test_dir/classify-human-escalation.sh"
extract_step_run 'Classify human escalation' "$human_escalation_step"
human_escalation_runner_temp="$test_dir/human-escalation-runner"
mkdir "$human_escalation_runner_temp"
trusted_base_sha="$(git rev-parse HEAD)"

assert_human_escalation() {
  local expected="${1:?expected classification is required}"
  local fixture_name="${2:?fixture name is required}"
  local summary="${3-}"
  local output_path="$test_dir/human-escalation-$fixture_name.outputs"

  jq -cn --arg summary "$summary" '
    {verdict:"approve",summary:$summary,blocking_findings:[],non_blocking_findings:[],linked_issues_checked:["#59"]}
  ' > "$human_escalation_runner_temp/claude-review.json"
  : > "$output_path"
  GITHUB_OUTPUT="$output_path" RUNNER_TEMP="$human_escalation_runner_temp" \
    BASE_SHA="$trusted_base_sha" bash "$human_escalation_step"
  grep -Fqx "result=${expected%%:*}" "$output_path"
  grep -Fqx "reason=${expected#*:}" "$output_path"
}

assert_human_escalation none: no-marker 'Reviewed.'
assert_human_escalation none: descriptive-requirements 'Reviewed. exact [REQUIREMENTS_CHANGE_REQUIRED] marker is preserved.'
assert_human_escalation none: descriptive-human 'Reviewed. exact [HUMAN_ESCALATION_RECOMMENDED] marker is preserved.'
assert_human_escalation pause:requirements_change requirements-standalone $'Reviewed.\n[REQUIREMENTS_CHANGE_REQUIRED]\nHuman decision required.'
assert_human_escalation pause:explicit_human_escalation human-standalone $'Reviewed.\n[HUMAN_ESCALATION_RECOMMENDED]\nHuman decision recommended.'
assert_human_escalation state_inconsistent: both-markers $'[REQUIREMENTS_CHANGE_REQUIRED]\n[HUMAN_ESCALATION_RECOMMENDED]'
assert_human_escalation pause:requirements_change requirements-crlf $'Reviewed.\r\n[REQUIREMENTS_CHANGE_REQUIRED]\r\nHuman decision required.'
assert_human_escalation none: indented-marker $'Reviewed.\n [REQUIREMENTS_CHANGE_REQUIRED]\nNot an exact signal.'
assert_human_escalation none: suffixed-marker $'Reviewed.\n[HUMAN_ESCALATION_RECOMMENDED] because this text continues.'
mkdir -p "$test_dir/untrusted-head/.github/scripts"
printf '%s\n' 'exit 99' > "$test_dir/untrusted-head/.github/scripts/classify-claude-human-escalation.sh"
jq -cn --arg summary '[HUMAN_ESCALATION_RECOMMENDED]' \
  '{verdict:"approve",summary:$summary,blocking_findings:[],non_blocking_findings:[],linked_issues_checked:[]}' \
  > "$human_escalation_runner_temp/claude-review.json"
(cd "$test_dir/untrusted-head"; GIT_DIR="$repo_root/.git" \
  GITHUB_OUTPUT="$test_dir/human-escalation-untrusted-head.outputs" \
  RUNNER_TEMP="$human_escalation_runner_temp" BASE_SHA="$trusted_base_sha" \
  bash "$human_escalation_step")
grep -Fqx 'result=pause' "$test_dir/human-escalation-untrusted-head.outputs"
grep -Fqx 'reason=explicit_human_escalation' "$test_dir/human-escalation-untrusted-head.outputs"
jq -cn '{verdict:"approve",summary:"[HUMAN_ESCALATION_RECOMMENDED]\u0000",blocking_findings:[],non_blocking_findings:[],linked_issues_checked:[]}' \
  > "$human_escalation_runner_temp/claude-review.json"
GITHUB_OUTPUT="$test_dir/human-escalation-nul.outputs" RUNNER_TEMP="$human_escalation_runner_temp" \
  BASE_SHA="$trusted_base_sha" bash "$human_escalation_step"
grep -Fqx 'result=none' "$test_dir/human-escalation-nul.outputs"

printf '%s\n' '{"summary":[]}' > "$human_escalation_runner_temp/claude-review.json"
if GITHUB_OUTPUT="$test_dir/human-escalation-invalid.outputs" RUNNER_TEMP="$human_escalation_runner_temp" \
    BASE_SHA="$trusted_base_sha" bash "$human_escalation_step" > /dev/null 2>&1; then
  echo 'Human escalation classification must fail closed for an invalid structured review.' >&2
  exit 1
fi

git() {
  if [ "$1" = show ] && [[ "$2" == *:'.github/scripts/classify-claude-human-escalation.sh' ]]; then
    case "$MOCK_CLASSIFIER" in
      fail) printf '%s\n' 'exit 1' ;;
      malformed) printf '%s\n' 'echo "{\"result\":\"pause\",\"reason\":\"unknown\"}"' ;;
      bootstrap-fail) return 1 ;;
      *) command git "$@" ;;
    esac
  else
    command git "$@"
  fi
}
export -f git
for bad_classifier in fail malformed bootstrap-fail; do
  if GITHUB_OUTPUT="$test_dir/classifier-$bad_classifier.outputs" \
      RUNNER_TEMP="$human_escalation_runner_temp" BASE_SHA="$trusted_base_sha" \
      MOCK_CLASSIFIER="$bad_classifier" bash "$human_escalation_step" > /dev/null 2>&1; then
    echo "Classifier $bad_classifier must fail closed." >&2
    exit 1
  fi
  [ ! -s "$test_dir/classifier-$bad_classifier.outputs" ]
done
unset -f git

legacy_pause_step="$test_dir/mark-human-escalation.sh"
legacy_notify_step="$test_dir/notify-human-escalation.sh"
extract_step_run 'Mark human escalation' "$legacy_pause_step"
extract_step_run 'Notify human of escalation' "$legacy_notify_step"
sed -i 's/${{ steps.review-source.outputs.pr_number }}/37/' "$legacy_notify_step"
git() {
  if [ "$1" = show ]; then
    printf '%s\n' "$2" >> "$MOCK_PAUSE_BOOTSTRAP_LOG"
    case "$2" in
      *:'.github/scripts/apply-human-pause.sh')
        printf '%s\n' '#!/usr/bin/env bash' 'printf "legacy-label %s\n" "$*" >> "$MOCK_PAUSE_LOG"'
        ;;
      *:'.github/scripts/notify-human.sh')
        printf '%s\n' '#!/usr/bin/env bash' 'printf "legacy-notification\n" >> "$MOCK_PAUSE_LOG"'
        ;;
      *) command git "$@" ;;
    esac
  else
    command git "$@"
  fi
}
export -f git
pause_runner="$test_dir/pause-runner"
mkdir "$pause_runner"
export MOCK_PAUSE_LOG="$test_dir/pause-events.log"
export MOCK_PAUSE_BOOTSTRAP_LOG="$test_dir/pause-bootstrap.log"
for fixture_name in no-marker requirements-standalone human-standalone both-markers; do
  result="$(sed -n 's/^result=//p' "$test_dir/human-escalation-$fixture_name.outputs")"
  case "$result" in
    none) continue ;;
    pause|state_inconsistent) ;;
    *) echo "Unexpected classification for $fixture_name: $result" >&2; exit 1 ;;
  esac
  : > "$MOCK_PAUSE_LOG"
  RUNNER_TEMP="$pause_runner" BASE_SHA="$trusted_base_sha" GITHUB_REPOSITORY=owner/repo \
    PR_NUMBER=37 HEAD_REF=ai/issue-36 bash "$legacy_pause_step"
  RUNNER_TEMP="$pause_runner" BASE_SHA="$trusted_base_sha" GITHUB_REPOSITORY=owner/repo \
    GITHUB_SERVER_URL=https://github.com bash "$legacy_notify_step"
  grep -Fqx 'legacy-label owner/repo 36 37' "$MOCK_PAUSE_LOG"
  grep -Fqx legacy-notification "$MOCK_PAUSE_LOG"
  [ "$(wc -l < "$MOCK_PAUSE_LOG")" -eq 2 ]
done
if grep -Fq 'create-human-pause.sh' "$MOCK_PAUSE_BOOTSTRAP_LOG"; then
  echo 'Claude human escalation must not bootstrap the common pause helper.' >&2
  exit 1
fi
if grep -v "^${trusted_base_sha}:" "$MOCK_PAUSE_BOOTSTRAP_LOG" > /dev/null; then
  echo 'Pause bootstrap read a non-current base commit.' >&2
  exit 1
fi
unset -f git

# The event payload can retain a stale base SHA after main advances. The
# workflow must resolve the current base ref and use that tip for every
# bootstrap read, particularly the trusted execution classifier.
build_context_step_script="$test_dir/build-review-context.sh"
extract_step_run 'Build review context' "$build_context_step_script"
stale_event_base_sha='1111111111111111111111111111111111111111'
workflow_bootstrap_dir="$test_dir/workflow-bootstrap"
mkdir "$workflow_bootstrap_dir"
workflow_step_cwd="$test_dir/workflow-step-cwd"
mkdir "$workflow_step_cwd"
# The builder reads fixed Git objects even when ordinary raw evidence is
# selected. Give the extracted caller a real, small comparison.
git -C "$workflow_step_cwd" init -q --template=
bootstrap_git() {
  git -C "$workflow_step_cwd" -c user.name=Fixture -c user.email=fixture@example.invalid "$@"
}
current_base_tip_sha="$(bootstrap_git commit-tree "$(bootstrap_git mktree < /dev/null)" -m base)"
printf 'changed\n' > "$workflow_step_cwd/x"
bootstrap_git add -- x
workflow_head="$(bootstrap_git commit-tree "$(bootstrap_git write-tree)" -p "$current_base_tip_sha" -m head)"
bootstrap_git update-ref --no-deref HEAD "$workflow_head"
workflow_git_show_log="$test_dir/workflow-git-show.log"
workflow_base_ref_log="$test_dir/workflow-base-ref.log"
git() {
  case "$1" in
    show)
      printf '%s\n' "$2" >> "$MOCK_GIT_SHOW_LOG"
      case "$2" in
        "$MOCK_BASE_TIP_SHA:.github/scripts/build-review-context.sh") command cat "$repo_root/.github/scripts/build-review-context.sh" ;;
        "$MOCK_BASE_TIP_SHA:.github/scripts/validate-claude-review-output.sh") command cat "$repo_root/.github/scripts/validate-claude-review-output.sh" ;;
        "$MOCK_BASE_TIP_SHA:.github/scripts/summarize-claude-usage.sh") command cat "$repo_root/.github/scripts/summarize-claude-usage.sh" ;;
        "$MOCK_BASE_TIP_SHA:.github/scripts/evaluate-claude-review-entry-gate.sh") command cat "$repo_root/.github/scripts/evaluate-claude-review-entry-gate.sh" ;;
        "$MOCK_BASE_TIP_SHA:.github/scripts/classify-claude-review-risk.sh") command cat "$repo_root/.github/scripts/classify-claude-review-risk.sh" ;;
        "$MOCK_BASE_TIP_SHA:.github/scripts/classify-claude-review-execution.sh") command cat "$repo_root/.github/scripts/classify-claude-review-execution.sh" ;;
        "$MOCK_BASE_TIP_SHA:CLAUDE.md") command cat "$repo_root/CLAUDE.md" ;;
        "$MOCK_BASE_TIP_SHA:AGENTS.md") command cat "$repo_root/AGENTS.md" ;;
        *) echo "Unexpected trusted bootstrap read: $2" >&2; return 2 ;;
      esac
      ;;
    cat-file) return 0 ;;
    rev-parse)
      if [ "$*" = 'rev-parse HEAD' ]; then printf '%s\n' "$expected_head"; else command git "$@"; fi
      ;;
    *) command git "$@" ;;
  esac
}
export -f git
export repo_root
(
  cd "$workflow_step_cwd"
  expected_head="$workflow_head" MOCK_FULL_DIFF=true \
  MOCK_BASE_TIP_SHA="$current_base_tip_sha" \
  MOCK_GIT_SHOW_LOG="$workflow_git_show_log" \
  MOCK_BASE_REF_LOG="$workflow_base_ref_log" \
  GITHUB_OUTPUT="$test_dir/build-context.outputs" \
  GITHUB_STEP_SUMMARY="$test_dir/context-size-summary.md" \
  GITHUB_REPOSITORY=owner/repo \
  RUNNER_TEMP="$workflow_bootstrap_dir" \
  BASE_REF=main \
  SOURCE_BASE_SHA="$current_base_tip_sha" \
  REVIEWED_HEAD_SHA="$workflow_head" \
  EVENT_BASE_SHA="$stale_event_base_sha" \
  PR_NUMBER=37 \
  TRUSTED_LOGINS='dev,dev[bot],app/dev,reviewer,reviewer[bot],app/reviewer' \
  REVIEWER_LOGINS='reviewer,reviewer[bot],app/reviewer' \
  VERIFIED_REVIEW_BOT_IDS='323046280,99' \
  bash "$build_context_step_script"
)
grep -Fqx "base_sha=$current_base_tip_sha" "$test_dir/build-context.outputs"
grep -Fq '### Claudeレビューcontextサイズ（UTF-8 bytes）' "$test_dir/context-size-summary.md"
grep -Fq "| 最終review.md総bytes | $(wc -c < "$workflow_step_cwd/.ai-context/review.md" | tr -d ' ') |" "$test_dir/context-size-summary.md"
! grep -Eq 'DATA[|]|Closes #36|requirements' "$test_dir/context-size-summary.md"
grep -Fq '## Same-head CI snapshot' "$workflow_step_cwd/.ai-context/review.md"
[ "$(grep -c '^DATA| 対象結果なし$' "$workflow_step_cwd/.ai-context/review.md")" -eq 3 ]
grep -Fq '| 同一head CI証拠 |' "$test_dir/context-size-summary.md"
# Ordinary review alone opts in; other callers keep their existing contracts.
grep -Fq '"${GITHUB_STEP_SUMMARY:-}" "$REVIEWED_HEAD_SHA"' "$workflow"
grep -Fq 'REVIEWED_HEAD_SHA: ${{ steps.review-source.outputs.reviewed_head_sha }}' "$workflow"
grep -Fqx main "$workflow_base_ref_log"
grep -Fqx "$current_base_tip_sha:.github/scripts/classify-claude-review-execution.sh" "$workflow_git_show_log"
if grep -Fq "$stale_event_base_sha" "$workflow_git_show_log"; then
  echo 'Workflow bootstrap used the stale event base SHA.' >&2
  exit 1
fi
if [ "$posix_permissions" = true ] && [ -x "$workflow_bootstrap_dir/validate-claude-review-output.sh" ]; then
  echo 'Workflow bootstrap fixture did not reproduce git show file permissions.' >&2
  exit 1
fi
if (
  cd "$workflow_step_cwd"
  MOCK_BASE_TIP_SHA=not-a-commit \
    MOCK_GIT_SHOW_LOG="$workflow_git_show_log" \
    GITHUB_OUTPUT="$test_dir/build-context-invalid.outputs" \
    GITHUB_REPOSITORY=owner/repo \
    RUNNER_TEMP="$workflow_bootstrap_dir" \
    BASE_REF=main \
    SOURCE_BASE_SHA="$current_base_tip_sha" \
    PR_NUMBER=37 \
    TRUSTED_LOGINS=dev \
    bash "$build_context_step_script" > /dev/null 2> "$test_dir/build-context-invalid.err"
); then
  echo 'Workflow bootstrap accepted an invalid current base tip.' >&2
  exit 1
fi
grep -Fq '現在のbase branch先端のcommit SHAを確認できない' "$test_dir/build-context-invalid.err"
unset -f git

# The env hand-off is masked first using the pinned Action's serialization.
mask_step_script="$test_dir/mask-native.sh"
extract_step_run 'Mask native review output' "$mask_step_script"
jq -cn --argjson review "$valid_structured_review" \
  '[{type:"result",subtype:"success",is_error:false,structured_output:$review}]' > "$test_dir/native-mask.json"
EXECUTION_FILE="$test_dir/native-mask.json" GITHUB_OUTPUT="$test_dir/native-mask.outputs" bash "$mask_step_script" > "$test_dir/native-mask.out"
grep -Fqx "::add-mask::$valid_structured_review" "$test_dir/native-mask.out"
grep -Fqx 'ready=true' "$test_dir/native-mask.outputs"
printf '%s' '{' > "$test_dir/native-mask-malformed.json"
EXECUTION_FILE="$test_dir/native-mask-malformed.json" GITHUB_OUTPUT="$test_dir/native-mask-invalid.outputs" bash "$mask_step_script"
[ ! -s "$test_dir/native-mask-invalid.outputs" ]

validated_structured_review="$(bash "$validator" "$valid_structured_review")"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' <<< "$validated_structured_review" > /dev/null

fenced_structured_review="$(printf '```json\n%s\n```' "$valid_structured_review")"
validated_fenced_review="$(bash "$validator" "$fenced_structured_review")"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' <<< "$validated_fenced_review" > /dev/null

surrounded_fenced_review="$(printf 'Review follows:\n```json\n%s\n```' "$valid_structured_review")"
validated_surrounded_fenced_review="$(bash "$validator" "$surrounded_fenced_review")"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' <<< "$validated_surrounded_fenced_review" > /dev/null

assert_review_rejected() {
  local expected_reason="${1:?expected reason is required}"
  local fixture_name="${2:?fixture name is required}"
  shift 2
  local output_path="$test_dir/$fixture_name.out"
  local error_path="$test_dir/$fixture_name.err"

  if "$@" > "$output_path" 2> "$error_path"; then
    echo "Expected $fixture_name to be rejected." >&2
    exit 1
  fi
  if [ "$(cat "$error_path")" != "$expected_reason" ]; then
    echo "Expected $fixture_name to report $expected_reason." >&2
    exit 1
  fi
  if [ -s "$output_path" ]; then
    echo "Rejected $fixture_name wrote a result to stdout." >&2
    exit 1
  fi
  if grep -Fq 'sensitive-raw-claude-output' "$output_path" "$error_path"; then
    echo "Rejected $fixture_name exposed raw Claude output." >&2
    exit 1
  fi
}

assert_review_rejected invalid_json empty-review bash "$validator" ''
assert_review_rejected invalid_json prose-without-fence \
  bash "$validator" 'Review follows: {"sensitive-raw-claude-output": true}'
assert_review_rejected invalid_json malformed-json \
  bash "$validator" '{"sensitive-raw-claude-output":'
assert_review_rejected ambiguous_result multiple-fences \
  bash "$validator" "$(printf '```json\n%s\n```\n```json\n%s\n```' "$valid_structured_review" "$valid_structured_review")"
assert_review_rejected schema_mismatch incomplete-schema bash "$validator" '{"verdict":"approve"}'
assert_review_rejected schema_mismatch wrong-summary-type \
  bash "$validator" '{"verdict":"approve","summary":[],"blocking_findings":[],"non_blocking_findings":[],"linked_issues_checked":[]}'
assert_review_rejected schema_mismatch extra-schema-key \
  bash "$validator" '{"verdict":"approve","summary":"Reviewed.","blocking_findings":[],"non_blocking_findings":[],"linked_issues_checked":[],"unexpected":true}'

jq -cn --arg review "$fenced_structured_review" '[
  {type:"result", subtype:"success", is_error:false, result:$review}
]' > "$test_dir/valid-execution-with-review.json"
validated_execution_review="$(bash "$validator" --execution-file "$test_dir/valid-execution-with-review.json")"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' <<< "$validated_execution_review" > /dev/null

for fixture in no-success multiple-success error-result; do
  case "$fixture" in
    no-success)
      fixture_json='[]'
      ;;
    multiple-success)
      fixture_json="$(jq -cn --arg review "$valid_structured_review" '[
        {type:"result", subtype:"success", is_error:false, result:$review},
        {type:"result", subtype:"success", is_error:false, result:$review}
      ]')"
      ;;
    error-result)
      fixture_json="$(jq -cn --arg review "$valid_structured_review" '[
        {type:"result", subtype:"success", is_error:true, result:$review}
      ]')"
      ;;
  esac
  printf '%s\n' "$fixture_json" > "$test_dir/$fixture-execution.json"
  case "$fixture" in
    no-success|error-result) expected_reason=missing_result ;;
    multiple-success) expected_reason=ambiguous_result ;;
  esac
  assert_review_rejected "$expected_reason" "$fixture-execution" \
    bash "$validator" --execution-file "$test_dir/$fixture-execution.json"
done

assert_execution_classification() {
  local expected_reason="${1:?expected reason is required}"
  local fixture_name="${2:?fixture name is required}"
  local execution_file="${3:?execution file is required}"
  local classifier="${4:-$repo_root/.github/scripts/classify-claude-review-execution.sh}"
  local review_file="$test_dir/$fixture_name.review.json"
  local stdout_path="$test_dir/$fixture_name.classifier.out"
  local stderr_path="$test_dir/$fixture_name.classifier.err"

  bash "$classifier" \
    "$execution_file" "$review_file" > "$stdout_path" 2> "$stderr_path"
  if [ "$(cat "$stdout_path")" != "$expected_reason" ]; then
    echo "Expected $fixture_name to be classified as $expected_reason." >&2
    exit 1
  fi
  if [ -s "$stderr_path" ]; then
    echo "Classifier wrote diagnostics for $fixture_name." >&2
    exit 1
  fi
  if grep -Fq 'sensitive-raw-claude-output' "$stdout_path" "$stderr_path"; then
    echo "Classifier exposed raw Claude output for $fixture_name." >&2
    exit 1
  fi
  if [ "$expected_reason" != REVIEW_VALID ] && [ -e "$review_file" ]; then
    echo "Classifier left a review file for rejected $fixture_name." >&2
    exit 1
  fi
}

assert_execution_classification REVIEW_VALID valid-execution-classification \
  "$test_dir/valid-execution-with-review.json"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' \
  "$test_dir/valid-execution-classification.review.json" > /dev/null

# These structured execution-failure fixtures intentionally contain no
# successful terminal result, so they exercise the classifier's fixed-reason
# branches rather than its completed-retry path.
jq -cn '[{type:"result", subtype:"success", is_error:true}]' \
  > "$test_dir/failed-execution.json"
assert_execution_classification CLAUDE_EXECUTION_FAILED failed-execution \
  "$test_dir/failed-execution.json"

jq -cn '[{type:"result", subtype:"error_max_budget_usd", is_error:true}]' \
  > "$test_dir/budget-limited-execution.json"
assert_execution_classification RUN_BUDGET_LIMIT_REACHED budget-limited-execution \
  "$test_dir/budget-limited-execution.json"

jq -cn '[{type:"result", subtype:"enforced_spend_limit_reached", is_error:true}]' \
  > "$test_dir/spend-limited-execution.json"
assert_execution_classification ACCOUNT_SPEND_LIMIT_REACHED spend-limited-execution \
  "$test_dir/spend-limited-execution.json"

jq -cn '[{type:"error", error:{details:{error_code:"enforced_spend_limit_reached"}}}]' \
  > "$test_dir/spend-limited-error-code-execution.json"
assert_execution_classification ACCOUNT_SPEND_LIMIT_REACHED spend-limited-error-code-execution \
  "$test_dir/spend-limited-error-code-execution.json"

jq -cn '[{type:"error", error:{type:"rate_limit_error", message:"sensitive-raw-claude-output"}}]' \
  > "$test_dir/rate-limited-execution.json"
assert_execution_classification TRANSIENT_RATE_LIMIT rate-limited-execution \
  "$test_dir/rate-limited-execution.json"

# A successful terminal result represents a completed retry and takes
# precedence over each earlier structured error below.
for retry_fixture in rate-limit spend-limit spend-limit-error-code; do
  case "$retry_fixture" in
    rate-limit)
      prior_error='{"type":"error", "error":{"type":"rate_limit_error", "message":"sensitive-raw-claude-output"}}'
      ;;
    spend-limit)
      prior_error='{"type":"error", "error":{"type":"enforced_spend_limit_reached", "message":"sensitive-raw-claude-output"}}'
      ;;
    spend-limit-error-code)
      prior_error='{"type":"error", "error":{"details":{"error_code":"enforced_spend_limit_reached"}, "message":"sensitive-raw-claude-output"}}'
      ;;
  esac
  jq -cn --argjson prior_error "$prior_error" --arg review "$fenced_structured_review" '[
    $prior_error,
    {type:"result", subtype:"success", is_error:false, result:$review}
  ]' > "$test_dir/$retry_fixture-then-success-execution.json"
  assert_execution_classification REVIEW_VALID "$retry_fixture-then-success" \
    "$test_dir/$retry_fixture-then-success-execution.json"
  jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' \
    "$test_dir/$retry_fixture-then-success.review.json" > /dev/null
done

# Reuse `multiple-success-execution`: its two successful free-text results
# make the validator diagnose `ambiguous_result`, which the classifier maps to
# REVIEW_RESULT_AMBIGUOUS. This keeps the validator and classifier checks on
# the same input. A terminal success selects the validator path but is not the
# ambiguity condition. The later `ambiguous-free-text-without-native` workflow
# fixture rederives REVIEW_RESULT_MISSING because native output is absent;
# `ambiguous-without-terminal-success` and `ambiguous-action-failure` cover
# the native-output rule and action-failure priority, respectively.
assert_execution_classification REVIEW_RESULT_AMBIGUOUS ambiguous-execution \
  "$test_dir/multiple-success-execution.json"

# A numeric HTTP status or unstructured API message is not an account-spend
# signal, and must not be exposed while the classifier rejects the review.
jq -cn '[{type:"error", status:429, message:"enforced_spend_limit_reached sensitive-raw-claude-output"}]' \
  > "$test_dir/http-429-execution.json"
assert_execution_classification REVIEW_RESULT_MISSING http-429-execution \
  "$test_dir/http-429-execution.json"

# Validator diagnostics for the terminal execution result retain their
# distinct fixed classifications without exposing the raw result.
jq -cn --arg review '{"sensitive-raw-claude-output":' \
  '[{type:"result", subtype:"success", is_error:false, result:$review}]' \
  > "$test_dir/invalid-review-execution.json"
assert_execution_classification REVIEW_JSON_INVALID invalid-review-execution \
  "$test_dir/invalid-review-execution.json"

jq -cn --arg review '{"verdict":"approve"}' \
  '[{type:"result", subtype:"success", is_error:false, result:$review}]' \
  > "$test_dir/schema-mismatch-execution.json"
assert_execution_classification REVIEW_SCHEMA_MISMATCH schema-mismatch-execution \
  "$test_dir/schema-mismatch-execution.json"

# Native schema and result hand-off are workflow-step contracts. Keep these
# fixtures here with the Claude Review-specific classifier fixtures, rather
# than in the cross-workflow AI test.
schema_step_script="$test_dir/prepare-native-schema.sh"
extract_step_run 'Prepare native review schema' "$schema_step_script"
untrusted_checkout="$test_dir/untrusted-checkout"
mkdir -p "$untrusted_checkout/.github/workflows" "$untrusted_checkout/.github/scripts"
printf '%s\n' '# review-json-schema: {"type":"object"}' > "$untrusted_checkout/.github/workflows/claude-review.yml"
native_schema="$(sed -n 's/^# review-json-schema: //p' "$workflow")"
jq -e '
  .type == "object" and .additionalProperties == false and
  (.required | sort) == (.properties | keys | sort) and
  (.required | sort) == ["blocking_findings","linked_issues_checked","non_blocking_findings","summary","verdict"] and
  .properties.verdict == {"type":"string","enum":["approve","request_changes"]} and
  .properties.summary == {"type":"string"} and
  all(.properties | to_entries[] | select(.key | endswith("findings") or . == "linked_issues_checked");
    .value == {"type":"array","items":{"type":"string"}})
' <<< "$native_schema" > /dev/null
git() {
  [ "$1" = show ] && [ "$2" = "$BASE_SHA:.github/workflows/claude-review.yml" ] || return 2
  case "$MOCK_SCHEMA" in
    current) command cat "$workflow" ;;
    missing) echo 'name: Old workflow' ;;
    invalid) echo '# review-json-schema: {' ;;
    duplicate) command cat "$workflow"; echo '# review-json-schema: {}' ;;
    *) return 1 ;;
  esac
}
export -f git
for mode in current bootstrap missing invalid duplicate unreadable; do
  schema_base=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  mock_schema="$mode"
  if [ "$mode" = bootstrap ]; then
    schema_base=9bf6ffcf5caa1dc8f98629851f0557653de542f7
    mock_schema=missing
  fi
  if (cd "$untrusted_checkout"; BASE_SHA="$schema_base" MOCK_SCHEMA="$mock_schema" \
    GITHUB_OUTPUT="$test_dir/schema-$mode.outputs" \
    bash "$schema_step_script") > /dev/null 2> "$test_dir/schema-$mode.err"; then
    [[ "$mode" = current || "$mode" = bootstrap ]]
    [ "$(cat "$test_dir/schema-$mode.outputs")" = "schema=$native_schema" ]
  else
    [[ "$mode" != current && "$mode" != bootstrap ]]
    [ ! -s "$test_dir/schema-$mode.outputs" ]
  fi
done
unset -f git

# Exercise Validate and Save together: only a trusted, schema-valid native
# result can reach the saved review; all other classifications fail closed.
workflow_runner_temp="$test_dir/workflow-runner-temp"
mkdir "$workflow_runner_temp"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$workflow_runner_temp/"
cp "$repo_root/.github/scripts/validate-claude-review-output.sh" "$workflow_runner_temp/"
chmod a-x "$workflow_runner_temp/validate-claude-review-output.sh"
validate_step_script="$test_dir/validate-claude-review.sh"
save_step_script="$test_dir/save-structured-review.sh"
extract_step_run 'Validate Claude review' "$validate_step_script"
extract_step_run 'Save structured review' "$save_step_script"

assert_workflow_failure_classification() {
  local expected_reason="${1:?expected reason is required}"
  local fixture_name="${2:?fixture name is required}"
  local execution_file="${3-}"
  local action_outcome="${4:-success}"
  local native_output=''
  [ "$#" -lt 5 ] || native_output="$5"
  local output_path="$test_dir/workflow-$fixture_name.outputs"
  local summary_path="$test_dir/workflow-$fixture_name.summary"
  local stderr_path="$test_dir/workflow-$fixture_name.stderr"

  GITHUB_OUTPUT="$output_path" GITHUB_STEP_SUMMARY="$summary_path" \
    RUNNER_TEMP="$workflow_runner_temp" EXECUTION_FILE="$execution_file" \
    ACTION_OUTCOME="$action_outcome" STRUCTURED_OUTPUT="$native_output" \
    bash "$validate_step_script"
  grep -Fqx "reason=$expected_reason" "$output_path"
  grep -Fqx 'valid=false' "$output_path"
  grep -Fq "理由コード: $expected_reason" "$summary_path"
  if CLASSIFICATION_REASON="$expected_reason" GITHUB_OUTPUT="$test_dir/workflow-$fixture_name-save.outputs" \
    RUNNER_TEMP="$workflow_runner_temp" bash "$save_step_script" > /dev/null 2> "$stderr_path"; then
    echo "Expected workflow fixture $fixture_name to fail closed." >&2
    exit 1
  fi
  grep -Fq "$expected_reason" "$stderr_path"
}

GITHUB_OUTPUT="$test_dir/validate-valid.outputs" GITHUB_STEP_SUMMARY="$test_dir/validate-valid.summary" \
  RUNNER_TEMP="$workflow_runner_temp" EXECUTION_FILE="$test_dir/valid-execution-with-review.json" \
  ACTION_OUTCOME=success STRUCTURED_OUTPUT="$valid_structured_review" bash "$validate_step_script"
grep -Fqx 'reason=REVIEW_VALID' "$test_dir/validate-valid.outputs"
grep -Fqx 'valid=true' "$test_dir/validate-valid.outputs"
grep -Fq '理由コード: REVIEW_VALID' "$test_dir/validate-valid.summary"
CLASSIFICATION_REASON=REVIEW_VALID GITHUB_OUTPUT="$test_dir/save-valid.outputs" \
  RUNNER_TEMP="$workflow_runner_temp" bash "$save_step_script"
jq -e '.verdict == "approve"' "$workflow_runner_temp/claude-review.json" > /dev/null

# Reuse the classifier fixtures above so the workflow boundary checks retain
# the same inputs. Only this terminal-result shape is unique to the boundary.
jq -cn --arg review "$valid_structured_review" '[
  {type:"result", subtype:"success", is_error:false, result:$review},
  {type:"result", subtype:"success", is_error:false, result:$review},
  {type:"result", subtype:"unexpected_terminal", is_error:false}
]' > "$test_dir/ambiguous-terminal-execution.json"

assert_workflow_failure_classification CLAUDE_EXECUTION_FAILED failed-execution "$test_dir/failed-execution.json"
assert_workflow_failure_classification RUN_BUDGET_LIMIT_REACHED budget-limit "$test_dir/budget-limited-execution.json"
assert_workflow_failure_classification ACCOUNT_SPEND_LIMIT_REACHED account-spend-limit "$test_dir/spend-limited-execution.json"
assert_workflow_failure_classification TRANSIENT_RATE_LIMIT rate-limit "$test_dir/rate-limited-execution.json"
assert_workflow_failure_classification REVIEW_RESULT_MISSING missing-result "$test_dir/no-success-execution.json"
assert_workflow_failure_classification REVIEW_RESULT_MISSING ambiguous-free-text-without-native "$test_dir/multiple-success-execution.json"
assert_workflow_failure_classification REVIEW_RESULT_AMBIGUOUS ambiguous-without-terminal-success \
  "$test_dir/ambiguous-terminal-execution.json" success "$valid_structured_review"
assert_workflow_failure_classification CLAUDE_EXECUTION_FAILED ambiguous-action-failure \
  "$test_dir/ambiguous-terminal-execution.json" failure "$valid_structured_review"
assert_workflow_failure_classification REVIEW_JSON_INVALID invalid-json "$test_dir/invalid-review-execution.json" success '{"sensitive-raw-claude-output":'
assert_workflow_failure_classification REVIEW_SCHEMA_MISMATCH schema-mismatch "$test_dir/schema-mismatch-execution.json" success '{"verdict":"approve"}'
assert_workflow_failure_classification CLAUDE_EXECUTION_FAILED action-failed-without-execution-file '' failure
assert_workflow_failure_classification CLAUDE_EXECUTION_FAILED action-failed-with-native "$test_dir/valid-execution-with-review.json" failure "$valid_structured_review"
assert_workflow_failure_classification RUN_BUDGET_LIMIT_REACHED budget-with-native "$test_dir/budget-limited-execution.json" failure "$valid_structured_review"
assert_workflow_failure_classification ACCOUNT_SPEND_LIMIT_REACHED spend-with-native "$test_dir/spend-limited-execution.json" failure "$valid_structured_review"
assert_workflow_failure_classification TRANSIENT_RATE_LIMIT rate-with-native "$test_dir/rate-limited-execution.json" failure "$valid_structured_review"
assert_workflow_failure_classification REVIEW_RESULT_MISSING native-missing "$test_dir/valid-execution-with-review.json" success ''
assert_workflow_failure_classification REVIEW_JSON_INVALID native-multiple-json "$test_dir/valid-execution-with-review.json" success '{} {}'
mutation_number=0
for mutation in '.extra = true' '.verdict = "unknown"' '.summary = 1' \
  '.blocking_findings = [1]' '.non_blocking_findings = {}' '.linked_issues_checked = [false]' 'del(.summary)'; do
  mutation_number=$((mutation_number + 1))
  malformed_native="$(jq -c "$mutation" <<< "$valid_structured_review")"
  assert_workflow_failure_classification REVIEW_SCHEMA_MISMATCH "native-schema-$mutation_number" \
    "$test_dir/valid-execution-with-review.json" success "$malformed_native"
done

# A PR-head validator must never influence trusted native validation.
printf '%s\n' 'exit 99' > "$untrusted_checkout/.github/scripts/validate-claude-review-output.sh"
for execution in invalid-review schema-mismatch multiple-success rate-limit-then-success; do
  (cd "$untrusted_checkout"; ACTION_OUTCOME=success STRUCTURED_OUTPUT="$valid_structured_review" \
    EXECUTION_FILE="$test_dir/$execution-execution.json" RUNNER_TEMP="$workflow_runner_temp" \
    GITHUB_OUTPUT="$test_dir/native-$execution.outputs" GITHUB_STEP_SUMMARY="$test_dir/native-$execution.summary" \
    bash "$validate_step_script"; CLASSIFICATION_REASON=REVIEW_VALID \
    GITHUB_OUTPUT="$test_dir/native-$execution-save.outputs" RUNNER_TEMP="$workflow_runner_temp" \
    bash "$save_step_script")
  grep -Fqx 'reason=REVIEW_VALID' "$test_dir/native-$execution.outputs"
  [ "$(cat "$workflow_runner_temp/claude-review.json")" = "$valid_structured_review" ]
done
printf '%s\n' 'echo "{}"' > "$untrusted_checkout/.github/scripts/validate-claude-review-output.sh"
(cd "$untrusted_checkout"; assert_workflow_failure_classification REVIEW_SCHEMA_MISMATCH untrusted-head-validator \
  "$test_dir/valid-execution-with-review.json" success '{"verdict":"approve"}')

if grep -Fq 'sensitive-raw-claude-output' "$test_dir"/workflow-*.outputs "$test_dir"/workflow-*.summary "$test_dir"/workflow-*.stderr; then
  echo 'Workflow execution classification exposed raw Claude output.' >&2
  exit 1
fi
if CLASSIFICATION_REASON='' GITHUB_OUTPUT="$test_dir/workflow-unclassified-save.outputs" \
  RUNNER_TEMP="$workflow_runner_temp" bash "$save_step_script" > /dev/null 2> "$test_dir/workflow-unclassified-save.stderr"; then
  echo 'Expected an unclassified workflow result to fail closed.' >&2
  exit 1
fi
grep -Fq 'CLASSIFIER_INTERNAL_ERROR' "$test_dir/workflow-unclassified-save.stderr"
rm -f "$workflow_runner_temp/validate-claude-review-output.sh"
assert_workflow_failure_classification CLASSIFIER_INTERNAL_ERROR classifier-internal "$test_dir/valid-execution-with-review.json"
grep -Fq "if: steps.review-entry.outputs.continue == 'true' && steps.validate-attempt-1.outputs.reason == 'REVIEW_VALID'" "$workflow"
grep -Fq 'Claudeレビュー結果の分類は${CLASSIFICATION_REASON:-CLASSIFIER_INTERNAL_ERROR}です。判定の投稿を停止します。' "$workflow"
grep -Fq '信頼済みclassifierとvalidatorの準備を確認' "$workflow"
grep -Fq "steps.validate-attempt-1.outputs.reason == 'REVIEW_VALID'" "$workflow"
grep -Fq -- "--json-schema '\${{ steps.review-schema.outputs.schema }}'" "$workflow"
grep -Fq "STRUCTURED_OUTPUT: \${{ steps.mask-native.outputs.ready == 'true' && steps.claude-attempt-1.outputs.structured_output || '' }}" "$workflow"

# A different TMPDIR must not prevent the classifier from atomically renaming
# the normalized hand-off into the caller's output directory.
mkdir "$test_dir/foreign-tmp"
TMPDIR="$test_dir/foreign-tmp" bash "$repo_root/.github/scripts/classify-claude-review-execution.sh" \
  "$test_dir/valid-execution-with-review.json" "$test_dir/cross-tmpdir.review.json" \
  > "$test_dir/cross-tmpdir.classifier.out" 2> "$test_dir/cross-tmpdir.classifier.err"
if [ "$(cat "$test_dir/cross-tmpdir.classifier.out")" != REVIEW_VALID ] \
  || [ -s "$test_dir/cross-tmpdir.classifier.err" ]; then
  echo 'Classifier did not safely hand off a review with a different TMPDIR.' >&2
  exit 1
fi
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' \
  "$test_dir/cross-tmpdir.review.json" > /dev/null

# Readable malformed execution containers are untrusted review failures, while
# missing, non-regular, and unreadable files are classifier entry failures.
: > "$test_dir/empty-execution.json"
assert_execution_classification REVIEW_JSON_INVALID empty-execution \
  "$test_dir/empty-execution.json"
printf '%s\n' '{}' > "$test_dir/non-array-execution.json"
assert_execution_classification REVIEW_JSON_INVALID non-array-execution \
  "$test_dir/non-array-execution.json"
printf '%s' '{' > "$test_dir/malformed-execution.json"
assert_execution_classification REVIEW_JSON_INVALID malformed-execution \
  "$test_dir/malformed-execution.json"

assert_classifier_entry_failure() {
  local fixture_name="${1:?fixture name is required}"
  local execution_file="${2-}"
  local review_file="$test_dir/$fixture_name.review.json"
  local stdout_path="$test_dir/$fixture_name.classifier.out"
  local stderr_path="$test_dir/$fixture_name.classifier.err"

  bash "$repo_root/.github/scripts/classify-claude-review-execution.sh" \
    "$execution_file" "$review_file" > "$stdout_path" 2> "$stderr_path"
  if [ "$(cat "$stdout_path")" != CLASSIFIER_INTERNAL_ERROR ] || [ -s "$stderr_path" ]; then
    echo "Expected $fixture_name to be a classifier entry failure." >&2
    exit 1
  fi
  if [ -e "$review_file" ]; then
    echo "Classifier left a review file for entry failure $fixture_name." >&2
    exit 1
  fi
}

assert_classifier_entry_failure missing-execution ''
mkdir "$test_dir/execution-directory"
assert_classifier_entry_failure non-regular-execution "$test_dir/execution-directory"

if [ "$(id -u)" -eq 0 ] || [ "$posix_permissions" = false ]; then
  echo 'Skipping unreadable validator and execution fixtures: root or Windows cannot enforce chmod 000 read checks.' >&2
else
  unreadable_execution="$test_dir/unreadable-execution.json"
  cp "$test_dir/valid-execution-with-review.json" "$unreadable_execution"
  chmod 000 "$unreadable_execution"
  assert_classifier_entry_failure unreadable-execution "$unreadable_execution"
  chmod 600 "$unreadable_execution"
fi

# Trusted bootstrap scripts are written with `git show > file`, which does not
# preserve their executable bits. The classifier must invoke its validator via
# bash and retain its safe normalized review hand-off.
bootstrap_scripts="$test_dir/bootstrap-scripts"
mkdir "$bootstrap_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$bootstrap_scripts/"
cp "$repo_root/.github/scripts/validate-claude-review-output.sh" "$bootstrap_scripts/"
chmod 600 "$bootstrap_scripts/validate-claude-review-output.sh"
assert_execution_classification REVIEW_VALID non-executable-bootstrap-validator \
  "$test_dir/valid-execution-with-review.json" \
  "$bootstrap_scripts/classify-claude-review-execution.sh"
jq -e '.verdict == "approve" and .linked_issues_checked == ["#59"]' \
  "$test_dir/non-executable-bootstrap-validator.review.json" > /dev/null

normalized_output_validator_scripts="$test_dir/normalized-output-validator-scripts"
mkdir "$normalized_output_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$normalized_output_validator_scripts/"
printf '%s\n' '#!/usr/bin/env bash' "printf '%s\\n' '{ \"normalization\": true }'" \
  > "$normalized_output_validator_scripts/validate-claude-review-output.sh"
chmod 600 "$normalized_output_validator_scripts/validate-claude-review-output.sh"
assert_execution_classification REVIEW_VALID normalized-validator-output \
  "$test_dir/valid-execution-with-review.json" \
  "$normalized_output_validator_scripts/classify-claude-review-execution.sh"
if [ "$(cat "$test_dir/normalized-validator-output.review.json")" != '{"normalization":true}' ]; then
  echo 'Classifier did not normalize the validated review output.' >&2
  exit 1
fi

missing_validator_scripts="$test_dir/missing-validator-scripts"
mkdir "$missing_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$missing_validator_scripts/"
assert_execution_classification CLASSIFIER_INTERNAL_ERROR missing-validator \
  "$test_dir/valid-execution-with-review.json" \
  "$missing_validator_scripts/classify-claude-review-execution.sh"

empty_validator_scripts="$test_dir/empty-validator-scripts"
mkdir "$empty_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$empty_validator_scripts/"
: > "$empty_validator_scripts/validate-claude-review-output.sh"
chmod 600 "$empty_validator_scripts/validate-claude-review-output.sh"
assert_execution_classification CLASSIFIER_INTERNAL_ERROR empty-validator \
  "$test_dir/valid-execution-with-review.json" \
  "$empty_validator_scripts/classify-claude-review-execution.sh"

unreadable_validator_scripts="$test_dir/unreadable-validator-scripts"
mkdir "$unreadable_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$unreadable_validator_scripts/"
cp "$repo_root/.github/scripts/validate-claude-review-output.sh" "$unreadable_validator_scripts/"
chmod 000 "$unreadable_validator_scripts/validate-claude-review-output.sh"
if [ "$(id -u)" -ne 0 ] && [ "$posix_permissions" = true ]; then
  assert_execution_classification CLASSIFIER_INTERNAL_ERROR unreadable-validator \
    "$test_dir/valid-execution-with-review.json" \
    "$unreadable_validator_scripts/classify-claude-review-execution.sh"
fi
chmod 600 "$unreadable_validator_scripts/validate-claude-review-output.sh"

unknown_diagnostic_scripts="$test_dir/unknown-diagnostic-scripts"
mkdir "$unknown_diagnostic_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$unknown_diagnostic_scripts/"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\\n" sensitive-raw-claude-output >&2' 'exit 1' \
  > "$unknown_diagnostic_scripts/validate-claude-review-output.sh"
chmod 600 "$unknown_diagnostic_scripts/validate-claude-review-output.sh"
assert_execution_classification CLASSIFIER_INTERNAL_ERROR unknown-validator-diagnostic \
  "$test_dir/valid-execution-with-review.json" \
  "$unknown_diagnostic_scripts/classify-claude-review-execution.sh"

empty_output_validator_scripts="$test_dir/empty-output-validator-scripts"
mkdir "$empty_output_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$empty_output_validator_scripts/"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' \
  > "$empty_output_validator_scripts/validate-claude-review-output.sh"
chmod 600 "$empty_output_validator_scripts/validate-claude-review-output.sh"
assert_execution_classification CLASSIFIER_INTERNAL_ERROR empty-validator-output \
  "$test_dir/valid-execution-with-review.json" \
  "$empty_output_validator_scripts/classify-claude-review-execution.sh"

non_object_output_validator_scripts="$test_dir/non-object-output-validator-scripts"
mkdir "$non_object_output_validator_scripts"
cp "$repo_root/.github/scripts/classify-claude-review-execution.sh" "$non_object_output_validator_scripts/"
printf '%s\n' '#!/usr/bin/env bash' "printf '%s\\n' '[]'" \
  > "$non_object_output_validator_scripts/validate-claude-review-output.sh"
chmod 600 "$non_object_output_validator_scripts/validate-claude-review-output.sh"
assert_execution_classification CLASSIFIER_INTERNAL_ERROR non-object-validator-output \
  "$test_dir/valid-execution-with-review.json" \
  "$non_object_output_validator_scripts/classify-claude-review-execution.sh"

model_step="$test_dir/select-claude-review-model.sh"
extract_step_run 'Select Claude review model' "$model_step"
# Keep the workflow variable names separate from the fixture model values
# below, so an env miswire cannot be hidden by a passing selection fixture.
model_step_env="$test_dir/select-claude-review-model.env.yml"
awk '
  $0 == "      - name: Select Claude review model" { step = 1 }
  step && /^        run: \|$/ { exit }
  step { print }
' "$workflow" > "$model_step_env"
grep -Fqx '          STANDARD_MODEL: ${{ vars.CLAUDE_MODEL_STANDARD }}' "$model_step_env"
grep -Fqx '          HIGH_RISK_MODEL: ${{ vars.CLAUDE_MODEL }}' "$model_step_env"
runner_temp="$test_dir/runner-temp"
mkdir "$runner_temp"
cat > "$runner_temp/classify-claude-review-risk.sh" <<'EOF'
#!/usr/bin/env bash
# fixed-object-risk: v1
[ "$#" -eq 7 ] && [ "$2 $3 $4 $5 $6 $7" = '37 base head main topic risk' ] || exit 2
printf '%s\n' "${TEST_RISK:?TEST_RISK is required}"
EOF
chmod +x "$runner_temp/classify-claude-review-risk.sh"

assert_model_selection() {
  local risk="${1:?risk is required}"
  local expected_model="${2:?expected model is required}"
  local expected_budget="${3:?expected budget is required}"
  local expected_effort="${4-}"
  local output_path="$test_dir/model-$risk-${5:-normal}.outputs"

  REVIEW_PROFILE="${5:-normal}" TEST_RISK="$risk" RISK_CONTRACT=fixed-objects \
    RUNNER_TEMP="$runner_temp" \
    GITHUB_REPOSITORY=owner/repo \
    PR_NUMBER=37 BASE_SHA=base HEAD_SHA=head BASE_REF=main HEAD_REF=topic \
    STANDARD_MODEL=standard-model \
    HIGH_RISK_MODEL=high-risk-model \
    GITHUB_OUTPUT="$output_path" \
    bash "$model_step" > "$test_dir/model-$risk.stdout"
  grep -Fqx "model=$expected_model" "$output_path"
  grep -Fqx "risk=$risk" "$output_path"
  [ "$(grep -c '^budget_arg=' "$output_path")" -eq 1 ]
  grep -Fqx "budget_arg=$expected_budget" "$output_path"
  grep -Fqx "effort_arg=$expected_effort" "$output_path"
}

assert_model_selection high high-risk-model '--max-budget-usd 2.10' '--effort high'
assert_model_selection standard standard-model '--max-budget-usd 1.70' ''
assert_model_selection high high-risk-model '--max-budget-usd 4.20' '--effort high' retirement-1180
if REVIEW_PROFILE=retirement-1180 TEST_RISK=standard RISK_CONTRACT=fixed-objects RUNNER_TEMP="$runner_temp" \
    GITHUB_REPOSITORY=suzukure/nssscdl PR_NUMBER=37 BASE_SHA=base HEAD_SHA=head BASE_REF=main HEAD_REF=topic STANDARD_MODEL=standard-model \
    HIGH_RISK_MODEL=high-risk-model GITHUB_OUTPUT="$test_dir/model-rejected" bash "$model_step"; then
  echo 'Standard model accepted the retirement profile.' >&2
  exit 1
fi

if TEST_RISK=unsupported RISK_CONTRACT=fixed-objects \
  RUNNER_TEMP="$runner_temp" \
  GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 BASE_SHA=base HEAD_SHA=head BASE_REF=main HEAD_REF=topic \
  STANDARD_MODEL=standard-model \
  HIGH_RISK_MODEL=high-risk-model \
  GITHUB_OUTPUT="$test_dir/model-unsupported.outputs" \
  bash "$model_step" > /dev/null 2> "$test_dir/model-unsupported.stderr"; then
  echo 'Expected an unsupported risk classification to fail closed.' >&2
  exit 1
fi
grep -Fq '未対応のClaudeレビューリスク区分: unsupported' "$test_dir/model-unsupported.stderr"

if TEST_RISK=standard RISK_CONTRACT=fixed-objects \
  RUNNER_TEMP="$runner_temp" \
  GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 \
  STANDARD_MODEL='   ' \
  HIGH_RISK_MODEL=high-risk-model \
  GITHUB_OUTPUT="$test_dir/model-whitespace.outputs" \
  bash "$model_step" > /dev/null 2> "$test_dir/model-whitespace.stderr"; then
  echo 'Expected a whitespace-only standard model variable to fail preflight.' >&2
  exit 1
fi
grep -Fq 'repository variable CLAUDE_MODEL_STANDARDには空白以外の値が必要です。' "$test_dir/model-whitespace.stderr"

if TEST_RISK=high RISK_CONTRACT=fixed-objects \
  RUNNER_TEMP="$runner_temp" \
  GITHUB_REPOSITORY=owner/repo \
  PR_NUMBER=37 BASE_SHA=base HEAD_SHA=head BASE_REF=main HEAD_REF=topic \
  STANDARD_MODEL=standard-model \
  HIGH_RISK_MODEL=$'\t' \
  GITHUB_OUTPUT="$test_dir/model-high-whitespace.outputs" \
  bash "$model_step" > /dev/null 2> "$test_dir/model-high-whitespace.stderr"; then
  echo 'Expected a whitespace-only high-risk model variable to fail preflight.' >&2
  exit 1
fi
grep -Fq 'repository variable CLAUDE_MODELには空白以外の値が必要です。' "$test_dir/model-high-whitespace.stderr"

jq -cn '[
  {
    type:"result",
    subtype:"success",
    is_error:false,
    num_turns:9,
    duration_ms:123456,
    total_cost_usd:1.25,
    modelUsage:{
      "model-a":{
        inputTokens:10,
        outputTokens:3,
        cacheCreationInputTokens:100,
        cacheReadInputTokens:1000,
        costUSD:0.75
      },
      "model-b":{
        inputTokens:20,
        outputTokens:4,
        cacheCreationInputTokens:200,
        cacheReadInputTokens:2000,
        costUSD:0.75
      }
    }
  }
]' > "$test_dir/usage-execution.json"
usage_summary="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/usage-execution.json")"
jq -e '
  .result_subtype == "success" and
  .is_error == false and
  .turns == 9 and
  .duration_ms == 123456 and
  .estimated_cost_usd == 1.25 and
  .input_tokens == 30 and
  .output_tokens == 7 and
  .cache_creation_input_tokens == 300 and
  .cache_read_input_tokens == 3000
' <<< "$usage_summary" > /dev/null

# error_max_budget is an unverified placeholder as of Issue #61; confirm it from a real budget-limit run before treating it as a CLI contract.
jq -cn '[
  {
    type:"result",
    subtype:"error_max_budget",
    is_error:true,
    usage:{
      input_tokens:11,
      output_tokens:2,
      cache_creation_input_tokens:33,
      cache_read_input_tokens:44
    }
  }
]' > "$test_dir/fallback-usage-execution.json"
fallback_usage="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/fallback-usage-execution.json")"
jq -e '
  .result_subtype == "error_max_budget" and
  .is_error == true and
  .input_tokens == 11 and
  .output_tokens == 2 and
  .cache_creation_input_tokens == 33 and
  .cache_read_input_tokens == 44
' <<< "$fallback_usage" > /dev/null

jq -cn '[
  {
    type:"result",
    subtype:"success",
    is_error:false,
    modelUsage:{
      "model-a":{
        inputTokens:10,
        outputTokens:3,
        cacheCreationInputTokens:100,
        cacheReadInputTokens:1000
      },
      "model-b":{
        inputTokens:20,
        cacheCreationInputTokens:200,
        cacheReadInputTokens:2000
      }
    },
    usage:{
      input_tokens:111,
      output_tokens:22,
      cache_creation_input_tokens:333,
      cache_read_input_tokens:4444
    }
  }
]' > "$test_dir/partial-model-usage-execution.json"
partial_model_usage="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/partial-model-usage-execution.json")"
jq -e '
  .input_tokens == 30 and
  .output_tokens == null and
  .cache_creation_input_tokens == 300 and
  .cache_read_input_tokens == 3000
' <<< "$partial_model_usage" > /dev/null

jq -cn '[
  {
    type:"result",
    subtype:"success",
    is_error:false,
    modelUsage:{"model-a":{inputTokens:10}}
  }
]' > "$test_dir/missing-usage-execution.json"
missing_usage="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/missing-usage-execution.json")"
jq -e '
  .input_tokens == 10 and
  .output_tokens == null and
  .cache_creation_input_tokens == null and
  .cache_read_input_tokens == null
' <<< "$missing_usage" > /dev/null

jq -cn '[
  {
    type:"result",
    subtype:"success",
    is_error:false,
    modelUsage:{
      "model-a":{costUSD:0.75},
      "model-b":{costUSD:0.5}
    }
  }
]' > "$test_dir/model-cost-fallback-execution.json"
model_cost_fallback="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/model-cost-fallback-execution.json")"
jq -e '.estimated_cost_usd == 1.25' <<< "$model_cost_fallback" > /dev/null

jq -cn '[
  {
    type:"result",
    subtype:"success",
    is_error:false,
    modelUsage:{
      "model-a":{costUSD:0.75},
      "model-b":{}
    }
  }
]' > "$test_dir/partial-model-cost-execution.json"
partial_model_cost="$(bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/partial-model-cost-execution.json")"
jq -e '.estimated_cost_usd == null' <<< "$partial_model_cost" > /dev/null

usage_step_script="$test_dir/record-claude-review-usage.sh"
extract_step_run 'Record Claude review usage' "$usage_step_script"

mkdir -p "$test_dir/runner-temp"
cp "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/runner-temp/summarize-claude-usage.sh"
GITHUB_STEP_SUMMARY="$test_dir/usage-summary.md" \
RUNNER_TEMP="$test_dir/runner-temp" \
EXECUTION_FILE="$test_dir/usage-execution.json" \
ACTION_OUTCOME=success \
VALIDATION_RESULT=true \
REVIEW_RISK=low \
bash "$usage_step_script" > "$test_dir/usage-step.stdout" 2> "$test_dir/usage-step.stderr"
if [ "$(wc -l < "$test_dir/usage-step.stdout")" -ne 1 ] \
    || [ "$(cat "$test_dir/usage-step.stdout")" != "$usage_summary" ]; then
  echo 'Expected the usage step to write exactly the aggregated JSON to stdout.' >&2
  exit 1
fi
if [ -s "$test_dir/usage-step.stderr" ]; then
  echo 'Expected the usage step to write no diagnostics to stderr.' >&2
  exit 1
fi
if grep -Fq "$usage_summary" "$test_dir/usage-summary.md"; then
  echo 'Usage JSON was written to the Job Summary instead of only stdout.' >&2
  exit 1
fi
grep -Fq '### Claudeレビュー利用量' "$test_dir/usage-summary.md"
grep -Fq '| 入力token数 | 30 |' "$test_dir/usage-summary.md"

jq -cn '[]' > "$test_dir/no-success-usage-execution.json"

assert_usage_step_unavailable() {
  local fixture="${1:?fixture is required}"
  # An empty expected diagnostic is valid for unset and missing execution files.
  local expected_stderr="${2?expected stderr is required}"
  local stdout_path="$test_dir/usage-step-$fixture.stdout"
  local stderr_path="$test_dir/usage-step-$fixture.stderr"
  local summary_path="$test_dir/usage-step-$fixture-summary.md"

  if [ "$fixture" = unset-execution-file ]; then
    env -u EXECUTION_FILE \
      GITHUB_STEP_SUMMARY="$summary_path" \
      RUNNER_TEMP="$test_dir/runner-temp" \
      ACTION_OUTCOME=success \
      VALIDATION_RESULT=false \
      REVIEW_RISK=low \
      bash "$usage_step_script" > "$stdout_path" 2> "$stderr_path"
  else
    GITHUB_STEP_SUMMARY="$summary_path" \
    RUNNER_TEMP="$test_dir/runner-temp" \
    EXECUTION_FILE="$3" \
    ACTION_OUTCOME=success \
    VALIDATION_RESULT=false \
    REVIEW_RISK=low \
    bash "$usage_step_script" > "$stdout_path" 2> "$stderr_path"
  fi

  if [ -s "$stdout_path" ]; then
    echo "Unavailable usage fixture wrote JSON to stdout: $fixture" >&2
    exit 1
  fi
  if [ "$(cat "$stderr_path")" != "$expected_stderr" ]; then
    echo "Unexpected usage diagnostic for $fixture." >&2
    exit 1
  fi
  grep -Fqx '実行時の利用量を取得できませんでした。' "$summary_path"
}

assert_usage_step_unavailable unset-execution-file ''
assert_usage_step_unavailable missing-execution-file '' "$test_dir/does-not-exist.json"
assert_usage_step_unavailable summarizer-failure 'Claudeの利用量集計に失敗しました。' "$test_dir/no-success-usage-execution.json"

no_success_stderr="$test_dir/no-success-execution.stderr"
if bash "$repo_root/.github/scripts/summarize-claude-usage.sh" "$test_dir/no-success-usage-execution.json" \
  > /dev/null 2> "$no_success_stderr"; then
  echo 'Expected usage summarization without a result event to fail.' >&2
  exit 1
fi
if ! grep -Fq 'Claude execution has no result event' "$no_success_stderr"; then
  echo 'Expected missing result event diagnostic from usage summarization.' >&2
  exit 1
fi

run_step="$test_dir/run-claude-review.yml"
awk '
  $0 == "      - name: Run Claude review" { step = 1 }
  step && /^      - name: / && $0 != "      - name: Run Claude review" { exit }
  step { print }
' "$workflow" > "$run_step"
grep -Fq 'model "${{ steps.review-model.outputs.model }}"' "$run_step"
grep -Fq '${{ steps.review-model.outputs.budget_arg }}' "$run_step"
grep -Fq '${{ steps.review-model.outputs.effort_arg }}' "$run_step"
if grep -Eq -- '--max-budget-usd (1\.70|2\.10)' "$run_step"; then
  echo 'Run Claude review must receive its budget through the selected output.' >&2
  exit 1
fi
if grep -Fq -- '--effort high' "$run_step"; then
  echo 'Run Claude review must receive its effort through the selected output.' >&2
  exit 1
fi

if [ "$(grep -Fc 'uses: anthropics/claude-code-action@' "$workflow")" -ne 1 ]; then
  echo 'Expected exactly one Claude review invocation.' >&2
  exit 1
fi
grep -Fqx '        uses: anthropics/claude-code-action@8ce9314fa9a404564fa7e954cd84f25bcba2b829 # Upstream pin: Claude Code 2.1.284 / Agent SDK 0.3.284' "$run_step"
if grep -Eq 'claude-(sonnet|opus)-[0-9]' "$workflow"; then
  echo 'Claude review model IDs must be selected through repository variables.' >&2
  exit 1
fi
if [ "$(grep -Fc 'continue-on-error: true' "$workflow")" -ne 4 ]; then
  echo 'Expected one fail-closed Claude execution and only usage and two observer steps besides it.' >&2
  exit 1
fi
grep -Fq 'types: [opened, reopened, ready_for_review, unlabeled]' "$workflow"
review_job="$test_dir/review-job.yml"
awk '
  /^  review:$/ { job = 1 }
  job && /^  [[:alnum:]_-]+:$/ && $0 != "  review:" { exit }
  job { print }
' "$workflow" > "$review_job"
grep -Fqx '    needs: retirement-preflight' "$review_job"
grep -Fqx "    timeout-minutes: \${{ needs.retirement-preflight.result == 'success' && needs.retirement-preflight.outputs.profile == 'retirement-1180' && github.run_attempt == '1' && needs.retirement-preflight.outputs.run == github.run_id && 30 || 15 }}" "$review_job"
merge_job="$test_dir/merge-job.yml"
sed -n '/^  merge:$/,$p' "$workflow" > "$merge_job"
grep -Fqx '    timeout-minutes: 15' "$merge_job"
grep -Fq 'ref: ${{ needs.review.outputs.trusted_base_sha }}' "$merge_job"
grep -Fq 'python3 -B .github/scripts/merge-approved-pr.py "$GITHUB_REPOSITORY"' "$merge_job"
grep -Fq '"$PR_NUMBER" "$REVIEWED_HEAD_SHA" "$DEV_APP_SLUG" "$REVIEW_APP_SLUG"' "$merge_job"
grep -Fq 'REVIEW_APP_SLUG: ${{ steps.review-token.outputs.app-slug }}' "$merge_job"
if grep -Eq -- '--(admin|auto)([[:space:]]|$)' "$merge_job"; then
  echo 'The bounded merge must not bypass Rulesets or enable native auto-merge.' >&2
  exit 1
fi
grep -Fqx '    needs: review' "$merge_job"
grep -Fqx '      needs.review.result == '\''success'\'' &&' "$merge_job"
grep -Fqx '      needs.review.outputs.verdict == '\''approve'\'' &&' "$merge_job"
review_job_if="$test_dir/review-job-if.txt"
extract_job_if review "$review_job_if"
grep -Fq "github.event.action != 'unlabeled'" "$review_job_if"
grep -Fq "github.event.pull_request.head.repo.full_name == github.repository" "$review_job_if"
grep -Fq "github.event.pull_request.state == 'open'" "$review_job_if"
grep -Fq '!github.event.pull_request.draft' "$review_job_if"
grep -Fq '!cancelled()' "$review_job_if"
grep -Fq "needs.retirement-preflight.result == 'skipped'" "$review_job_if"
grep -Fq "needs.retirement-preflight.result == 'success'" "$review_job_if"
grep -Fq "github.run_attempt == '1'" "$review_job_if"
grep -Fq 'needs.retirement-preflight.outputs.run == github.run_id' "$review_job_if"
grep -Fq "steps.retirement-paid.outputs.authorized == 'true'" "$run_step"
grep -Fq "!contains(github.event.pull_request.labels.*.name, 'human-review-required')" "$review_job_if"
grep -Fq "EVENT_MACHINE_STATE: \${{ contains(github.event.pull_request.labels.*.name, 'ai-followup-in-progress') }}" "$review_job"
grep -Fq 'EVENT_MACHINE_STATE: ${{ steps.review-source.outputs.event_machine_state }}' "$review_job"
if grep -Fq 'synchronize' "$workflow"; then
  echo 'Claude Review must not start a paid review from a head synchronization.' >&2
  exit 1
fi
grep -Fq "github.event.label.name == 'human-review-required'" "$workflow"
grep -Fq 'human_paused:([.labels[].name] | index("human-review-required") != null)' "$workflow"
grep -Fq 'if: steps.review-source.outputs.continue == '\''true'\''' "$workflow"
if grep -Fq "contains(fromJSON(steps.structured-review.outputs.json).summary" "$workflow"; then
  echo 'Claude human escalation must not use substring matching on the review summary.' >&2
  exit 1
fi
if [ "$(grep -Fxc "        if: steps.human-escalation.outputs.result == 'pause' || steps.human-escalation.outputs.result == 'state_inconsistent'" "$workflow")" -ne 2 ]; then
  echo 'Every Claude human escalation must use the legacy label and notification path.' >&2
  exit 1
fi
if grep -Fq 'create-human-pause.sh' "$review_job"; then
  echo 'Claude Review human escalation must not create a common pause record.' >&2
  exit 1
fi
grep -Fq 'git show "${BASE_SHA}:.github/scripts/classify-claude-human-escalation.sh"' "$workflow"
grep -Fq 'NOTIFICATION_WEBHOOK_URL: ${{ secrets.NOTIFICATION_WEBHOOK_URL }}' "$workflow"
grep -Fq 'CLAUDE_MODEL_STANDARD' "$workflow"
grep -Fq 'Record Claude review usage' "$workflow"
grep -Fq 'if $risk == "" then "取得不可" else $risk end' "$workflow"
grep -Fq 'Claudeレビュー未実施' "$workflow"
grep -Fq 'Gate Claude review entry' "$workflow"
grep -Fq 'cacheCreationInputTokens' "$repo_root/.github/scripts/summarize-claude-usage.sh"
grep -Fq 'cacheReadInputTokens' "$repo_root/.github/scripts/summarize-claude-usage.sh"

export -n -f gh
unset -f gh
mkdir -p "$test_dir/mock-bin"
cat > "$test_dir/mock-bin/gh" <<'MOCK_GH'
#!/usr/bin/env bash
set -euo pipefail
[ "$*" = 'api --method POST repos/owner/repo/pulls/37/reviews --input -' ]
cat > "$MOCK_REVIEW_REQUEST"
MOCK_GH
chmod +x "$test_dir/mock-bin/gh"
for verdict in approve request_changes; do
  jq -cn --arg verdict "$verdict" \
    '{verdict:$verdict,summary:"総評\n[REQUIREMENTS_CHANGE_REQUIRED]",blocking_findings:[],non_blocking_findings:[],linked_issues_checked:[]}' \
    > "$test_dir/review-$verdict.json"
  PATH="$test_dir/mock-bin:$PATH" MOCK_REVIEW_REQUEST="$test_dir/request-$verdict.json" \
    bash "$repo_root/.github/scripts/submit-claude-review.sh" owner/repo 37 \
      "$test_dir/review-$verdict.json" "$expected_head" > /dev/null
  expected_event=APPROVE
  [ "$verdict" != request_changes ] || expected_event=REQUEST_CHANGES
  jq -e --arg event "$expected_event" --arg sha "$expected_head" '
    .event == $event and .commit_id == $sha and
    (.body | contains("## Claudeレビュー\n") and contains("**判定:**") and
      contains("### 修正必須の指摘\n\n- なし。") and
      contains("### 修正任意の指摘\n\n- なし。") and
      contains("### 確認した関連Issue\n\n- なし。") and
      contains("SUMMARY| [REQUIREMENTS_CHANGE_REQUIRED]"))
  ' "$test_dir/request-$verdict.json" > /dev/null
done


# Evaluate the actual routing expressions over synthetic Actions contexts.
# Scheduler and context semantics still need live evidence.
extract_job_if retirement-preflight "$test_dir/retirement-preflight-if"
python3 -B - "$test_dir/retirement-preflight-if" "$review_job_if" "$review_job" "$run_step" <<'PY'
import re
import sys
from pathlib import Path

preflight, review, review_job, paid_job = [Path(path).read_text() for path in sys.argv[1:]]
timeout = re.search(r"timeout-minutes: \$\{\{ (.*) \}\}", review_job)[1]
paid = paid_job.split("if: >-\n", 1)[1].split("continue-on-error:", 1)[0]


def select(expression, ctx):
    # Translate only the operators and context references used by these gates.
    logical = {"&&": "and", "||": "or", "!": "not"}
    tokens = re.compile(r"'[^']*'|!=|&&|\|\||!|(?:github|needs|steps)\.[A-Za-z0-9_.*-]+")
    def substitute(match):
        token = match[0]
        if token in logical:
            return " " + logical[token] + " "
        if token.startswith(("github.", "needs.", "steps.")):
            return repr(ctx[token])
        return token
    code = tokens.sub(substitute, " ".join(expression.split()))
    return eval(code.strip(), {"__builtins__": {}}, {
        "cancelled": lambda: ctx["cancelled"],
        "contains": lambda values, value: value in values,
    })


candidate = "submission/issue-1180-retirement"
ctx = {
    "github.event.pull_request.head.ref": candidate,
    "github.event.action": "ready_for_review", "github.run_attempt": "1", "github.run_id": "123",
    "github.repository": "suzukure/nssscdl", "github.event.pull_request.head.repo.full_name": "suzukure/nssscdl",
    "github.event.pull_request.base.ref": "main", "github.event.pull_request.state": "open",
    "github.event.pull_request.draft": False, "github.event.pull_request.labels.*.name": [],
    "github.event.pull_request.number": 37, "github.event.pull_request.head.sha": "a" * 40,
    "github.event.label.name": "", "cancelled": False,
    "needs.retirement-preflight.result": "success", "needs.retirement-preflight.outputs.profile": "retirement-1180",
    "needs.retirement-preflight.outputs.run": "123", "needs.retirement-preflight.outputs.pr": 37,
    "needs.retirement-preflight.outputs.head": "a" * 40,
    "steps.review-entry.outputs.continue": "true", "steps.retirement-paid.outcome": "success",
    "steps.retirement-paid.outputs.authorized": "true",
}
assert select(preflight, ctx) and select(review, ctx) and select(timeout, ctx) == 30 and select(paid, ctx)
for status in ("skipped", "failure", "cancelled"):
    changed = ctx | {"needs.retirement-preflight.result": status}
    assert not select(review, changed) and select(timeout, changed) == 15
assert not select(review, ctx | {"cancelled": True})
for key, value in (("github.run_attempt", "2"), ("github.event.action", "unlabeled"),
                   ("needs.retirement-preflight.outputs.run", "124"),
                   ("needs.retirement-preflight.outputs.pr", 38),
                   ("needs.retirement-preflight.outputs.head", "b" * 40)):
    assert not select(review, ctx | {key: value})
assert not select(preflight, ctx | {"github.event.pull_request.base.ref": "other"})
for key, value in (("steps.retirement-paid.outcome", "failure"),
                   ("steps.retirement-paid.outputs.authorized", ""),
                   ("steps.review-entry.outputs.continue", "false")):
    assert not select(paid, ctx | {key: value})
normal = ctx | {"github.event.pull_request.head.ref": "other",
                "needs.retirement-preflight.result": "skipped", "steps.retirement-paid.outcome": "skipped",
                "steps.retirement-paid.outputs.authorized": ""}
assert not select(preflight, normal) and select(review, normal)
assert select(timeout, normal) == 15 and select(paid, normal)
for name in ("Mask native review output", "Record Claude review usage", "Save structured review"):
    step = review_job.split(f"      - name: {name}\n", 1)[1].split("      - name: ", 1)[0]
    condition = re.search(r"        if: >-\n((?: {10}.*\n)+)", step)[1].replace("always() &&", "", 1)
    assert not select(condition, ctx | {"steps.claude-attempt-1.outcome": "skipped"})
    for outcome in ("success", "failure", "cancelled"):
        assert select(condition, ctx | {"steps.claude-attempt-1.outcome": outcome})
print("Retirement workflow routing expressions passed.")
PY

# Exercise the base helper with finite API snapshots and a deterministic clock.
python3 -B - "$repo_root/.github/scripts/authorize-retirement-review.py" "$test_dir" <<'PY'
from copy import deepcopy
from datetime import datetime, timezone, timedelta
import importlib.util
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

spec = importlib.util.spec_from_file_location("authorization", sys.argv[1])
auth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auth)
tmp = Path(sys.argv[2])
event_path = tmp / "retirement-event.json"
out = tmp / "retirement-outputs"
summary = tmp / "retirement-summary"
repo, branch = "suzukure/nssscdl", "submission/issue-1180-retirement"
workflow = ".github/workflows/claude-review.yml"
paths = [workflow, ".github/scripts/authorize-retirement-review.py",
         ".github/scripts/build-review-context.sh"]
base, head, workflow_sha, tree_sha, blob = (letter * 40 for letter in "abcde")
root = f"repos/{repo}"
run_list = f"{root}/actions/workflows/50/runs?event=pull_request&branch={quote(branch, safe='')}&per_page=100"
owner = dict(id=99, type="User", login="suzukure")
repo_identity = dict(id=80, full_name=repo, owner=owner)
author = dict(id=323046280, login="nssscdl-chatgpt-dev[bot]", type="Bot")
pr = dict(number=37, state="open", draft=False, user=author, labels=[],
          base=dict(repo=repo_identity, ref="main", sha=base),
          head=dict(repo=repo_identity, ref=branch, sha=head))
event = dict(action="ready_for_review", sender=owner, pull_request=pr)
command = f"/ai review approve retirement-1180 pr:37 run:123 attempt:1 base:{base} head:{head}"
stamp = "2026-11-25T00:00:00Z"
comment = dict(id="IC_fixture_71", body=command, createdAt=stamp, updatedAt=stamp,
               lastEditedAt=None, isMinimized=False, authorAssociation="OWNER",
               author=dict(__typename="User", id="U_fixture", login="suzukure"))
conversation = dict(number=37, state="OPEN", isDraft=False, headRefOid=head, baseRefOid=base,
                    closingIssuesReferences=dict(pageInfo=dict(hasNextPage=False),
                                                 nodes=[dict(number=1180, repository=dict(nameWithOwner=repo))]),
                    comments=dict(pageInfo=dict(hasNextPage=False), nodes=[comment]))
api = {
    f"{root}/pulls/37": pr,
    f"{root}/issues/1180": dict(number=1180, labels=[], state="open",
                              repository_url=f"https://api.github.com/{root}"),
    f"{root}/git/ref/heads/main": dict(ref="refs/heads/main", object=dict(sha=base)),
    f"{root}/actions/runs/123": dict(id=123, run_attempt=1, event="pull_request",
                                     name="Claude Review", path=workflow, status="in_progress",
                                     head_sha=head, head_branch=branch, head_repository=repo_identity,
                                     workflow_id=50, pull_requests=[], run_started_at=stamp),
    run_list: dict(total_count=1, workflow_runs=[dict(id=123)]),
    f"{root}/git/commits/{head}": dict(sha=head, tree=dict(sha=tree_sha)),
    f"{root}/git/commits/{workflow_sha}": dict(sha=workflow_sha, tree=dict(sha=tree_sha)),
    f"{root}/git/trees/{tree_sha}?recursive=1": dict(
        sha=tree_sha, truncated=False,
        tree=[dict(path=path, mode="100644", type="blob", sha=blob) for path in paths]),
    "graphql": dict(data=dict(repository=dict(
        nameWithOwner=repo, owner=dict(__typename="User", login="suzukure", id="U_fixture"),
        pullRequest=conversation))),
}
environment = dict(GITHUB_REPOSITORY=repo, GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="1",
                   GITHUB_EVENT_NAME="pull_request", GITHUB_WORKFLOW_SHA=workflow_sha,
                   GITHUB_EVENT_PATH=str(event_path), GITHUB_OUTPUT=str(out),
                   GITHUB_STEP_SUMMARY=str(summary), EXPECTED_PROFILE="retirement-1180",
                   EXPECTED_BASE=base, EXPECTED_HEAD=head, EXPECTED_PR="37",
                   EXPECTED_RUN="123", EXPECTED_COMMENT="IC_fixture_71")


def run(mode="check", *, change=lambda data, event, env, pr: None, denied=False, polls=None):
    data, current_event, env = deepcopy(api), deepcopy(event), dict(environment)
    current_pr = data["graphql"]["data"]["repository"]["pullRequest"]
    change(data, current_event, env, current_pr)
    event_path.write_text(json.dumps(current_event))
    out.write_text("")
    summary.write_text("")
    elapsed = 0
    seen = []

    class Clock(datetime):
        @classmethod
        def now(cls, tz):
            return datetime(2026, 11, 25, tzinfo=timezone.utc) + timedelta(seconds=elapsed)

    def sleep(seconds):
        nonlocal elapsed
        elapsed += seconds

    def read(deadline, *args, body=None):
        assert elapsed < deadline, (args, elapsed, deadline)
        if args[0] == "graphql":
            assert args[1:] == ("--input", "-")
            request = json.loads(body)
            assert request["query"].lstrip().startswith("query(")
            assert request["variables"] == dict(owner="suzukure", repo="nssscdl", pr=37)
            seen.append(elapsed)
        else:
            assert len(args) == 1 and body is None
        return deepcopy(data[args[0]])

    def git(args, **kwargs):
        assert args[:5] == ["git", "--no-replace-objects", "ls-tree", base, "--"]
        assert args[-1] in paths
        return f"100644 blob {blob}\t{args[-1]}\n"

    with patch.dict(os.environ, env, clear=True), patch.object(auth, "gh", read), \
            patch.object(auth.subprocess, "check_output", git), patch.object(auth, "datetime", Clock), \
            patch.object(auth, "time", SimpleNamespace(monotonic=lambda: elapsed, sleep=sleep)):
        try:
            auth.main(mode, base)
        except ValueError:
            assert denied, change
            assert not out.read_text()
        else:
            assert not denied, change
            if mode == "wait":
                assert dict(line.split("=", 1) for line in out.read_text().splitlines()) == {
                    "profile": "retirement-1180", "pr": "37", "base": base,
                    "head": head, "run": "123", "comment": "IC_fixture_71",
                }
                assert command in summary.read_text()
    if polls is not None:
        assert seen == polls, seen


run()
run("wait", polls=[0])
run("wait", denied=True, polls=list(range(0, 300, 15)),
    change=lambda data, evt, env, pr: pr["comments"]["nodes"].clear())
for field, value in (("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REPOSITORY", "other/repo"),
                     ("EXPECTED_PR", "38"), ("EXPECTED_RUN", "124"), ("EXPECTED_BASE", head),
                     ("EXPECTED_HEAD", base), ("EXPECTED_COMMENT", "IC_fixture_72"), ("EXPECTED_PROFILE", "normal")):
    run(denied=True, change=lambda data, evt, env, pr: env.update({field: value}))
for field, value in (("body", command + "\n"), ("body", command.replace("run:123", "run:124")),
                     ("body", command.replace("attempt:1", "attempt:2")),
                     ("authorAssociation", "MEMBER"), ("author", dict(comment["author"], id="U_other")),
                     ("lastEditedAt", stamp), ("updatedAt", "2026-11-25T00:00:01Z"),
                     ("createdAt", "2026-11-24T23:59:59Z"), ("isMinimized", True)):
    run(denied=True, change=lambda data, evt, env, pr: pr["comments"]["nodes"][0].update({field: value}))
for change in (
    lambda d, e, z, p: e.update(action="unlabeled"),
    lambda d, e, z, p: e.update(sender=author),
    lambda d, e, z, p: e["pull_request"]["head"].update(ref="ai/issue-1180"),
    lambda d, e, z, p: d[f"{root}/pulls/37"]["user"].update(id=100),
    lambda d, e, z, p: d[f"{root}/pulls/37"].update(draft=True),
    lambda d, e, z, p: d[f"{root}/pulls/37"]["head"].update(sha=base),
    lambda d, e, z, p: d[f"{root}/pulls/37"].update(labels=[dict(name="ai-followup-in-progress")]),
    lambda d, e, z, p: d[f"{root}/issues/1180"].update(labels=[dict(name="human-review-required")]),
    lambda d, e, z, p: d[f"{root}/issues/1180"].update(state="closed"),
    lambda d, e, z, p: d[f"{root}/git/ref/heads/main"]["object"].update(sha=head),
    lambda d, e, z, p: d[f"{root}/actions/runs/123"].update(run_attempt=2),
    lambda d, e, z, p: d[run_list].update(total_count=2, workflow_runs=[dict(id=124), dict(id=123)]),
    lambda d, e, z, p: d[f"{root}/git/trees/{tree_sha}?recursive=1"]["tree"][1].update(mode="120000"),
    lambda d, e, z, p: p["closingIssuesReferences"]["nodes"][0].update(number=1181),
    lambda d, e, z, p: p["closingIssuesReferences"]["pageInfo"].update(hasNextPage=True),
    lambda d, e, z, p: p["comments"]["nodes"].clear(),
    lambda d, e, z, p: p["comments"]["nodes"].append(dict(comment, id="IC_fixture_72")),
    lambda d, e, z, p: p["comments"]["pageInfo"].update(hasNextPage=True),
):
    run(denied=True, change=change)

print("Retirement authorization offline snapshots passed.")
PY

# #1208. All API responses are in-memory. Exercise the real credential-free child.
python3 -B - "$repo_root" "$test_dir" <<'PY'
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import resource
import subprocess
import sys
import time
import yaml

root, work = map(Path, sys.argv[1:])
path = root / ".github/scripts/observe-review-once.py"
source = path.read_bytes()
spec = importlib.util.spec_from_file_location("observer", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
workflow = (root / m.WORKFLOW).read_text()
jobs = yaml.safe_load(workflow)["jobs"]
steps = jobs["review"]["steps"]
pre, post = [step for step in steps if "PHASE" in step.get("env", {})]
assert steps[steps.index(pre)+1]["id"] == "claude-attempt-1"
assert steps[-1] == post and "Notify human" in steps[-2]["name"]
assert pre["run"] == post["run"] and all(s["continue-on-error"] for s in (pre, post))
assert [s["name"] for s in steps if s.get("continue-on-error")] == [
    pre["name"], "Run Claude review", "Record Claude review usage", post["name"]]
assert workflow.count("steps.observation.") == 3
for term in ("review-entry.outputs.continue == 'true'", "mode == 'human'", "risk == 'standard'",
             "ready_for_review", "github.run_attempt == '1'", "github.event.sender.id"):
    assert term in pre["if"]
assert "steps.observation.outputs.fixed != ''" in post["if"]
assert "timeout -k 1 9" in pre["run"] and "--as=536870912" in pre["run"]
assert "GIT_NO_LAZY_FETCH" in pre["run"] and "100644 blob" in pre["run"]
assert "observation" not in str(jobs["merge"]) + str(jobs["review"]["outputs"])

def denied(fn, *args):
    try:
        fn(*args)
    except (KeyError, ValueError, TypeError, OSError, subprocess.CalledProcessError):
        return
    raise AssertionError("unexpected admission")

work = work.resolve() / "observer"
work.mkdir()
os.chdir(work)
base, head, sha = ("a"*40, "b"*40, "c"*40)
branch = "human/issue-36-local"
actor = dict(login="suzukure", id=11, type="User")
owner = dict(login="suzukure", id="U1", __typename="User")
repo = dict(full_name=m.REPO)
relation = dict(number=37, head=dict(sha=head), base=dict(sha=base))
run = dict(id=88, run_number=90, run_attempt=1, workflow_id=346485833, path=m.WORKFLOW,
           name="Claude Review", head_branch=branch, event="pull_request", status="in_progress",
           head_sha=head, repository=repo, head_repository=repo, actor=actor, triggering_actor=actor,
           pull_requests=[relation], created_at="2026-12-16T00:01:00Z", run_started_at="2026-12-16T00:01:01Z")
command = f"/ai observe review-once workflow:346485833 number:90 attempt:1 pr:37 base:{base} head:{head}"
comment = dict(id="IC1", author=owner, body=command, authorAssociation="OWNER", isMinimized=False,
               lastEditedAt=None, createdAt="2026-12-16T00:00:00Z", updatedAt="2026-12-16T00:00:00Z")
def page(*nodes):
    return dict(nodes=list(nodes), pageInfo=dict(hasNextPage=False), totalCount=len(nodes))
issue = dict(number=1210, state="OPEN", comments=page(comment))
linked = dict(number=36, state="OPEN", labels=page(), repository=dict(nameWithOwner=m.REPO))
pr = dict(number=37, state="OPEN", isDraft=False, author=owner, headRefName=branch,
          headRepository=dict(nameWithOwner=m.REPO), headRefOid=head, baseRefName="main",
          baseRefOid=base, labels=page(), closingIssuesReferences=page(linked))
graph = dict(nameWithOwner=m.REPO, owner=owner, object=dict(__typename="Blob", oid="oid"),
             ref=dict(target=dict(oid=base)), issue=issue, pullRequest=pr)
m.time.time = lambda: m.instant(run["created_at"]) + 10
m.ENV = dict(GH_TOKEN="secret_canary", PR="37", BASE=base, HEAD_SHA=head, RUNNER_TEMP=str(work), PHASE="before",
             GITHUB_RUN_ID="88", GITHUB_RUN_NUMBER="90", GITHUB_RUN_ATTEMPT="1",
             GITHUB_REPOSITORY=m.REPO, GITHUB_EVENT_NAME="pull_request", GITHUB_ACTOR="suzukure",
             GITHUB_TRIGGERING_ACTOR="suzukure", GITHUB_ACTOR_ID="11", GITHUB_WORKFLOW_SHA=sha,
             GITHUB_SHA=sha, GITHUB_WORKFLOW_REF=f"{m.REPO}/{m.WORKFLOW}@refs/pull/37/merge")
os.environ.update(GH_TOKEN="secret_canary", ANTHROPIC_API_KEY="secret_canary")
def api(url, payload=None):
    if url == "/graphql":
        assert payload["query"].count("issue(number:") == 1 and "issue(number:1210)" in payload["query"]
        assert payload["variables"] == dict(pr=37, workflow=sha+":"+m.WORKFLOW)
        return dict(data=dict(repository=graph))
    assert url == f"/repos/{m.REPO}/actions/runs/88"
    return run
m.api = api
def auth():
    return m.authorize(base, head, "oid")
auth()
del run["pull_requests"]
denied(auth)
for bad in (None, {}, "", [relation, relation], [None], [dict(relation, number=38)],
            [dict(relation, number=37.0)], [dict(relation, head=dict(sha=base))],
            [dict(relation, base=dict(sha=head))]):
    run["pull_requests"] = bad
    denied(auth)
run["pull_requests"] = []
auth()
# Keep branch and closing Issue consistent to isolate the two exclusions.
for number in (1208, 1210):
    linked["number"] = number
    run["head_branch"] = pr["headRefName"] = f"human/issue-{number}-local"
    denied(auth)
linked["number"] = 36
run["head_branch"] = pr["headRefName"] = branch
example = ("本人が単独完全一致の承認を1件だけ投稿する案（例 /ai observe review-once "
           "workflow:346485833 number:<N> attempt:1 pr:<P> base:<B> head:<H>）。")
prior = dict(comment,id="IC0",body=example,updatedAt="2026-12-15T00:00:00Z",
             createdAt="2026-12-15T00:00:00Z")
issue["comments"] = page(prior,comment)
auth()
prior["updatedAt"] = run["created_at"]
denied(auth)
prior["updatedAt"] = prior["createdAt"]
prior["body"] += " " + command.replace("90","91")
denied(auth)
issue["comments"] = page(comment)
for obj, key, bad in (
    (run,"workflow_id",1), (run,"path","auto"), (run,"run_number",91), (run,"run_attempt",True),
    (run,"event","push"), (run,"head_branch","ai/issue-36"), (run,"head_sha",base),
    (actor,"login","other"), (run,"path",m.WORKFLOW+"@main"), (run,"id",89),
    (run,"repository",dict(full_name="other")), (pr,"headRefName",branch+"x"),
    (pr,"number",38), (pr,"headRefOid",base), (pr,"baseRefOid",head), (pr,"isDraft",True),
    (linked,"labels",page(dict(name="human-review-required"))), (graph["object"],"oid","other"),
    (issue,"number",1208), (issue,"number",1211), (issue,"state","CLOSED"),
    (issue,"comments",page()), (comment,"body",command+" "),
    (comment,"author",dict(owner,id="other")), (comment,"lastEditedAt","edited"),
    (comment,"isMinimized",True), (comment,"createdAt",run["created_at"]),
    (issue["comments"]["pageInfo"],"hasNextPage",True), (m.ENV,"GITHUB_RUN_ATTEMPT","2"),
    (m.ENV,"GITHUB_EVENT_NAME","workflow_run"), (m.ENV,"GITHUB_ACTOR_ID","12"),
):
    original = obj[key]
    obj[key] = bad
    denied(auth)
    obj[key] = original
for body in (command, command.replace("90","91"), "withdraw"):
    issue["comments"] = page(comment,dict(comment,id="IC2",body=body,updatedAt=run["created_at"]))
    denied(auth)
issue["comments"] = page(comment)
m.time.time = lambda: m.instant(run["created_at"]) + 701
denied(auth)
m.time.time = lambda: m.instant(run["created_at"]) + 10
# Missing/old base cannot fall back to a head helper.
os.environ.update(BASE=base, PHASE="before", GITHUB_OUTPUT=str(work/"out"))
path_in_head = work / path.relative_to(root)
path_in_head.parent.mkdir(parents=True)
path_in_head.write_text("open('unexpected','w').close()")
result = subprocess.run(["bash","-ec",pre["run"]],capture_output=True)
assert result.returncode == 0 and not result.stdout and not (work/"unexpected").exists()
assert not (work/"out").exists()

review, rules = map(Path, m.SOURCES)
review.parent.mkdir()
text = "".join("## "+title+"\n" for title in ["Pull request metadata","Pull request body",
    "Changed files","Existing conversation","Linked Issue snapshots","Follow-up Issue snapshots",
    "Pull request diff"]) + "\n--- BEGIN DIFF DATA ---\nDATA| diff --git a/x b/x\n--- END DIFF DATA ---\n"
review.write_text(text.replace("--- BEGIN", "Diff evidence: D2\n--- BEGIN"))
denied(m.snapshot)
review.write_text(text)
rules.write_text("secret_canary\nline2\n")
files, identity = m.snapshot()
transcript = work/"claude-execution-output.json"
def git(*args):
    if args[0] == "diff":
        assert "--no-ext-diff" in args and ".ai-context" in args and ".github" in args
        assert args[5:7] == (base,head)
        return b""
    return {"rev-parse":head.encode(), "merge-base":base.encode(),
            "ls-tree":b"100644 blob oid\t.github/workflows/claude-review.yml\n",
            "cat-file":workflow.encode()}[args[0]]
m.git = git
assert m.local(base,head) == "oid"
def changed(*args):
    if args[0] == "diff":
        raise subprocess.CalledProcessError(1,args)
    return git(*args)
m.git = changed
denied(m.local,base,head)
m.git = git
def execute():
    with contextlib.redirect_stdout(io.StringIO()) as output:
        m.main(source)
    return output.getvalue().strip()
fixed = execute().split("=")[1]
m.ENV.update(PHASE="after", FIXED=fixed, EXECUTION_FILE=str(transcript))
denied(execute)
def event(kind, **fields):
    if kind in ("assistant", "user"):
        fields["parent_tool_use_id"] = None
    return dict(type=kind,session_id="s",**fields)
init = event("system",subtype="init",claude_code_version="2.1.284")
end = event("result",subtype="success",is_error=False,permission_denials=[])
def pair(key, name, start, count):
    lines = files[name]
    content = "".join(lines[start-1:start-1+count])
    use = dict(type="tool_use",id=key,name="Read",input=dict(file_path=name))
    block = dict(type="tool_result",tool_use_id=key,content=content)
    side = dict(type="text",file=dict(filePath=name,startLine=start,numLines=count,
                                      totalLines=len(lines),content=content))
    return (event("assistant",uuid=key,message=dict(id="turn",role="assistant",content=[use])),
            event("user",message=dict(role="user",content=[block]),tool_use_result=side))
a,b = pair("1",str(rules),1,1)
c,d = pair("2",str(rules),2,1)
e,f = pair("3",str(review),1,len(text.splitlines()))
g,h = pair("4",str(rules),1,1)
events = [init,a,c,e,g,d,b,f,h,end]
transcript.write_text(json.dumps(events))
result = execute()
assert result.startswith("UNKNOWN sdk=unverified") and "secret_canary" not in result
assert "base_matched=2" in result and "review_matched=11" in result and "literal=4" in result
assert "unknown=0" in result.split()
def check(sequence, **expected):
    summary = m.measure([init, *sequence], files)
    assert summary.startswith("UNKNOWN sdk=unverified ") and "secret_canary" not in summary
    for key, value in expected.items():
        assert f"{key}={value}" in summary.split(), (key, summary)

check([a,b,end], base_matched=1, unknown=0, cap=0, cap_missing=1, side_match=1, literal=1)
for sequence in ([a,b], [a,b,end,end], [end,a,b], [a,end], [a,b,dict(end,session_id="other")],
                 [a,b,dict(end,is_error=True)], [a,b,dict(end,subtype="error_during_execution")],
                 [a,b,event("result",subtype="success",is_error=False)],
                 [a,b,dict(end,permission_denials=[{}])], [a,b,dict(end,permission_denials=None)],
                 [a,b,dict(end,permission_denials={})], [a,b,dict(end,deferred_tool_use={})],
                 [a,b,dict(end,queued_turn_count=1)], [a,b,dict(end,queued_turn_count=False)]):
    check(sequence, unknown=1)
check([a,b,dict(end,queued_turn_count=0)], unknown=0)
for msg in (a,b):
    missing = msg.copy()
    del missing["parent_tool_use_id"]
    check([missing,b,end] if msg is a else [a,missing,end], base_matched=0)
for flag in (True, False, None, 1, "true"):
    flagged = copy.deepcopy(b)
    flagged["tool_use_result"]["file"]["truncatedByTokenCap"] = flag
    check([a,flagged,end], cap=int(flag is True), cap_missing=0, unknown=int(type(flag) is not bool),
          literal=int(type(flag) is bool))
flagged["tool_use_result"]["file"]["truncatedByTokenCap"] = True
check([a,dict(b,tool_use_result=dict(b["tool_use_result"],truncatedByTokenCap=True)),end], cap=0)
check([c,flagged,end], cap=0, sidecars=0, literal=0, unknown=1)
other = copy.deepcopy(a)
other["message"]["content"][0]["input"]["file_path"] = "secret_canary"
outside = copy.deepcopy(flagged)
outside["tool_use_result"]["file"]["filePath"] = "secret_canary"
check([other,outside,end], reads=1, other_reads=1, cap=0, sidecars=0, literal=0)
check([a,outside,end], cap=0, sidecars=0, unknown=1)
shell = copy.deepcopy(a)
shell["message"]["content"][0].update(name="Bash",input=dict(command="secret_canary"))
check([shell,flagged,end], alternate=1, reads=0, cap=0, literal=0)
for content in ("1: secret_canary", [dict(type="text",text="secret_canary")], None):
    formatted = copy.deepcopy(flagged)
    formatted["message"]["content"][0]["content"] = content
    check([a,formatted,end], cap=1, side_match=1, literal=0, base_matched=0,
          mismatch=int(type(content) is str), unsupported=int(type(content) is not str))
wrong = copy.deepcopy(b)
wrong["tool_use_result"]["file"]["content"] = "wrong"
check([a,wrong,end], side_match=0, mismatch=1, literal=0, base_matched=0)
check([a,dict(b,tool_use_result=None),end], unsupported=1, literal=0)
check([a,dict(b,tool_use_result=dict(type="file_unchanged")),end], unchanged=1, literal=0)
assert "base_matched=1" in m.measure([init,a,b,end],files)
for bad in (dict(b,session_id="other"), dict(b,tool_use_result=dict(type="file_unchanged")),
            dict(b,message=dict(role="user",content=[])), dict(b,replay=True),
            dict(b,source_tool_use_assistant_uuid="other"),event("compaction")):
    assert "base_matched=0" in m.measure([init,a,bad,end],files)
for change in (dict(content="wrong"),dict(is_error=True),dict(tool_use_id="other")):
    bad = copy.deepcopy(b)
    bad["message"]["content"][0].update(change)
    assert "base_matched=0" in m.measure([init,a,bad,end],files)
for raw in (b'{"x":1,"x":2}',b'NaN',b'1e999',b'[] []',b'\xff',b'['*50+b']'*50):
    denied(m.decode,raw)
m.ENV["EXECUTION_FILE"] = str(work/"other")
denied(execute)
m.ENV["EXECUTION_FILE"] = str(transcript)
m.ENV["FIXED"] = "0." + fixed.split(".",1)[1]
denied(execute)
m.ENV["FIXED"] = fixed
issue["state"] = "CLOSED"
denied(execute)
issue["state"] = "OPEN"
comment["id"]="IC3"
denied(execute)
comment["id"]="IC1"
rules.write_text("changed")
denied(execute)
rules.unlink()
rules.symlink_to(review.name)
denied(m.snapshot)
rules.unlink()
os.link(review,rules)
denied(m.snapshot)
rules.unlink()
# Exact byte limits and one-byte overflow. Measure the isolated child, no API.
rules.write_bytes(b"x"*(4*m.MIB-review.stat().st_size))
transcript.unlink()
fixed = m.worker(transcript,"")
transcript.write_bytes(b"["+b" "*(32*m.MIB-2)+b"]")
with transcript.open("ab") as stream:
    stream.write(b" ")
denied(m.read,transcript,32*m.MIB)
raw = json.dumps(events).encode()
transcript.write_bytes(raw+b" "*(32*m.MIB-len(raw)))
start = time.monotonic()
measured = subprocess.check_output(["prlimit","--as=536870912","--core=0",sys.executable,
    "-ISB","-c",source.decode(),str(transcript),fixed],env={},timeout=5)
assert measured.startswith(b"UNKNOWN") and b"secret_canary" not in measured
print("Observer 4+32 MiB (padded JSON): %.3fs, child high water %d KiB" %
      (time.monotonic()-start, resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss))
with rules.open("ab") as stream:
    stream.write(b"x")
denied(m.snapshot)
PY
echo 'Claude Review workflow fixture tests passed.'
