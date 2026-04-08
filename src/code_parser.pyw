import json
import re
import sys
from html import unescape

import requests


HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/135.0.0.0 Safari/537.36"
    )
}
TIMEOUT = 20
PLACEHOLDER_PATTERNS = (
    "coming soon",
    "livestream code",
)


def build_session():
    session = requests.Session()
    session.headers.update(HEADERS)
    session.trust_env = False
    return session


SESSION = build_session()


def fetch_html(url: str) -> str:
    response = SESSION.get(url, timeout=TIMEOUT)
    response.raise_for_status()
    return response.text


def strip_tags(value: str) -> str:
    cleaned = re.sub(r"<br\s*/?>", "\n", value, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    return normalize_whitespace(unescape(cleaned))


def normalize_whitespace(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()


def is_placeholder_code(code: str) -> bool:
    lowered = code.casefold()
    return any(pattern in lowered for pattern in PLACEHOLDER_PATTERNS)


def sanitize_code(raw_code: str) -> str | None:
    code = normalize_whitespace(unescape(raw_code))
    if not code or is_placeholder_code(code):
        return None

    if " " in code:
        return None

    return code


def build_payload(entries: list[tuple[str, str]]) -> str:
    best_entries: dict[str, tuple[str, str]] = {}

    for code, description in entries:
        sanitized_code = sanitize_code(code)
        if not sanitized_code:
            continue

        code_key = sanitized_code.upper()
        normalized_description = normalize_whitespace(description)
        current = best_entries.get(code_key)
        new_score = description_score(normalized_description)
        current_score = description_score(current[1]) if current else -1

        if (
            current is None
            or new_score > current_score
            or (new_score == current_score and len(normalized_description) > len(current[1]))
        ):
            best_entries[code_key] = (sanitized_code, normalized_description)

    lines = [
        f"{code}+{description}"
        for _, (code, description) in sorted(best_entries.items(), key=lambda item: item[0])
    ]
    return "\n".join(lines)


def description_score(description: str) -> int:
    lowered = description.casefold()

    if not description:
        return 0
    if "discovered:" in lowered:
        return 1
    if lowered in {"active", "expired"} or lowered.startswith("released on "):
        return 2
    if description.count(",") >= 2:
        return 6
    if "reward" in lowered or "primogem" in lowered or "stellar jade" in lowered or "polychrome" in lowered:
        return 5
    if any(token.isdigit() for token in description.split()):
        return 4

    return 3


def extract_table_rows(html: str) -> list[str]:
    table_match = re.search(r"<table.*?<tbody>(.*?)</tbody>.*?</table>", html, flags=re.IGNORECASE | re.DOTALL)
    if not table_match:
        table_match = re.search(r"<table.*?>(.*?)</table>", html, flags=re.IGNORECASE | re.DOTALL)
    if not table_match:
        return []

    return re.findall(r"<tr.*?>(.*?)</tr>", table_match.group(1), flags=re.IGNORECASE | re.DOTALL)


def extract_cells(row_html: str) -> list[str]:
    return re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row_html, flags=re.IGNORECASE | re.DOTALL)


def parse_genshin_fandom() -> list[tuple[str, str]]:
    html = fetch_html("https://genshin-impact.fandom.com/wiki/Promotional_Code")
    rows = extract_table_rows(html)

    entries: list[tuple[str, str]] = []
    for row in rows:
        code_match = re.search(r"code=([A-Za-z0-9]+)", row)
        if not code_match:
            continue

        cells = extract_cells(row)
        if len(cells) < 4:
            continue

        code = code_match.group(1)
        discovered = f"Discovered: {strip_tags(cells[3])}"
        entries.append((code, discovered))

    return entries


def parse_online_station_genshin() -> list[tuple[str, str]]:
    html = fetch_html("https://www.online-station.net/mobile-game/659405/")
    rows = extract_table_rows(html)

    entries: list[tuple[str, str]] = []
    for row in rows:
        cells = extract_cells(row)
        if len(cells) < 2:
            continue

        code_match = re.search(r"<strong[^>]*>\s*([A-Za-z0-9]+)\s*</strong>", cells[0], flags=re.IGNORECASE)
        if not code_match:
            continue

        code = code_match.group(1)
        description_cell = cells[1] if len(cells) >= 2 else ""
        description = strip_tags(description_cell)
        entries.append((code, description))

    return entries


def parse_prydwen_hsr() -> list[tuple[str, str]]:
    html = fetch_html("https://www.prydwen.gg/star-rail/")
    boxes = re.findall(
        r'<div class="box centered\s*.*?">(.*?)</div>',
        html,
        flags=re.IGNORECASE | re.DOTALL,
    )

    entries: list[tuple[str, str]] = []
    for box in boxes:
        code_match = re.search(r'<p[^>]*class="[^"]*code[^"]*"[^>]*>(.*?)</p>', box, flags=re.IGNORECASE | re.DOTALL)
        rewards_match = re.search(r'<p[^>]*class="[^"]*rewards[^"]*"[^>]*>(.*?)</p>', box, flags=re.IGNORECASE | re.DOTALL)

        if not code_match:
            continue

        code = strip_tags(code_match.group(1)).replace(" NEW!", "")
        description = strip_tags(rewards_match.group(1)) if rewards_match else code
        entries.append((code, description))

    return entries


def parse_gamesradar_zzz() -> list[tuple[str, str]]:
    html = fetch_html("https://www.gamesradar.com/games/action-rpg/zenless-zone-zero-codes/")
    list_match = re.search(r'<div[^>]*id="article-body"[^>]*>.*?<ul>(.*?)</ul>', html, flags=re.IGNORECASE | re.DOTALL)
    if not list_match:
        return []

    items = re.findall(r"<li[^>]*>(.*?)</li>", list_match.group(1), flags=re.IGNORECASE | re.DOTALL)
    entries: list[tuple[str, str]] = []

    for item in items:
        text = strip_tags(item)
        if not text:
            continue

        parts = re.split(r"\s+[–-]\s+|\s+/\s+", text, maxsplit=1)
        code = parts[0]
        description = parts[1] if len(parts) > 1 else text
        entries.append((code, description))

    return entries


def parse_crimsonwitch(slug: str) -> list[tuple[str, str]]:
    html = fetch_html(f"https://www.crimsonwitch.com/codes/{slug}")
    normalized_html = html.replace('\\"', '"')
    matches = re.finditer(
        r'"code":"(?P<code>.*?)".*?"rewards":\[(?P<rewards>.*?)\]',
        normalized_html,
    )

    entries: list[tuple[str, str]] = []
    for match in matches:
        code = unescape(match.group("code"))
        rewards_blob = match.group("rewards")
        reward_pairs = re.findall(
            r'"item":"(.*?)","qty":(.*?)(?:[,\}])',
            rewards_blob,
        )

        if reward_pairs:
            description = ", ".join(
                f"{qty} {unescape(item)}" for item, qty in reward_pairs
            )
        else:
            description = "Crimson Witch"

        entries.append((code, description))

    return entries


def collect_genshin_codes() -> list[tuple[str, str]]:
    entries: list[tuple[str, str]] = []

    for parser in (
        parse_genshin_fandom,
        parse_online_station_genshin,
        lambda: parse_crimsonwitch("Genshin_Impact"),
    ):
        try:
            entries.extend(parser())
        except Exception as error:
            print(f"[ERROR] Genshin parser failed: {error}", file=sys.stderr)

    return entries


def collect_hsr_codes() -> list[tuple[str, str]]:
    entries: list[tuple[str, str]] = []

    for parser in (
        parse_prydwen_hsr,
        lambda: parse_crimsonwitch("Honkai_Star_Rail"),
    ):
        try:
            entries.extend(parser())
        except Exception as error:
            print(f"[ERROR] HSR parser failed: {error}", file=sys.stderr)

    return entries


def collect_zzz_codes() -> list[tuple[str, str]]:
    entries: list[tuple[str, str]] = []

    for parser in (
        parse_gamesradar_zzz,
        lambda: parse_crimsonwitch("Zenless_Zone_Zero"),
    ):
        try:
            entries.extend(parser())
        except Exception as error:
            print(f"[ERROR] ZZZ parser failed: {error}", file=sys.stderr)

    return entries


def main():
    payload = {
        "genshin": build_payload(collect_genshin_codes()),
        "hsr": build_payload(collect_hsr_codes()),
        "zzz": build_payload(collect_zzz_codes()),
    }
    json.dump(payload, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
