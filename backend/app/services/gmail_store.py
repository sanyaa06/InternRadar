"""Gmail-specific state stored locally, without OAuth credentials."""
import json
from datetime import timedelta
from threading import Lock

from cryptography.fernet import Fernet, InvalidToken

from app.services.discovery import now
from app.services.gmail_oauth import GmailError, MacKeychain

_KEY_LOCK = Lock()



class GmailStore:
    def __init__(self, store, keychain=None):
        self.store = store
        self.keychain = keychain or MacKeychain(b"gmail-cache-encryption")
        self._cipher = None

    def cipher(self, create=False):
        if self._cipher is None:
            with _KEY_LOCK:
                if self._cipher is not None:
                    return self._cipher
                saved = self.keychain.read()
                if saved is None and create:
                    saved = {"key": Fernet.generate_key().decode()}
                    self.keychain.store(saved)
                if saved is None:
                    raise GmailError("The local Gmail cache key is missing. Clear the cached correspondence before syncing again.")
                try:
                    self._cipher = Fernet(saved["key"].encode())
                except (KeyError, ValueError, AttributeError):
                    raise GmailError("The local Gmail cache key is invalid.") from None
        return self._cipher

    def decode(self, row):
        try:
            return json.loads(self.cipher().decrypt(row[0].encode()))
        except (InvalidToken, ValueError):
            raise GmailError("The local Gmail cache could not be decrypted. Clear it to rebuild from Gmail.") from None

    def state(self):
        with self.store.connect() as db:
            row = db.execute("SELECT data FROM gmail_state WHERE id=1").fetchone()
        return json.loads(row[0]) if row else {}

    def update(self, **changes):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM gmail_state WHERE id=1").fetchone()
            state = (json.loads(row[0]) if row else {}) | changes
            db.execute("INSERT OR REPLACE INTO gmail_state VALUES (1,?)", (json.dumps(state),))
        return state

    def session(self, session):
        opened = now().isoformat()
        with self.store.connect() as db:
            db.execute("DELETE FROM gmail_sessions WHERE opened<?", ((now() - timedelta(days=60)).isoformat(),))
            db.execute("INSERT OR IGNORE INTO gmail_sessions VALUES (?,?,?)",
                       (session["id"], opened, json.dumps(session | {"opened_at": opened})))

    def sessions(self, account):
        with self.store.connect() as db:
            rows = db.execute("SELECT data FROM gmail_sessions ORDER BY opened DESC LIMIT 50")
            return [item for row in rows if (item := json.loads(row[0])).get("account") in {None, account}]

    def get(self, account, message_id):
        with self.store.connect() as db:
            row = db.execute("SELECT data FROM gmail_messages WHERE account=? AND id=?", (account, message_id)).fetchone()
        return self.decode(row) if row else None

    def cached_messages(self, account):
        with self.store.connect() as db:
            rows = db.execute("SELECT data FROM gmail_messages WHERE account=? ORDER BY dated DESC,id LIMIT 1000", (account,))
            return [self.decode(row) for row in rows]

    def messages(self, account, limit=20, offset=0, view="all"):
        roles = {
            "interviews": {"Interview invitation", "Interview rescheduling"},
            "assessments": {"Coding assessment"},
            "rejections": {"Rejection"},
        }
        self.prune(account)
        items = self.cached_messages(account)
        if view in roles:
            items = [item for item in items if item["classification"] in roles[view]]
        elif view == "replies":
            items = [item for item in items if item["substantive"]]
        elif view == "sent":
            items = [item for item in items if item["direction"] == "sent"]
        elif view == "unmatched":
            items = [item for item in items if not item.get("application_id")]
        elif view == "action":
            items = [item for item in items if item["action_required"] and not item.get("reviewed")]
        return {"items": items[offset:offset + limit], "total": len(items)}

    def prune(self, account):
        with self.store.connect() as db:
            db.execute("DELETE FROM gmail_messages WHERE account=? AND dated<?",
                       (account, (now() - timedelta(days=90)).isoformat()))
            db.execute("""DELETE FROM gmail_messages WHERE account=? AND id IN
                (SELECT id FROM gmail_messages WHERE account=? ORDER BY dated DESC,id LIMIT -1 OFFSET 1000)""", (account, account))

    def save(self, account, message):
        encoded = self.cipher(create=True).encrypt(json.dumps(message).encode()).decode()
        with self.store.connect() as db:
            return bool(db.execute("INSERT OR IGNORE INTO gmail_messages VALUES (?,?,?,?,?)",
                                   (account, message["id"], message["thread_id"], message["date"],
                                    encoded)).rowcount)

    def edit(self, account, message_id, changes):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM gmail_messages WHERE account=? AND id=?", (account, message_id)).fetchone()
            if not row:
                return None
            data = self.decode(row) | changes
            encoded = self.cipher().encrypt(json.dumps(data).encode()).decode()
            db.execute("UPDATE gmail_messages SET data=? WHERE account=? AND id=?", (encoded, account, message_id))
            return data

    def associations(self, account):
        associations = {}
        for item in self.cached_messages(account):
            if item.get("association") == "manual":
                associations.setdefault(item["thread_id"], set()).add(item["application_id"])
        return {thread: next(iter(ids)) for thread, ids in associations.items() if len(ids) == 1}

    def linked_threads(self, account):
        return list(dict.fromkeys(item["thread_id"] for item in self.cached_messages(account)
                                  if item.get("association") != "unlinked"))[:40]

    def clear(self, account):
        with self.store.connect() as db:
            db.execute("DELETE FROM gmail_messages WHERE account=?", (account,))
