#!/usr/bin/env python3
"""
Standalone HoYo promo auto-redeemer.

What it does:
- Parses promo codes from Crimson Witch for Genshin / HSR / ZZZ
- Resolves the game role from your cookies
- Tries to redeem every discovered code for every enabled account/game

How to use:
1. pip install requests
2. Fill ACCOUNTS below with your cookie string(s)
3. Run: python scripts/standalone_crimsonwitch_auto_redeem.py
"""

from __future__ import annotations

import json
import re
import sys
import time
import uuid
from dataclasses import dataclass
from html import unescape
from typing import Any

import requests


USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/147.0.0.0 Safari/537.36"
)
SDK_VERSION = "2.51.0"
LANG = "ru"
LANG_RPC = "ru-ru"
REQUEST_TIMEOUT = 20
CRIMSONWITCH_FETCH_DELAY_SECONDS = 1.0


ACCOUNTS = [
    {
        "account_name": "Example main",
        "token": "ltoken_v2=...; ltuid_v2=...;",
        "games": ["genshin", "hsr", "zzz"],
        "server": "Europe",
    },
]


@dataclass(frozen=True)
class GameConfig:
    key: str
    label: str
    slug: str
    game_biz: str
    referer_origin: str
    referer_page: str
    verify_url: str
    role_regions: list[dict[str, str]]
    redeem_url: str
    signgame: str = ""


GAME_CONFIGS: dict[str, GameConfig] = {
    "genshin": GameConfig(
        key="genshin",
        label="Genshin Impact",
        slug="Genshin_Impact",
        game_biz="hk4e_global",
        referer_origin="https://genshin.hoyoverse.com/",
        referer_page="https://genshin.hoyoverse.com/en/gift",
        verify_url="https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken",
        role_regions=[
            {"region": "os_euro", "server": "Europe"},
            {"region": "os_usa", "server": "America"},
            {"region": "os_asia", "server": "Asia"},
            {"region": "os_cht", "server": "TW, HK, MO"},
        ],
        redeem_url="https://public-operation-hk4e.hoyoverse.com/common/apicdkey/api/webExchangeCdkey",
    ),
    "hsr": GameConfig(
        key="hsr",
        label="Honkai: Star Rail",
        slug="Honkai_Star_Rail",
        game_biz="hkrpg_global",
        referer_origin="https://hsr.hoyoverse.com/",
        referer_page="https://hsr.hoyoverse.com/gift",
        verify_url="https://passport-api-eu.hoyoverse.com/account/ma-passport/token/verifyCookieToken",
        role_regions=[
            {"region": "prod_official_eur", "server": "Europe"},
        ],
        redeem_url="https://public-operation-hkrpg.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk",
    ),
    "zzz": GameConfig(
        key="zzz",
        label="Zenless Zone Zero",
        slug="Zenless_Zone_Zero",
        game_biz="nap_global",
        referer_origin="https://zenless.hoyoverse.com/",
        referer_page="https://zenless.hoyoverse.com/redemption",
        verify_url="https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken",
        role_regions=[
            {"region": "prod_gf_eu", "server": "Europe"},
        ],
        redeem_url="https://public-operation-nap.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk",
        signgame="zzz",
    ),
}


def normalize_text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def build_session(cookie_header: str) -> requests.Session:
    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
            "Cookie": cookie_header.strip(),
        }
    )
    session.trust_env = False
    return session


def build_modern_verify_headers(config: GameConfig) -> dict[str, str]:
    return {
        "x-rpc-device_os": "Windows 10 64-bit",
        "x-rpc-domain_redirect": "true",
        "x-rpc-app_id": "dny1be34nvnk",
        "x-rpc-device_id": str(uuid.uuid4()),
        "x-rpc-aigis_v4": "true",
        "x-rpc-lifecycle_id": str(uuid.uuid4()),
        "x-rpc-language": LANG_RPC,
        "x-rpc-age_gate": "true",
        "x-rpc-device_name": "Chrome 147.0.0.0",
        "x-rpc-device_fp": uuid.uuid4().hex[:13],
        "x-rpc-age_gate_br": "true",
        "x-rpc-client_type": "4",
        "x-rpc-game_biz": config.game_biz,
        "x-rpc-sdk_version": SDK_VERSION,
        "x-rpc-device_model": "Chrome 147.0.0.0",
        "x-rpc-source": "v2.webLogin",
        "x-rpc-referrer": config.referer_page,
        "Referer": config.referer_origin,
        "Content-Type": "application/json",
    }


