"""Google loopback authorization for the local backend; refresh credentials use macOS Keychain."""
import asyncio
import base64
import ctypes as c
import hashlib
import json
import os
import re
import secrets
import sys
import time
from urllib.parse import urlencode

import httpx

GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
REDIRECT_URI = "http://127.0.0.1:8000/api/v1/gmail/oauth/callback"
TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
PROFILE_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/profile"


class GmailError(Exception):
    def __init__(self, message, status=409, retry=0):
        super().__init__(message)
        self.status = status
        self.retry = retry


class MacKeychain:
    service = b"org.internradar.gmail.readonly"
    account = b"local-oauth"

    def __init__(self, account=None):
        self.account = account or type(self).account

    missing = -25300

    def libraries(self):
        if sys.platform != "darwin":
            raise GmailError("Gmail authorization requires macOS Keychain in this build.")
        security = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
        core = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        ptr = c.c_void_p
        size = c.c_uint32
        data = c.c_char_p
        security.SecKeychainFindGenericPassword.argtypes = [ptr, size, data, size, data, c.POINTER(size), c.POINTER(ptr), c.POINTER(ptr)]
        security.SecKeychainAddGenericPassword.argtypes = [ptr, size, data, size, data, size, data, c.POINTER(ptr)]
        security.SecKeychainItemModifyAttributesAndData.argtypes = [ptr, ptr, size, data]
        security.SecKeychainItemFreeContent.argtypes = [ptr, ptr]
        security.SecKeychainItemDelete.argtypes = [ptr]
        core.CFRelease.argtypes = [ptr]
        core.CFRelease.restype = None
        return security, core

    def find(self, security, length=None, password=None):
        item = c.c_void_p()
        code = security.SecKeychainFindGenericPassword(None, len(self.service), self.service,
            len(self.account), self.account, length, password, c.byref(item))
        if code not in (0, self.missing):
            raise GmailError("Unlock the macOS login Keychain or grant InternRadar access.")
        return item if code == 0 else None

    def read(self):
        security, core = self.libraries()
        size, pointer = c.c_uint32(), c.c_void_p()
        item = self.find(security, c.byref(size), c.byref(pointer))
        if item is None:
            return None
        try:
            return json.loads(c.string_at(pointer, size.value))
        except (TypeError, ValueError, UnicodeError):
            raise GmailError("The Gmail Keychain item is invalid. Disconnect and reconnect.") from None
        finally:
            if pointer:
                security.SecKeychainItemFreeContent(None, pointer)
            core.CFRelease(item)

    def store(self, value):
        security, core = self.libraries()
        item = self.find(security)
        encoded = json.dumps(value).encode()
        if item is None:
            code = security.SecKeychainAddGenericPassword(None, len(self.service), self.service, len(self.account),
                                                         self.account, len(encoded), encoded, None)
        else:
            try:
                code = security.SecKeychainItemModifyAttributesAndData(item, None, len(encoded), encoded)
            finally:
                core.CFRelease(item)
        if code:
            raise GmailError("Unable to save Gmail authorization in macOS Keychain.")

    def clear(self):
        security, core = self.libraries()
        item = self.find(security)
        if item is not None:
            try:
                code = security.SecKeychainItemDelete(item)
            finally:
                core.CFRelease(item)
            if code:
                raise GmailError("Unable to remove authorization from macOS Keychain.")


