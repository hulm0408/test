#!/usr/bin/env python3
"""
Fast async Flipkart OTP & Session Engine (JSON-RPC over stdin/stdout).
Uses httpx.AsyncClient with connection pooling & IN residential proxy rotation.
"""

import asyncio
import inspect
import json
import os
import secrets
import string
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Dict, Optional

import httpx

DEFAULT_PROXIES = [
    "http://res-in-sid-qopmefn2:pgw-968e1db878249b7d70e51b0a1b8279758a0a5f6a3c19ac18@gw.proxyrise.com:443",
    "http://res-in-sid-gglctakl:pgw-19087149893126234005cdf77659bd447fde4fcd7714bd30@gw.proxyrise.com:443",
]

FK_HOME = "https://www.flipkart.com/"
FK_API = "https://www.flipkart.com/api"

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
X_UA = f"{UA} FKUA/website/42/website/Desktop"

BASE_HEADERS = {
    "User-Agent": UA,
    "X-User-Agent": X_UA,
    "Origin": "https://www.flipkart.com",
    "Referer": "https://www.flipkart.com/",
    "Accept": "*/*",
    "Accept-Language": "en-IN,en;q=0.9",
}


def load_proxies() -> list[str]:
    raw = os.environ.get("FLIPKART_PROXY_URLS", "").strip()
    if raw:
        items = [p.strip() for p in raw.replace("\n", ",").split(",") if p.strip()]
        if items:
            return items
    return list(DEFAULT_PROXIES)


def norm_phone(raw: str) -> str:
    digits = "".join(ch for ch in str(raw or "") if ch.isdigit())
    if len(digits) == 10 and digits[0] in "6789":
        return digits
    if len(digits) == 12 and digits.startswith("91") and digits[2] in "6789":
        return digits[2:]
    return ""


def gen_password(length: int = 12) -> str:
    alphabet = string.ascii_letters + string.digits + "@#!"
    return (
        secrets.choice(string.ascii_uppercase)
        + secrets.choice(string.ascii_lowercase)
        + secrets.choice(string.digits)
        + secrets.choice("@#!")
        + "".join(secrets.choice(alphabet) for _ in range(max(4, length - 4)))
    )


@dataclass
class PhoneSession:
    phone: str
    proxy: Optional[str]
    client: httpx.AsyncClient
    warmed: bool = False
    state: str = "NOT_FOUND"
    mode: str = "signup"
    request_id: str = ""
    session_data: dict = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)