def build_genshin_verify_headers(config: GameConfig) -> dict[str, str]:
    return {
        "x-rpc-app_id": "ce1tbuwb00zk",
        "x-rpc-client_type": "5",
        "x-rpc-game_biz": config.game_biz,
        "x-rpc-language": "en",
        "x-rpc-sdk_version": SDK_VERSION,
        "Referer": config.referer_origin,
        "Content-Type": "application/json",
    }


def build_verify_headers(config: GameConfig) -> dict[str, str]:
    if config.key == "genshin":
        return build_genshin_verify_headers(config)
    return build_modern_verify_headers(config)


def classify_result(message: str, retcode: int | None) -> str:
    normalized = normalize_text(message)
    lowered = normalized.lower()

    if retcode == 0 or re.search(r"redeemed successfully|^ok$", normalized, re.I):
        return "success"
    if retcode == -100 or re.search(r"log in again|login status is invalid|not logged in", normalized, re.I):
        return "not_authenticated"
    if retcode == -2017 or re.search(r"already redeemed|already used|already activated|already claimed|already in use", lowered, re.I):
        return "already_redeemed"
    if retcode == -2006 or re.search(r"max usage limit", normalized, re.I):
        return "max_usage_reached"
    if retcode == -2001 or re.search(r"expired", normalized, re.I):
        return "expired"
    if retcode == -2003 or re.search(r"invalid|does not exist|redemption code error|cannot be redeemed", normalized, re.I):
        return "invalid"
    if re.search(r"cooldown|try again in \d+ second", normalized, re.I):
        return "cooldown"
    if re.search(r"select character|select role|select uid|select nickname|character not found", normalized, re.I):
        return "character_required"
    return "unknown"


def fetch_json(
    session: requests.Session,
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any] | None, str]:
    response = session.request(
        method=method,
        url=url,
        headers=headers or {},
        json=json_body,
        timeout=REQUEST_TIMEOUT,
    )
    text = response.text
    try:
        payload = response.json()
    except Exception:
        payload = None
    return response.status_code, payload, text


def parse_crimsonwitch_codes(slug: str) -> list[tuple[str, str]]:
    url = f"https://www.crimsonwitch.com/codes/{slug}"
    response = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=REQUEST_TIMEOUT)
    response.raise_for_status()

    normalized_html = response.text.replace('\\"', '"')
    matches = re.finditer(
        r'"code":"(?P<code>.*?)".*?"rewards":\[(?P<rewards>.*?)\]',
        normalized_html,
    )

    entries: list[tuple[str, str]] = []
    seen: set[str] = set()
    for match in matches:
        code = normalize_text(unescape(match.group("code")))
        if not code:
            continue

        code_upper = code.upper()
        if code_upper in seen:
            continue

        rewards_blob = match.group("rewards")
        reward_pairs = re.findall(r'"item":"(.*?)","qty":(.*?)(?:[,\}])', rewards_blob)
        if reward_pairs:
            description = ", ".join(f"{qty} {unescape(item)}" for item, qty in reward_pairs)
        else:
            description = "Crimson Witch"

        entries.append((code, description))
        seen.add(code_upper)

    return entries


def get_game_codes() -> dict[str, list[tuple[str, str]]]:
    results: dict[str, list[tuple[str, str]]] = {}
    for game_key, config in GAME_CONFIGS.items():
        print(f"[codes] Fetching {config.label} codes from Crimson Witch...")
        results[game_key] = parse_crimsonwitch_codes(config.slug)
        print(f"[codes] {config.label}: {len(results[game_key])} code(s)")
        time.sleep(CRIMSONWITCH_FETCH_DELAY_SECONDS)
    return results


def get_preferred_regions(config: GameConfig, server_label: str) -> list[dict[str, str]]:
    normalized_server = normalize_text(server_label).lower()
    if not normalized_server:
        return list(config.role_regions)

    matching = [entry for entry in config.role_regions if entry["server"].lower() == normalized_server]
    if matching:
        others = [entry for entry in config.role_regions if entry["server"].lower() != normalized_server]
        return matching + others
    return list(config.role_regions)


def resolve_role(session: requests.Session, config: GameConfig, server_label: str) -> tuple[dict[str, Any] | None, str]:
    for candidate in get_preferred_regions(config, server_label):
        region = candidate["region"]
        if config.key == "genshin":
            url = (
                "https://api-account-os.hoyoverse.com/account/binding/api/"
                f"getUserGameRolesByCookieToken?lang=en&region={region}&game_biz={config.game_biz}&sLangKey=en-us"
            )
            headers = {"Referer": config.referer_origin}
        else:
            url = (
                "https://api-account-os.hoyoverse.com/account/binding/api/"
                f"getUserGameRolesOfRegionByCookieToken?t={int(time.time() * 1000)}"
                f"&game_biz={config.game_biz}&region={region}"
            )
            headers = {
                "Referer": config.referer_origin,
                "x-rpc-language": LANG_RPC,
            }

        status_code, payload, _ = fetch_json(session, url, headers=headers)
        role_list = payload.get("data", {}).get("list", []) if isinstance(payload, dict) else []
        if status_code == 200 and role_list:
            return role_list[0], region
    return None, ""


