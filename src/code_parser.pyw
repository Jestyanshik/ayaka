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
GENERIC_CODE_RE = re.compile(r"(?<![A-Za-z0-9])([A-Za-z0-9]{8,20})(?![A-Za-z0-9])")
GENERIC_BLOCK_TAGS = (
    "code",
    "strong",
    "b",
    "li",
    "td",
    "p",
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
    value = re.sub(r"<(script|style|noscript)[^>]*>.*?</\1>", " ", value, flags=re.IGNORECASE | re.DOTALL)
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


def looks_like_generic_code(raw_code: str) -> bool:
    if not raw_code or not re.fullmatch(r"[A-Za-z0-9]{8,20}", raw_code):
        return False

    if raw_code.isdigit():
        return False

    if raw_code.isalpha() and raw_code.islower():
        return False

    if not any(character.isdigit() for character in raw_code) and not raw_code.isupper():
        return False

    lowered = raw_code.casefold()
    if lowered in {
        "genshinimpact",
        "honkaistarrail",
        "zenlesszonezero",
        "promotionalcode",
        "redemptioncode",
        "redeemcode",
        "appendchild",
        "copyright",
        "copy",
        "contentsunwrap",
        "childnodes",
        "battlegrounds",
    }:
        return False

    return not is_placeholder_code(raw_code)


def is_suspicious_description(description: str) -> bool:
    if not description:
        return False

    lowered = description.casefold()
    suspicious_fragments = (
        "parseint(",
        "includes(",
        "appendchild",
        "childnodes",
        "contentsunwrap",
        "copyright",
        "copy",
        "function(",
        "=>",
        "</",
        "{",
        "}",
        "[",
        "]",
        "&&",
        "||",
    )

    if any(fragment in lowered for fragment in suspicious_fragments):
        return True

    if re.search(r"[<>{}\[\]\\]|==|===|!==", description):
        return True

    if description.count('"') >= 2 or description.count("'") >= 2:
        return True

    if len(description) > 120 and description.count(",") == 0:
        return True

    symbol_count = sum(1 for character in description if not character.isalnum() and not character.isspace() and character not in ",.+-:/()%")
    return symbol_count >= 8


def sanitize_description(raw_description: str) -> str:
    description = normalize_whitespace(raw_description or "")
    if not description:
        return ""

    if is_suspicious_description(description):
        return ""

    if re.fullmatch(r"[A-Za-z0-9 ._-]{1,32}", description) and any(character.isalpha() for character in description):
        lowered = description.casefold()
        if lowered in {
            "seria moe",
            "gamingonphone",
            "beebom",
            "arca live",
            "dexerto",
            "gamespot",
            "zzz.gg",
            "game zoom",
            "fandom",
            "crimson witch",
        }:
            return ""

    return description


def remove_code_from_text(text: str, code: str) -> str:
    return normalize_whitespace(
        re.sub(rf"(?<![A-Za-z0-9]){re.escape(code)}(?![A-Za-z0-9])", " ", text)
    )


def extract_codes_from_text(text: str) -> list[str]:
    seen: set[str] = set()
    found: list[str] = []

    for match in GENERIC_CODE_RE.finditer(text):
        candidate = match.group(1)
        if not looks_like_generic_code(candidate):
            continue

        key = candidate.upper()
        if key in seen:
            continue

        seen.add(key)
        found.append(candidate)

    return found


def extract_tag_blocks(html: str, tag: str) -> list[str]:
    pattern = rf"<{tag}\b[^>]*>(.*?)</{tag}>"
    return re.findall(pattern, html, flags=re.IGNORECASE | re.DOTALL)


def parse_generic_article(url: str, source_label: str) -> list[tuple[str, str]]:
    html = fetch_html(url)
    entries: list[tuple[str, str]] = []
    seen: set[str] = set()

    for tag in GENERIC_BLOCK_TAGS:
        for block in extract_tag_blocks(html, tag):
            text = strip_tags(block)
            if not text:
                continue

            for code in extract_codes_from_text(text):
                key = code.upper()
                if key in seen:
                    continue

                description = sanitize_description(remove_code_from_text(text, code))
                entries.append((code, description))
                seen.add(key)

    if entries:
        return entries

    visible_text = strip_tags(html)
    for code in extract_codes_from_text(visible_text):
        key = code.upper()
        if key in seen:
            continue

        entries.append((code, ""))
        seen.add(key)

    return entries


def build_payload(entries: list[tuple[str, str]]) -> str:
    best_entries: dict[str, tuple[str, str]] = {}

    for code, description in entries:
        sanitized_code = sanitize_code(code)
        if not sanitized_code:
            continue

        code_key = sanitized_code.upper()
        normalized_description = sanitize_description(description)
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
        lambda: parse_generic_article("https://hoyo-codes.seria.moe/codes?game=genshin", "Seria Moe"),
        lambda: parse_generic_article("https://gamingonphone.com/guides/genshin-impact-redeem-codes-and-how-to-use-them", "GamingOnPhone"),
        lambda: parse_generic_article("https://beebom.com/genshin-impact-codes-how-redeem", "Beebom"),
        lambda: parse_generic_article("https://arca.live/b/genshin/95519559?p=1", "Arca Live"),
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
        lambda: parse_generic_article("https://hoyo-codes.seria.moe/codes?game=hkrpg", "Seria Moe"),
        lambda: parse_generic_article("https://www.dexerto.com/honkai-star-rail/honkai-star-rail-codes-2068360/", "Dexerto"),
        lambda: parse_generic_article("https://beebom.com/honkai-star-rail-redeem-codes/", "Beebom"),
        lambda: parse_generic_article("https://www.gamespot.com/articles/honkai-star-rail-codes-free-stellar-jade-credits/1100-6530457/", "GameSpot"),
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
        lambda: parse_generic_article("https://hoyo-codes.seria.moe/codes?game=nap", "Seria Moe"),
        lambda: parse_generic_article("https://www.gamespot.com/articles/zenless-zone-zero-codes-how-to-redeem/", "GameSpot"),
        lambda: parse_generic_article("https://zzz.gg/ru/codes", "ZZZ.GG"),
        lambda: parse_generic_article("https://game-zoom.ru/kody-zenless-zone-zero.html", "Game Zoom"),
        lambda: parse_generic_article("https://zenless-zone-zero.fandom.com/wiki/Redemption_Code", "Fandom"),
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