class FlipkartEngine:
    def __init__(self) -> None:
        self.proxies = load_proxies()
        self._proxy_idx = 0
        self.sessions: Dict[str, PhoneSession] = {}
        self.metrics = {
            "check_mobile": 0,
            "send_otp": 0,
            "verify_otp": 0,
            "export_ok": 0,
            "already_registered": 0,
            "rate_limited_429": 0,
        }

    def _next_proxy(self) -> Optional[str]:
        if not self.proxies:
            return None
        p = self.proxies[self._proxy_idx % len(self.proxies)]
        self._proxy_idx += 1
        return p

    async def _cleanup_stale(self) -> None:
        now = time.time()
        stale = [k for k, s in self.sessions.items() if now - s.updated_at > 300]
        for k in stale:
            sess = self.sessions.pop(k, None)
            if sess:
                try:
                    await sess.client.aclose()
                except Exception:
                    pass

    async def _get_session(self, phone: str) -> PhoneSession:
        await self._cleanup_stale()
        sess = self.sessions.get(phone)
        if sess:
            sess.updated_at = time.time()
            return sess
        proxy = self._next_proxy()
        client_kwargs = {
            "timeout": httpx.Timeout(20.0, connect=12.0),
            "limits": httpx.Limits(max_connections=32, max_keepalive_connections=16),
            "follow_redirects": True,
        }
        if proxy:
            params = inspect.signature(httpx.AsyncClient.__init__).parameters
            if "proxy" in params:
                client_kwargs["proxy"] = proxy
            else:
                client_kwargs["proxies"] = proxy
        client = httpx.AsyncClient(**client_kwargs)
        sess = PhoneSession(phone=phone, proxy=proxy, client=client)
        self.sessions[phone] = sess
        return sess

    async def _ensure_warmed(self, sess: PhoneSession, force: bool = False) -> None:
        if not force and sess.warmed and sess.client.cookies.get("T"):
            return
        r = await sess.client.get(FK_HOME, headers={"User-Agent": UA, "Accept": "text/html,*/*"})
        if r.status_code < 400:
            sess.warmed = True

    async def _post_with_dc_retry(self, sess: PhoneSession, url: str, **kwargs) -> httpx.Response:
        r = await sess.client.post(url, **kwargs)
        if r.status_code == 406:
            await self._ensure_warmed(sess, force=True)
            r = await sess.client.post(url, **kwargs)
        return r

    def _extract_error(self, data: dict, status: int) -> str:
        if not isinstance(data, dict):
            return f"Flipkart HTTP {status}"
        resp = data.get("RESPONSE") or data.get("response") or {}
        if isinstance(resp, dict):
            for k in ("ERROR_MESSAGE", "errorMessage", "message", "error"):
                v = resp.get(k)
                if v:
                    return str(v)[:180]
        for k in ("ERROR_MESSAGE", "errorMessage", "message", "error"):
            v = data.get(k)
            if v:
                return str(v)[:180]
        return f"Flipkart HTTP {status}"

    async def check_mobile(self, raw_phone: str) -> dict:
        phone = norm_phone(raw_phone)
        if not phone:
            return {"ok": False, "registered": None, "isNew": False, "error": "invalid mobile"}
        self.metrics["check_mobile"] += 1
        sess = await self._get_session(phone)
        try:
            await self._ensure_warmed(sess)
            login_id = f"+91{phone}"
            r = await self._post_with_dc_retry(
                sess,
                f"{FK_API}/6/user/signup/status",
                json={"loginId": login_id},
                headers={**BASE_HEADERS, "Content-Type": "application/json"},
            )
            if r.status_code == 429:
                self.metrics["rate_limited_429"] += 1
                return {"ok": False, "registered": None, "status": 429, "error": "rate_limited_429"}
            data = r.json() if r.content else {}
            resp = data.get("RESPONSE") or {}
            details = resp.get("userDetails") or {}
            st = str(details.get(login_id) or details.get(phone) or "").upper()
            if not st:
                return {
                    "ok": False,
                    "registered": None,
                    "status": r.status_code,
                    "error": self._extract_error(data, r.status_code),
                }
            sess.state = st
            is_reg = st == "VERIFIED"
            sess.mode = "login" if is_reg else "signup"
            if is_reg:
                self.metrics["already_registered"] += 1
            return {
                "ok": True,
                "registered": is_reg,
                "isNew": not is_reg,
                "key": st,
                "message": f"Flipkart status: {st}",
            }
        except Exception as e:
            return {"ok": False, "registered": None, "error": str(e)[:180]}

    async def send_otp(self, raw_phone: str, mode: str = "") -> dict:
        phone = norm_phone(raw_phone)
        if not phone:
            return {"ok": False, "reason": "invalid mobile"}
        self.metrics["send_otp"] += 1
        sess = await self._get_session(phone)
        try:
            await self._ensure_warmed(sess)
            login_id = f"+91{phone}"
            use_mode = mode or sess.mode or "signup"

            if use_mode == "login":
                r = await self._post_with_dc_retry(
                    sess,
                    f"{FK_API}/7/user/otp/generate",
                    json={"loginId": login_id},
                    headers={**BASE_HEADERS, "Content-Type": "application/json"},
                )
            else:
                state_val = sess.state if sess.state and sess.state != "VERIFIED" else "NOT_FOUND"
                body = urllib.parse.urlencode({
                    "loginId": login_id,
                    "state": state_val,
                    "churnEmailRequest": "false",
                })
                r = await self._post_with_dc_retry(
                    sess,
                    f"{FK_API}/5/user/otp/generate",
                    content=body,
                    headers={**BASE_HEADERS, "Content-Type": "application/x-www-form-urlencoded"},
                )

            if r.status_code == 429:
                self.metrics["rate_limited_429"] += 1
                return {
                    "ok": False,
                    "status": 429,
                    "retryCooldownMs": 5000,
                    "reason": "Flipkart 429 rate limited",
                }

            data = r.json() if r.content else {}
            resp = data.get("RESPONSE") or {}
            req_id = str(resp.get("requestId") or "").strip()

            if r.status_code >= 400 or not req_id:
                reason = self._extract_error(data, r.status_code)
                already = "already" in reason.lower() and "register" in reason.lower()
                return {
                    "ok": False,
                    "status": r.status_code,
                    "alreadyRegistered": already,
                    "skip": already,
                    "reason": reason,
                }

            sess.request_id = req_id
            sess.mode = use_mode
            return {
                "ok": True,
                "sid": req_id,
                "tid": req_id,
                "requestId": req_id,
                "mode": use_mode,
                "mobile": phone,
            }
        except Exception as e:
            return {"ok": False, "reason": str(e)[:180]}

    async def verify_otp(self, raw_phone: str, otp: str, request_id: str = "", mode: str = "") -> dict:
        phone = norm_phone(raw_phone)
        if not phone:
            return {"ok": False, "reason": "invalid mobile"}
        code = str(otp or "").strip()
        if not code:
            return {"ok": False, "reason": "empty otp"}
        self.metrics["verify_otp"] += 1
        sess = await self._get_session(phone)
        try:
            login_id = f"+91{phone}"
            rid = str(request_id or sess.request_id or "").strip()
            use_mode = mode or sess.mode or "signup"

            if use_mode == "login":
                r = await sess.client.post(
                    f"{FK_API}/1/user/login/otp",
                    json={"otp": code, "requestId": rid, "userId": login_id},
                    headers={**BASE_HEADERS, "Content-Type": "application/json"},
                )
                data = r.json() if r.content else {}
                if r.status_code >= 400 or (data.get("RESPONSE") or {}).get("ERROR_MESSAGE"):
                    reason = self._extract_error(data, r.status_code)
                    return {
                        "ok": False,
                        "status": r.status_code,
                        "otpRejected": any(w in reason.lower() for w in ("otp", "invalid", "expire", "incorrect")),
                        "reason": reason,
                    }
                if isinstance(data.get("SESSION"), dict):
                    sess.session_data = data.get("SESSION") or {}
                return {"ok": True, "data": data}

            # Signup flow: 5/user/otp/verify -> 4/user/signUp
            r1 = await sess.client.post(
                f"{FK_API}/5/user/otp/verify",
                json={"otp": code, "otpRequestId": rid, "loginId": login_id},
                headers={**BASE_HEADERS, "Content-Type": "application/json"},
            )
            d1 = r1.json() if r1.content else {}
            if r1.status_code >= 400 or (d1.get("RESPONSE") or {}).get("ERROR_MESSAGE"):
                reason = self._extract_error(d1, r1.status_code)
                return {
                    "ok": False,
                    "status": r1.status_code,
                    "otpRejected": any(w in reason.lower() for w in ("otp", "invalid", "expire", "incorrect")),
                    "reason": reason,
                }

            pwd = gen_password()
            r2 = await sess.client.post(
                f"{FK_API}/4/user/signUp",
                json={"loginId": login_id, "password": pwd, "otp": code, "otpRequestId": rid},
                headers={**BASE_HEADERS, "Content-Type": "application/json"},
            )
            d2 = r2.json() if r2.content else {}
            if r2.status_code >= 400 or (d2.get("RESPONSE") or {}).get("ERROR_MESSAGE"):
                reason = self._extract_error(d2, r2.status_code)
                return {"ok": False, "status": r2.status_code, "reason": reason}

            if isinstance(d2.get("SESSION"), dict):
                sess.session_data = d2.get("SESSION") or {}
            elif isinstance(d1.get("SESSION"), dict):
                sess.session_data = d1.get("SESSION") or {}
            return {"ok": True, "data": d2}
        except Exception as e:
            return {"ok": False, "reason": str(e)[:180]}

    async def export_account(self, raw_phone: str) -> dict:
        phone = norm_phone(raw_phone)
        if not phone:
            return {"ok": False, "reason": "invalid mobile"}
        sess = self.sessions.pop(phone, None)
        cookie_map = {}
        sdata = {}
        if sess:
            sdata = sess.session_data if isinstance(sess.session_data, dict) else {}
            try:
                for k, v in sess.client.cookies.items():
                    cookie_map[str(k)] = str(v)
            finally:
                try:
                    await sess.client.aclose()
                except Exception:
                    pass

        at = str(sdata.get("at") or cookie_map.get("at") or cookie_map.get("T") or "").strip()
        rt = str(sdata.get("rt") or "").strip()
        sn = str(sdata.get("sn") or cookie_map.get("SN") or "").strip()
        secure_token = str(sdata.get("secureToken") or "").strip()
        account_id = str(sdata.get("accountId") or "").strip()
        first_name = str(sdata.get("firstName") or "").strip()
        last_name = str(sdata.get("lastName") or "").strip()
        full_name = f"{first_name} {last_name}".strip() or f"Flipkart {phone}"
        tid = str(cookie_map.get("T") or "").strip()

        if at or cookie_map:
            self.metrics["export_ok"] += 1

        return {
            "ok": True,
            "fallback": not bool(at or cookie_map),
            "exportObj": {
                "provider": "flipkart",
                "mobile": phone,
                "name": full_name,
                "at": at,
                "rt": rt,
                "sn": sn,
                "secureToken": secure_token,
                "accountId": account_id,
                "token": at,
                "sid": sn,
                "tid": tid,
                "customerId": account_id,
            },
        }


