"""#1208. Read-only selector and credential-free execution_file measurement."""
from datetime import datetime
from email.utils import parsedate_to_datetime
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

REPO = "suzukure/nssscdl"
WORKFLOW = ".github/workflows/claude-review.yml"
ACTION = "8ce9314fa9a404564fa7e954cd84f25bcba2b829"
SOURCES = (".ai-context/review.md", ".ai-context/CLAUDE.base.md")
MIB = 1024 ** 2
ENV = os.environ
QUERY = """
query($pr:Int!, $workflow:String!) {
  repository(owner:"suzukure", name:"nssscdl") {
    nameWithOwner
    owner { __typename login ... on User { id } }
    object(expression:$workflow) { __typename oid }
    ref(qualifiedName:"refs/heads/main") { target { oid } }
    issue(number:1210) {
      number state
      comments(first:100) {
        totalCount pageInfo { hasNextPage }
        nodes {
          id body createdAt updatedAt lastEditedAt isMinimized authorAssociation
          author { __typename login ... on User { id } }
        }
      }
    }
    pullRequest(number:$pr) {
      number state isDraft baseRefName baseRefOid headRefName headRefOid
      headRepository { nameWithOwner }
      author { __typename login ... on User { id } }
      labels(first:100) { pageInfo { hasNextPage } nodes { name } }
      closingIssuesReferences(first:2) {
        pageInfo { hasNextPage }
        nodes {
          number state repository { nameWithOwner }
          labels(first:100) { pageInfo { hasNextPage } nodes { name } }
        }
      }
    }
  }
}
"""


def require(ok):
    if not ok:
        raise ValueError()


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def finite(value):
    number = float(value)
    require(math.isfinite(number))
    return number


def decode(data):
    result = json.loads(data.decode("utf8"), object_pairs_hook=unique,
                        parse_constant=finite, parse_float=finite)
    stack = [(result, 0)]
    while stack:
        item, depth = stack.pop()
        require(depth <= 48)
        if isinstance(item, (list, dict)):
            require(len(item) <= 65536)
            if isinstance(item, dict):
                for key in item:
                    key.encode()
                item = item.values()
            stack.extend((child, depth + 1) for child in item)
        elif isinstance(item, str):
            item.encode()
    return result


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path, cap):
    require(path.resolve(strict=True) == path.absolute())
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and info.st_nlink == 1 and 0 < info.st_size <= cap)
        data = stream.read(info.st_size + 1)
        after = path.lstat()
        require(len(data) == info.st_size and (info.st_dev, info.st_ino, info.st_size) == (after.st_dev, after.st_ino, after.st_size)
                and info.st_ctime_ns == after.st_ctime_ns and info.st_mtime_ns == after.st_mtime_ns)
        return data, (info.st_dev, info.st_ino, info.st_ctime_ns, digest(data))


def snapshot():
    files, identities = {}, []
    remaining = 4 * MIB
    for name in SOURCES:
        raw, identity = read(Path(name), remaining)
        remaining -= len(raw)
        identities.append(identity)
        text = raw.decode()
        require("\0" not in text and text.count("\n") <= 100000)
        files[name] = re.findall(r"[^\n]*\n|[^\n]+$", text)
        if name == SOURCES[0]:
            sections = re.findall(r"^## (.*)$", text, re.M)
            expected = ["Pull request metadata", "Pull request body", "Changed files",
                        "Existing conversation", "Linked Issue snapshots",
                        "Follow-up Issue snapshots", "Same-head CI snapshot", "Pull request diff"]
            require(sections == [s for s in expected if s in sections or s not in expected[5:7]])
            require(text.split("\n## Pull request diff\n")[-1].startswith(
                "\n--- BEGIN DIFF DATA ---\nDATA| diff --git ") and text.endswith("--- END DIFF DATA ---\n"))
    return files, digest(json.dumps(identities).encode())