def verify_session(session: requests.Session, config: GameConfig) -> tuple[bool, str]:
    status_code, payload, raw_text = fetch_json(
        session,
        config.verify_url,
        method="POST",
        headers=build_verify_headers(config),
        json_body={},
    )
    if status_code != 200 or not isinstance(payload, dict):
        return False, normalize_text(raw_text) or f"HTTP {status_code}"
    retcode = payload.get("retcode")
    message = payload.get("message", "")
    return retcode == 0, normalize_text(message)


def redeem_code(
    session: requests.Session,
    config: GameConfig,
    role: dict[str, Any],
    region: str,
    code: str,
) -> tuple[str, str]:
    uid = str(role.get("game_uid") or role.get("gameUid") or "")
    if not uid:
        return "character_required", "No UID was resolved for this account."

    if config.key == "genshin":
        url = (
            f"{config.redeem_url}?uid={uid}&region={region}&lang=en"
            f"&cdkey={code}&game_biz={config.game_biz}&sLangKey=en-us"
        )
        status_code, payload, raw_text = fetch_json(
            session,
            url,
            method="GET",
            headers={"Referer": config.referer_origin},
        )
    else:
        headers = {
            "Referer": config.referer_origin,
            "Content-Type": "application/json;",
        }
        if config.signgame:
            headers["x-rpc-signgame"] = config.signgame

        payload_body = {
            "t": int(time.time() * 1000),
            "lang": LANG,
            "game_biz": config.game_biz,
            "uid": uid,
            "region": region,
            "cdkey": code,
            "platform": "4",
            "device_uuid": str(uuid.uuid4()),
        }
        status_code, payload, raw_text = fetch_json(
            session,
            config.redeem_url,
            method="POST",
            headers=headers,
            json_body=payload_body,
        )

    if not isinstance(payload, dict):
        return "unknown", normalize_text(raw_text) or f"HTTP {status_code}"

    retcode = payload.get("retcode")
    message = (
        payload.get("data", {}).get("msg")
        or payload.get("message")
        or payload.get("msg")
        or raw_text
    )
    return classify_result(str(message), retcode), normalize_text(message)


def run_account_game(account: dict[str, Any], game_key: str, codes: list[tuple[str, str]]) -> None:
    config = GAME_CONFIGS[game_key]
    session = build_session(str(account.get("token", "")))
    account_name = account.get("account_name", "Account")
    server = str(account.get("server", "")).strip()

    print(f"\n[{account_name}] {config.label}")
    ok, verify_message = verify_session(session, config)
    role, region = None, ""

    if not ok and config.key == "zzz":
        print(f"  verifyCookieToken failed for ZZZ, trying role lookup anyway: {verify_message}")
        role, region = resolve_role(session, config, server)

    if not ok and not role:
        print(f"  session invalid: {verify_message}")
        return

    if not role:
        role, region = resolve_role(session, config, server)
    if not role:
        print(f"  role not found for server={server or 'auto'}")
        return

    nickname = role.get("nickname") or "(unknown)"
    uid = role.get("game_uid") or role.get("gameUid") or "unknown"
    print(f"  role: {nickname} ({uid}) region={region}")

    for code, description in codes:
        status, message = redeem_code(session, config, role, region, code)
        suffix = f" | {description}" if description else ""
        print(f"  {code}: {status} -> {message}{suffix}")
        time.sleep(0.7)


def validate_accounts() -> None:
    if not ACCOUNTS:
        raise SystemExit("ACCOUNTS is empty. Fill it before running the script.")

    for index, account in enumerate(ACCOUNTS, start=1):
        token = normalize_text(account.get("token", ""))
        games = account.get("games", [])
        if not token:
            raise SystemExit(f"Account #{index} has an empty token.")
        if not isinstance(games, list) or not games:
            raise SystemExit(f"Account #{index} must define at least one game.")
        for game_key in games:
            if game_key not in GAME_CONFIGS:
                raise SystemExit(f"Account #{index} has unsupported game: {game_key}")


def main() -> int:
    validate_accounts()
    all_codes = get_game_codes()

    for account in ACCOUNTS:
        for game_key in account["games"]:
            run_account_game(account, game_key, all_codes.get(game_key, []))

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\nInterrupted by user.", file=sys.stderr)
        raise SystemExit(130)