async def main() -> None:
    engine = FlipkartEngine()
    loop = asyncio.get_running_loop()

    async def handle_line(line: str) -> None:
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            cmd = msg.get("cmd")
            if cmd == "ping":
                res = {"ok": True, "proxies": len(engine.proxies)}
            elif cmd == "check_mobile":
                res = await engine.check_mobile(msg.get("mobile", ""))
            elif cmd == "send_otp":
                res = await engine.send_otp(msg.get("mobile", ""), mode=msg.get("mode", ""))
            elif cmd == "verify_otp":
                res = await engine.verify_otp(
                    msg.get("mobile", ""),
                    msg.get("otp", ""),
                    request_id=msg.get("requestId", ""),
                    mode=msg.get("mode", ""),
                )
            elif cmd == "export_account":
                res = await engine.export_account(msg.get("mobile", ""))
            elif cmd == "stats":
                res = {"ok": True, "metrics": engine.metrics, "proxies": len(engine.proxies)}
            else:
                res = {"ok": False, "error": f"unknown cmd: {cmd}"}
        except Exception as e:
            err_msg = str(e)[:200] or "Flipkart engine error"
            res = {"ok": False, "error": err_msg, "reason": err_msg}

        out = json.dumps({"id": req_id, "result": res}, ensure_ascii=False) + "\n"
        sys.stdout.write(out)
        sys.stdout.flush()

    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        asyncio.create_task(handle_line(line))


if __name__ == "__main__":
    asyncio.run(main())