def measure(events, files):
    # Literal, complete source lines only. Never infer a formatter or strip prefixes.
    require(type(events) is list and 0 < len(events) <= 4096)
    stats = dict(reads=0, sidecars=0, cap=0, cap_missing=0, unchanged=0, errors=0, unknown=0,
                 other_reads=0, alternate=0, side_match=0, mismatch=0, unsupported=0,
                 literal=0, strings=0, arrays=0, code_match=0)
    covered = {name: set() for name in files}
    pending, seen, turns = {}, set(), set()
    session = turn = None
    for index, event in enumerate(events):
        try:
            kind = event["type"]
            if index == 0:
                require(kind == "system" and event["subtype"] == "init")
                session = event["session_id"]
                require(type(session) is str and session)
                stats["code_match"] = int(event["claude_code_version"] == "2.1.284")
                continue
            if kind == "result" and index != len(events) - 1:
                stats["unknown"] += 1
                break
            require(session and event["session_id"] == session)
            queued = event.get("queued_turn_count", 0)
            require(type(queued) is int and queued == 0 and "deferred_tool_use" not in event)
            require(not any(event.get(k) for k in ("isReplay", "replay", "supersedes",
                                                   "deferred", "aborted", "permission_denials", "error")))
            if kind == "result":
                require(event["subtype"] == "success"
                        and event["is_error"] is False and event["permission_denials"] == [] and not pending)
                continue
            require(kind in ("assistant", "user") and event["parent_tool_use_id"] is None)
            message = event["message"]
            require(message["role"] == kind and type(message["content"]) is list)
            if kind == "assistant":
                current = message["id"]
                require(type(current) is str and current and (not pending or turn == current))
                if current != turn:
                    require(current not in turns)
                    turns.add(current)
                turn = current
                for block in message["content"]:
                    if block["type"] in ("text", "thinking"):
                        continue
                    require(block["type"] == "tool_use")
                    key, tool = block["id"], block["name"]
                    require(type(key) is str and key and key not in seen)
                    seen.add(key)
                    path = name = None
                    if tool == "Read":
                        path = block["input"]["file_path"]
                        require(type(path) is str and path)
                        stats["reads"] += 1
                        name = next((n for n in files if path in (n, str(Path(n).absolute()))), None)
                        if name is None:
                            stats["other_reads"] += 1
                    else:
                        require(tool in ("Bash", "Glob", "Grep"))
                        stats["alternate"] += 1
                    pending[key] = (name, path, event["uuid"])
                continue
            block, = message["content"]
            require(block["type"] == "tool_result")
            name, path, origin = pending.pop(block["tool_use_id"])
            require(type(origin) is str and origin and event.get("source_tool_use_assistant_uuid", origin) == origin)
            if block.get("is_error") is True:
                stats["errors"] += 1
            require(block.get("is_error", False) is False)
            if name is None:
                continue
            side = event.get("tool_use_result")
            if not isinstance(side, dict) or side.get("type") != "text":
                if isinstance(side, dict) and side.get("type") == "file_unchanged":
                    stats["unchanged"] += 1
                else:
                    stats["unsupported"] += 1
                    stats["unknown"] += 1
                continue
            evidence = side["file"]
            require(evidence["filePath"] == path)
            lines = files[name]
            start, count, total = (evidence[k] for k in ("startLine", "numLines", "totalLines"))
            require(all(type(x) is int and x > 0 for x in (start, count, total))
                    and start + count - 1 <= total == len(lines))
            cap = evidence.get("truncatedByTokenCap", False)
            require(type(cap) is bool and type(evidence["content"]) is str)
            stats["sidecars"] += 1
            stats["cap"] += int(cap)
            stats["cap_missing"] += int("truncatedByTokenCap" not in evidence)
            content = block.get("content")
            stats["strings"] += int(type(content) is str)
            stats["arrays"] += int(type(content) is list)
            exact = (len(evidence["content"]) >= count
                     and evidence["content"] == "".join(lines[start-1:start-1+count]))
            stats["side_match"] += int(exact)
            if type(content) is not str:
                stats["unsupported"] += 1
            elif not exact or content != evidence["content"]:
                stats["mismatch"] += 1
            else:
                stats["literal"] += 1
                covered[name].update(range(start, start+count))
                continue
            stats["unknown"] += 1
        except (ValueError, KeyError, TypeError, AttributeError):
            stats["unknown"] += 1
            pending.clear()
    else:
        stats["unknown"] += int(bool(pending) or not isinstance(events[-1], dict)
                                or events[-1].get("type") != "result")
    for label, name in zip(("review", "base"), SOURCES):
        stats[label + "_lines"] = len(files[name])
        stats[label + "_matched"] = len(covered[name])
    # Neither runtime SDK provenance nor complete event semantics are established.
    return "UNKNOWN sdk=unverified " + " ".join(f"{k}={v}" for k, v in stats.items())


def worker(transcript, expected):
    files, identity = snapshot()
    if not expected:
        require(not os.path.lexists(transcript))
        return identity
    require(identity == expected)
    raw, before = read(transcript, 32 * MIB)
    result = measure(decode(raw), files)
    require(read(transcript, 32 * MIB)[1] == before and snapshot()[1] == identity)
    return result