class GmailOAuth:
    def __init__(self, keychain=None, transport=None):
        self.keychain = keychain or MacKeychain()
        self.transport = transport
        self.pending = None
        self.cached = None
        self.lock = asyncio.Lock()

    @staticmethod
    def configured():
        return bool(os.getenv("GMAIL_CLIENT_ID") and os.getenv("GMAIL_CLIENT_SECRET")
                    and re.fullmatch(r"[a-p]{32}", os.getenv("GMAIL_EXTENSION_ID", "")))

    @staticmethod
    def client():
        if not GmailOAuth.configured():
            raise GmailError("Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_EXTENSION_ID in backend/.env, then restart.")
        return {"client_id": os.environ["GMAIL_CLIENT_ID"], "client_secret": os.environ["GMAIL_CLIENT_SECRET"]}

    def begin(self):
        client = self.client()
        if isinstance(self.keychain, MacKeychain) and sys.platform != "darwin":
            raise GmailError("Gmail authorization requires macOS Keychain in this build.")
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        self.pending = (state, verifier, time.monotonic() + 600)
        return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode({
            "client_id": client["client_id"], "response_type": "code", "redirect_uri": REDIRECT_URI,
            "scope": GMAIL_SCOPE, "access_type": "offline", "prompt": "select_account consent",
            "state": state, "code_challenge": challenge, "code_challenge_method": "S256",
        })

    async def http(self, method, url, **options):
        try:
            async with httpx.AsyncClient(timeout=12, transport=self.transport, trust_env=False, follow_redirects=False) as client:
                response = await client.request(method, url, **options)
        except httpx.HTTPError:
            raise GmailError("Google could not be reached. Try again later.", 503) from None
        if response.status_code in (429, 503):
            wait = response.headers.get("Retry-After", "")
            raise GmailError("Google temporarily limited Gmail access. Try again later.", 429,
                             min(3600, int(wait)) if wait.isdigit() and len(wait) < 6 else 60)
        return response

    async def token_request(self, payload):
        response = await self.http("POST", TOKEN_ENDPOINT, data=self.client() | payload)
        if response.status_code in (400, 401):
            raise GmailError("Google authorization expired or was rejected. Disconnect and reconnect Gmail.", 401)
        if not response.is_success:
            raise GmailError("Google could not authorize Gmail. Check the OAuth client and consent screen.", 503)
        token = response.json()
        if not token.get("access_token") or (token.get("scope") and set(token["scope"].split()) != {GMAIL_SCOPE}):
            raise GmailError("Google did not grant the required Gmail read-only permission.")
        return token

    def remember(self, token, account):
        self.cached = (token["access_token"], account, time.monotonic() + max(0, int(token.get("expires_in", 3600)) - 60))

    async def finish(self, state, code, error=None):
        if (not self.pending or not state or self.pending[2] < time.monotonic()
                or not secrets.compare_digest(state, self.pending[0])):
            raise GmailError("Authorization state expired or does not match. Start Connect Gmail again.", 400)
        verifier = self.pending[1]
        self.pending = None
        if error or not code:
            raise GmailError("Gmail permission was declined. Start Connect Gmail again if you want to authorize.", 400)
        async with self.lock:
            token = await self.token_request({"grant_type": "authorization_code", "code": code,
                                              "redirect_uri": REDIRECT_URI, "code_verifier": verifier})
            if not token.get("refresh_token"):
                raise GmailError("Google did not return offline authorization. Remove the old app grant and reconnect.")
            profile = await self.http("GET", PROFILE_ENDPOINT, headers={"Authorization": "Bearer " + token["access_token"]})
            if not profile.is_success or not profile.json().get("emailAddress"):
                raise GmailError("Could not verify the selected Gmail account.")
            account = profile.json()["emailAddress"].casefold()
            await asyncio.to_thread(self.keychain.store, {"account": account, "refresh_token": token["refresh_token"]})
            self.remember(token, account)
            return account

    async def access(self, refresh=False):
        async with self.lock:
            if not refresh and self.cached and self.cached[2] > time.monotonic():
                return self.cached[:2]
            saved = await asyncio.to_thread(self.keychain.read)
            if not saved:
                raise GmailError("Connect Gmail first.", 401)
            token = await self.token_request({"grant_type": "refresh_token", "refresh_token": saved["refresh_token"]})
            if token.get("refresh_token") and token["refresh_token"] != saved["refresh_token"]:
                await asyncio.to_thread(self.keychain.store, saved | {"refresh_token": token["refresh_token"]})
            self.remember(token, saved["account"])
            return self.cached[:2]

    async def disconnect(self):
        async with self.lock:
            self.pending = self.cached = None
            if isinstance(self.keychain, MacKeychain) and sys.platform != "darwin":
                return True
            saved = await asyncio.to_thread(self.keychain.read)
            await asyncio.to_thread(self.keychain.clear)
            if not saved:
                return True
            try:
                response = await self.http("POST", "https://oauth2.googleapis.com/revoke", data={"token": saved["refresh_token"]})
                return response.is_success
            except GmailError:
                return False
