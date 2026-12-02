"""SQLite review history, scoped per demo session.

Approved versions are immutable: triggers reject any UPDATE or DELETE of
an approved row. A reversal is a new version; nothing is erased.
"""
from __future__ import annotations

import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

SCHEMA = """
CREATE TABLE IF NOT EXISTS reviews (
    version_id      TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    loan_id         TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    kind            TEXT NOT NULL,              -- baseline | review | reversal
    status          TEXT NOT NULL,              -- draft | approved
    period          TEXT NOT NULL,
    parent_version  TEXT,
    packet_hash     TEXT NOT NULL,
    policy_versions TEXT NOT NULL,
    content_json    TEXT NOT NULL,
    output_md       TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    approved_at     TEXT,
    reviewer_alias  TEXT,
    reason          TEXT,
    UNIQUE (session_id, loan_id, kind, parent_version, packet_hash, policy_versions)
);
CREATE TABLE IF NOT EXISTS heads (
    session_id TEXT NOT NULL, loan_id TEXT NOT NULL, version_id TEXT NOT NULL,
    PRIMARY KEY (session_id, loan_id)
);
CREATE TABLE IF NOT EXISTS exception_actions (
    version_id TEXT NOT NULL, exc_id TEXT NOT NULL, acknowledged INTEGER NOT NULL,
    follow_up TEXT NOT NULL, analyst TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (version_id, exc_id)
);
CREATE TABLE IF NOT EXISTS liquidity_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, scenario TEXT NOT NULL,
    action TEXT NOT NULL, shortfall TEXT NOT NULL, quote TEXT NOT NULL, note TEXT NOT NULL,
    reviewer TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS reviews_approved_no_update BEFORE UPDATE ON reviews
WHEN OLD.status = 'approved'
BEGIN SELECT RAISE(ABORT, 'approved versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS actions_frozen_update BEFORE UPDATE ON exception_actions
WHEN (SELECT status FROM reviews WHERE version_id = OLD.version_id) = 'approved'
BEGIN SELECT RAISE(ABORT, 'actions on an approved version are immutable'); END;
CREATE TRIGGER IF NOT EXISTS actions_frozen_delete BEFORE DELETE ON exception_actions
WHEN (SELECT status FROM reviews WHERE version_id = OLD.version_id) = 'approved'
BEGIN SELECT RAISE(ABORT, 'actions on an approved version are immutable'); END;
CREATE TRIGGER IF NOT EXISTS actions_frozen_insert BEFORE INSERT ON exception_actions
WHEN (SELECT status FROM reviews WHERE version_id = NEW.version_id) = 'approved'
BEGIN SELECT RAISE(ABORT, 'actions on an approved version are immutable'); END;
CREATE TABLE IF NOT EXISTS lease_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, packet_hash TEXT NOT NULL,
    field TEXT NOT NULL, action TEXT NOT NULL, reviewer TEXT NOT NULL, value TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '', proposed TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS lease_decisions_no_update BEFORE UPDATE ON lease_decisions
BEGIN SELECT RAISE(ABORT, 'lease decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS lease_decisions_no_delete BEFORE DELETE ON lease_decisions
BEGIN SELECT RAISE(ABORT, 'lease decisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviews_approved_no_delete BEFORE DELETE ON reviews
WHEN OLD.status = 'approved'
BEGIN SELECT RAISE(ABORT, 'approved versions cannot be deleted'); END;
"""


class ApprovalBlocked(Exception):
    """Approval refused: blocking errors or unrecorded exception actions."""