def instant(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", value))
    return datetime.fromisoformat(value[:-1] + "+00:00").timestamp()


def active(node):
    labels = node["labels"]
    require(node["state"] == "OPEN" and labels["pageInfo"]["hasNextPage"] is False
            and type(labels["nodes"]) is list and all(type(x["name"]) is str and
            x["name"] not in ("human-review-required", "ai-followup-in-progress") for x in labels["nodes"]))


def approval(issue, owner, command, created):
    comments = issue["comments"]
    nodes = comments["nodes"]
    require(issue["number"] == 1210 and issue["state"] == "OPEN"
            and comments["pageInfo"]["hasNextPage"] is False and type(nodes) is list
            and type(comments["totalCount"]) is int and comments["totalCount"] == len(nodes) <= 100
            and all(type(c["id"]) is str and c["id"] and type(c["body"]) is str for c in nodes)
            and len({c["id"] for c in nodes}) == len(nodes))
    # The design comment contains an inline placeholder example. Reject competing
    # command lines, embedded concrete reservations and any later conversation.
    example = ("/ai observe review-once workflow:346485833 number:<N> attempt:1 "
               "pr:<P> base:<B> head:<H>")
    candidate, = [c for c in nodes if re.search(
        r"(?i)/ai\s+observe\b", c["body"].replace("（例 " + example + "）", ""))]
    stamp = instant(candidate["createdAt"])
    require(candidate["body"] == command and candidate["author"] == owner
            and candidate["authorAssociation"] == "OWNER" and candidate["isMinimized"] is False
            and candidate["lastEditedAt"] is None and candidate["updatedAt"] == candidate["createdAt"]
            and stamp < created and all(c is candidate or instant(c["updatedAt"]) < stamp for c in nodes))
    return digest(json.dumps(nodes, sort_keys=True).encode())


def api(path, payload=None):
    conn = http.client.HTTPSConnection("api.github.com", timeout=2)
    try:
        conn.request("POST" if payload else "GET", path, json.dumps(payload) if payload else None,
                     {"Authorization": "Bearer " + ENV["GH_TOKEN"], "User-Agent": "review-once",
                      "Content-Type": "application/json"})
        response = conn.getresponse()
        require(response.status == 200 and
                abs(parsedate_to_datetime(response.getheader("Date")).timestamp()-time.time()) <= 5)
        raw = response.read(MIB + 1)
        require(len(raw) <= MIB)
        return decode(raw)
    finally:
        conn.close()


def positive(value):
    return type(value) is int and value > 0


def authorize(base, head, workflow_oid):
    pr, run, number = (int(ENV[k]) for k in ("PR", "GITHUB_RUN_ID", "GITHUB_RUN_NUMBER"))
    require(ENV["GH_TOKEN"] and min(pr, run, number) > 0 and ENV["GITHUB_REPOSITORY"] == REPO
            and ENV["GITHUB_EVENT_NAME"] == "pull_request" and ENV["GITHUB_RUN_ATTEMPT"] == "1"
            and ENV["GITHUB_ACTOR"] == "suzukure" and ENV["GITHUB_TRIGGERING_ACTOR"] == "suzukure")
    sha = ENV["GITHUB_WORKFLOW_SHA"]
    require(re.fullmatch("[a-f0-9]{40}", sha) and sha == ENV["GITHUB_SHA"]
            and ENV["GITHUB_WORKFLOW_REF"] == f"{REPO}/{WORKFLOW}@refs/pull/{pr}/merge")
    facts = api(f"/repos/{REPO}/actions/runs/{run}")
    created = instant(facts["created_at"])
    require(created <= instant(facts["run_started_at"]) <= time.time()
            and time.time() - created <= 700)
    branch = facts["head_branch"]
    match = re.fullmatch("human/issue-([1-9][0-9]*)-.+", branch)
    require(match and facts["path"] == WORKFLOW and facts["name"] == "Claude Review"
            and facts["event"] == "pull_request" and facts["status"] == "in_progress"
            and facts["head_sha"] == head and facts["repository"]["full_name"] == REPO
            and facts["head_repository"]["full_name"] == REPO)
    for key, value in dict(workflow_id=346485833, run_number=number, id=run, run_attempt=1).items():
        require(positive(facts[key]) and facts[key] == value)
    associations = facts["pull_requests"]
    require(type(associations) is list and len(associations) <= 1)
    if associations:
        relation = associations[0]
        require(positive(relation["number"]) and relation["number"] == pr
                and relation["head"]["sha"] == head and relation["base"]["sha"] == base)
    for actor in (facts["actor"], facts["triggering_actor"]):
        require(actor["login"] == "suzukure" and actor["type"] == "User"
                and positive(actor["id"]) and str(actor["id"]) == ENV["GITHUB_ACTOR_ID"])
    graph = api("/graphql", {"query": QUERY, "variables": {"pr": pr, "workflow": sha + ":" + WORKFLOW}})
    require("errors" not in graph)
    repo = graph["data"]["repository"]
    owner = repo["owner"]
    require(repo["nameWithOwner"] == REPO and owner["login"] == "suzukure"
            and owner["__typename"] == "User" and type(owner["id"]) is str and owner["id"]
            and repo["object"] == {"__typename": "Blob", "oid": workflow_oid}
            and repo["ref"]["target"]["oid"] == base)
    current = repo["pullRequest"]
    active(current)
    require(current["number"] == pr and current["isDraft"] is False and current["author"] == owner
            and current["baseRefName"] == "main" and current["headRepository"]["nameWithOwner"] == REPO
            and current["headRefName"] == branch and current["headRefOid"] == head
            and current["baseRefOid"] == base)
    closing = current["closingIssuesReferences"]
    linked, = closing["nodes"]
    active(linked)
    require(closing["pageInfo"]["hasNextPage"] is False and linked["repository"]["nameWithOwner"] == REPO
            and linked["number"] == int(match[1]) and linked["number"] not in (1208, 1210))
    command = f"/ai observe review-once workflow:346485833 number:{number} attempt:1 pr:{pr} base:{base} head:{head}"
    comments = approval(repo["issue"], owner, command, created)
    require(time.time() - created <= 700)
    return digest(f"{actor['id']}:{run}:{created}:{command}:{comments}:{sha}:{branch}".encode()), int(
        time.monotonic() + 700 - (time.time() - created))


def git(*args):
    return subprocess.check_output(["/usr/bin/git", "--no-replace-objects", *args], env={
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_NO_LAZY_FETCH": "1",
        "GIT_ALLOW_PROTOCOL": "", "GIT_LITERAL_PATHSPECS": "1"})


def local(base, head):
    require(re.fullmatch("[a-f0-9]{40}", head) and git("rev-parse", "HEAD").strip().decode() == head
            and git("merge-base", "--all", base, head).strip().decode() == base and base != head)
    git("diff", "--quiet", "--no-ext-diff", "--no-textconv", "--no-renames", base, head,
        "--", ".github", ".ai-context", ".claude", ".codex", ".mcp.json", "CLAUDE.md", "AGENTS.md")
    entry = git("ls-tree", base, WORKFLOW).decode().strip()
    require(entry.startswith("100644 blob ") and
            git("cat-file", "blob", base + ":" + WORKFLOW).count(
                ("uses: anthropics/claude-code-action@" + ACTION).encode()) == 1)
    return entry.split()[2]


def main(source):
    base, head = ENV["BASE"], ENV["HEAD_SHA"]
    post = ENV["PHASE"] == "after"
    transcript = Path(ENV["RUNNER_TEMP"]) / "claude-execution-output.json"
    require(transcript.is_absolute())
    oid = local(base, head)
    token, deadline = authorize(base, head, oid)
    previous = ""
    if post:
        limit, previous, binding = ENV["FIXED"].split(".")
        require(time.monotonic() <= min(int(limit), deadline))
        require(re.fullmatch("[a-f0-9]{64}", previous) and ENV["EXECUTION_FILE"] == str(transcript)
                and binding == digest((token + limit + previous + digest(source)).encode()))
    result = subprocess.check_output(
        [sys.executable, "-ISB", "-c", source.decode(), str(transcript), previous],
        env={}, stderr=subprocess.DEVNULL, timeout=5).decode().strip()
    if post:
        require(re.fullmatch(r"UNKNOWN sdk=unverified(?: [a-z_]+=\d{1,7}){1,20}", result))
        print(result)
    else:
        require(re.fullmatch("[a-f0-9]{64}", result))
        print(f"fixed={deadline}." + result + "." + digest((token + str(deadline) + result + digest(source)).encode()))


if __name__ == "__main__":
    if len(sys.argv) == 3:
        require(not set(ENV) - {"LC_CTYPE"})
        print(worker(Path(sys.argv[1]), sys.argv[2]))
    else:
        main(SOURCE)