class StaleParent(Exception):
    """The draft's parent is no longer the current approved version."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


MAX_DB_BYTES = 50 * 1024 * 1024


def rotate_if_large(path: str | Path, limit: int = MAX_DB_BYTES) -> bool:
    """Retention for a public instance: demo sessions are disposable, so a
    database past the size limit is discarded at startup. Returns True if it was."""
    p = Path(path)
    try:
        if p.exists() and p.stat().st_size > limit:
            p.unlink()
            return True
    except OSError:
        pass
    return False


def default_db_path() -> Path:
    return Path(os.environ.get("STUDIO_DB", Path(__file__).resolve().parent.parent / "data" / "studio.db"))


class Store:
    def __init__(self, path: str | Path | None = None):
        self.path = str(path or default_db_path())
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with self._conn() as c:
            c.executescript(SCHEMA)

    @contextmanager
    def _conn(self):
        c = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        c.row_factory = sqlite3.Row
        try:
            yield c
        finally:
            c.close()

    @contextmanager
    def _tx(self):
        with self._conn() as c:
            c.execute("BEGIN IMMEDIATE")
            try:
                yield c
                c.execute("COMMIT")
            except BaseException:
                c.execute("ROLLBACK")
                raise

    # ------------------------------------------------------------ versions

    @staticmethod
    def _row(r: sqlite3.Row | None) -> dict | None:
        if r is None:
            return None
        d = dict(r)
        d["content"] = json.loads(d.pop("content_json"))
        d["policy_versions"] = json.loads(d["policy_versions"])
        d["label"] = f"v{d['seq']} {d['period']} {d['kind']} ({d['status']})"
        return d

    def get(self, version_id: str) -> dict | None:
        with self._conn() as c:
            return self._row(c.execute("SELECT * FROM reviews WHERE version_id=?", (version_id,)).fetchone())

    def list_versions(self, session_id: str, loan_id: str) -> list[dict]:
        with self._conn() as c:
            rows = c.execute("SELECT * FROM reviews WHERE session_id=? AND loan_id=? ORDER BY seq",
                             (session_id, loan_id)).fetchall()
        return [self._row(r) for r in rows]

    def head(self, session_id: str, loan_id: str) -> str | None:
        with self._conn() as c:
            r = c.execute("SELECT version_id FROM heads WHERE session_id=? AND loan_id=?",
                          (session_id, loan_id)).fetchone()
        return r["version_id"] if r else None

    def _insert(self, c, session_id, loan_id, kind, status, period, parent, packet_hash, policies,
                content, output_md, **approval) -> str:
        seq = c.execute("SELECT COALESCE(MAX(seq),0)+1 FROM reviews WHERE session_id=? AND loan_id=?",
                        (session_id, loan_id)).fetchone()[0]
        vid = uuid.uuid4().hex[:12]
        c.execute(
            "INSERT INTO reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (vid, session_id, loan_id, seq, kind, status, period, parent, packet_hash,
             json.dumps(policies, sort_keys=True), json.dumps(content, sort_keys=True), output_md, now(),
             approval.get("approved_at"), approval.get("reviewer_alias"), approval.get("reason")))
        return vid

    def import_baseline(self, session_id: str, baseline: dict, output_md: str) -> tuple[dict, bool]:
        """Store the approved prior review. Importing the same document again
        returns the existing version and changes nothing. Returns (version, created)."""
        loan = baseline["loan_id"]
        with self._tx() as c:
            r = c.execute("SELECT version_id FROM reviews WHERE session_id=? AND loan_id=? AND kind='baseline' "
                          "AND packet_hash=?", (session_id, loan, baseline["source_digest"])).fetchone()
            if r:
                return self.get(r["version_id"]), False
            if c.execute("SELECT 1 FROM heads WHERE session_id=? AND loan_id=?", (session_id, loan)).fetchone():
                raise ApprovalBlocked("This loan already has review history. A different baseline cannot replace it.")
            vid = self._insert(c, session_id, loan, "baseline", "approved", baseline["period"], None,
                               baseline["source_digest"], {"imported": "as-approved"}, baseline, output_md,
                               approved_at=baseline.get("approved_on"),
                               reviewer_alias=baseline.get("approved_by"),
                               reason="Imported approved prior review")
            c.execute("INSERT INTO heads VALUES (?,?,?)", (session_id, loan, vid))
        return self.get(vid), True

    def get_or_create_draft(self, session_id: str, loan_id: str, parent_version: str, content: dict,
                            output_md: str) -> tuple[dict, bool]:
        """Same packet, policy versions and parent reuse the existing draft. Returns (version, created)."""
        pol = json.dumps(content["policy_versions"], sort_keys=True)
        with self._tx() as c:
            r = c.execute(
                "SELECT version_id FROM reviews WHERE session_id=? AND loan_id=? AND kind='review' "
                "AND parent_version=? AND packet_hash=? AND policy_versions=?",
                (session_id, loan_id, parent_version, content["packet_hash"], pol)).fetchone()
            if r:
                return self.get(r["version_id"]), False
            vid = self._insert(c, session_id, loan_id, "review", "draft", content["period"], parent_version,
                               content["packet_hash"], content["policy_versions"], content, output_md)
        return self.get(vid), True

    # ---------------------------------------------------- exception actions

    @staticmethod
    def _owned(r, version_id: str, session_id: str | None):
        """A version is only reachable from the session that created it."""
        if r is None or (session_id is not None and r["session_id"] != session_id):
            raise KeyError(version_id)
        return r

    def record_exception_action(self, version_id: str, exc_id: str, acknowledged: bool,
                                follow_up: str, analyst: str, session_id: str | None = None) -> None:
        with self._tx() as c:
            r = self._owned(c.execute("SELECT * FROM reviews WHERE version_id=?", (version_id,)).fetchone(),
                            version_id, session_id)
            if r["status"] != "draft":
                raise ApprovalBlocked("Actions can only be recorded on a draft. Create a new version instead.")
            if exc_id not in {e["exc_id"] for e in json.loads(r["content_json"])["exceptions"]}:
                raise ValueError(f"Unknown exception {exc_id}.")
            c.execute("INSERT OR REPLACE INTO exception_actions VALUES (?,?,?,?,?,?)",
                      (version_id, exc_id, int(acknowledged), follow_up.strip(), analyst.strip(), now()))

    def exception_actions(self, version_id: str) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute(
                "SELECT * FROM exception_actions WHERE version_id=? ORDER BY exc_id", (version_id,))]

    # ------------------------------------------------------------- approval

    def approve(self, version_id: str, reviewer_alias: str, reason: str,
                render: Callable[[dict, list[dict], dict], str] | None = None,
                session_id: str | None = None) -> dict:
        """Approve a draft in one transaction. Repeating the call returns the
        approved version unchanged. A draft whose parent is no longer the head
        is rejected."""
        if not reviewer_alias.strip() or not reason.strip():
            raise ApprovalBlocked("Reviewer alias and reason are required.")
        with self._tx() as c:
            r = self._owned(c.execute("SELECT * FROM reviews WHERE version_id=?", (version_id,)).fetchone(),
                            version_id, session_id)
            if r["status"] == "approved":
                return self._row(r)                                   # idempotent
            content = json.loads(r["content_json"])
            if content.get("blocking_errors"):
                raise ApprovalBlocked("Blocking source-validation errors preclude approval: "
                                      + " | ".join(content["blocking_errors"]))
            actions = [dict(a) for a in c.execute(
                "SELECT * FROM exception_actions WHERE version_id=?", (version_id,))]
            done = {a["exc_id"] for a in actions if a["acknowledged"] and a["follow_up"]}
            missing = [e["label"] for e in content["exceptions"] if e["exc_id"] not in done]
            if missing:
                raise ApprovalBlocked("Record an acknowledgment and follow-up for: " + "; ".join(missing))
            head = c.execute("SELECT version_id FROM heads WHERE session_id=? AND loan_id=?",
                             (r["session_id"], r["loan_id"])).fetchone()
            if head is None or head["version_id"] != r["parent_version"]:
                raise StaleParent("This draft was built on a version that is no longer current. "
                                  "Rebuild the draft on the current approved version.")
            ts = now()
            meta = {"version_id": version_id, "parent_version": r["parent_version"], "status": "approved",
                    "reviewer_alias": reviewer_alias.strip(), "approved_at": ts, "reason": reason.strip(),
                    "label": f"v{r['seq']}"}
            md = render(content, actions, meta) if render else r["output_md"]
            c.execute("UPDATE reviews SET status='approved', approved_at=?, reviewer_alias=?, reason=?, "
                      "output_md=? WHERE version_id=?", (ts, meta["reviewer_alias"], meta["reason"], md, version_id))
            c.execute("UPDATE heads SET version_id=? WHERE session_id=? AND loan_id=?",
                      (version_id, r["session_id"], r["loan_id"]))
        return self.get(version_id)

    def reverse(self, version_id: str, reviewer_alias: str, reason: str,
                session_id: str | None = None) -> dict:
        """Reverse an approval by adding a new version. The reversed version stays as it was."""
        if not reviewer_alias.strip() or not reason.strip():
            raise ApprovalBlocked("Reviewer alias and reason are required.")
        with self._tx() as c:
            r = self._owned(c.execute("SELECT * FROM reviews WHERE version_id=?", (version_id,)).fetchone(),
                            version_id, session_id)
            if r["status"] != "approved" or r["kind"] != "review":
                raise ApprovalBlocked("Only an approved review can be reversed.")
            head = c.execute("SELECT version_id FROM heads WHERE session_id=? AND loan_id=?",
                             (r["session_id"], r["loan_id"])).fetchone()
            if head["version_id"] != version_id:
                raise StaleParent("Only the current approved version can be reversed.")
            ts = now()
            content = {"kind": "reversal", "reverses": version_id, "restores_effective": r["parent_version"],
                       "period": r["period"], "packet_hash": r["packet_hash"],
                       "policy_versions": json.loads(r["policy_versions"])}
            md = (f"# Reversal of approval, {r['period']}\n\nReverses version {version_id}. "
                  f"Effective approved review returns to {r['parent_version']}.\n\n"
                  f"Recorded by {reviewer_alias.strip()} at {ts}. Reason: {reason.strip()}\n\n"
                  "The reversed version is preserved unchanged.")
            vid = self._insert(c, r["session_id"], r["loan_id"], "reversal", "approved", r["period"], version_id,
                               r["packet_hash"], content["policy_versions"], content, md,
                               approved_at=ts, reviewer_alias=reviewer_alias.strip(), reason=reason.strip())
            c.execute("UPDATE heads SET version_id=? WHERE session_id=? AND loan_id=?",
                      (vid, r["session_id"], r["loan_id"]))
        return self.get(vid)

    # ---------------------------------------------------- liquidity actions

    def record_liquidity_action(self, session_id: str, scenario: str, action: str, shortfall: str,
                                quote: str, note: str, reviewer: str) -> None:
        with self._tx() as c:
            c.execute("INSERT INTO liquidity_actions (session_id, scenario, action, shortfall, quote, note, "
                      "reviewer, created_at) VALUES (?,?,?,?,?,?,?,?)",
                      (session_id, scenario, action, shortfall, quote, note.strip(), reviewer.strip(), now()))

    # ------------------------------------------------------ lease decisions

    def record_lease_decision(self, session_id: str, packet_hash: str, decision: dict, proposed: str) -> None:
        """Append one analyst action on a lease term. Rows are never changed or removed:
        a later decision supersedes an earlier one and both stay on record."""
        with self._tx() as c:
            c.execute("INSERT INTO lease_decisions (session_id, packet_hash, field, action, reviewer, value, "
                      "reason, proposed, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                      (session_id, packet_hash, str(decision["field"]), str(decision["action"]),
                       str(decision["reviewer"]).strip(), str(decision.get("value", "")),
                       str(decision.get("reason", "")).strip(), proposed, now()))

    def lease_decisions(self, session_id: str, packet_hash: str) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute(
                "SELECT * FROM lease_decisions WHERE session_id=? AND packet_hash=? ORDER BY id",
                (session_id, packet_hash))]

    def liquidity_actions(self, session_id: str, scenario: str) -> list[dict]:
        with self._conn() as c:
            return [dict(r) for r in c.execute(
                "SELECT * FROM liquidity_actions WHERE session_id=? AND scenario=? ORDER BY id",
                (session_id, scenario))]
