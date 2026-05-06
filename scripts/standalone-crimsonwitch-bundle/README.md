# Standalone Crimson Witch Auto Redeem

`scripts/standalone_crimsonwitch_auto_redeem.py` is a standalone Python utility for automatic promo code redemption in:

- `Genshin Impact`
- `Honkai: Star Rail`
- `Zenless Zone Zero`

It does not depend on the Discord bot, Google Sheets, or the encrypted redeemer storage used by the main project.

## What it does

The script:

1. Fetches promo codes from `Crimson Witch`
2. Uses your HoYo cookies to verify the session
3. Resolves the in-game role for each enabled game
4. Tries to redeem every discovered code
5. Prints the result for each code in the terminal

## Requirements

- Python `3.10+`
- `requests`
- Node.js + Playwright if you want automatic local cookie capture

Install dependency:

```bash
pip install requests
```

If you want to capture cookies automatically in a browser:

```bash
npm install
npx playwright install chromium
```

## Configuration

Open:

[standalone_crimsonwitch_auto_redeem.py](/abs/path/c:/Users/gotya/discord-bot/Ayaka/ayaka/scripts/standalone_crimsonwitch_auto_redeem.py)

Find the `ACCOUNTS` section and replace the example values with your own cookies.

Example:

```python
ACCOUNTS = [
    {
        "account_name": "Main account",
        "token": "ltoken_v2=...; ltuid_v2=...;",
        "games": ["genshin", "hsr", "zzz"],
        "server": "Europe",
    },
]
```

### Fields

- `account_name`
  Human-readable label shown in output.

- `token`
  Full cookie string. At minimum this usually includes `ltoken_v2` and `ltuid_v2`.

- `games`
  List of enabled games. Supported values:
  - `genshin`
  - `hsr`
  - `zzz`

- `server`
  Preferred server label. Examples:
  - `Europe`
  - `America`
  - `Asia`
  - `TW, HK, MO`

## How to get cookies

This script expects a cookie string in the format:

```text
ltoken_v2=...; ltuid_v2=...;
```

You can usually obtain it from an already authenticated HoYoLab / HoYoverse browser session.

### Automatic local cookie capture

There is also a fully standalone helper script that opens a browser, waits for your HoYoLab login, hydrates the session, and saves the cookies locally without encryption:

```bash
node scripts/standalone_capture_cookies.mjs --game zzz
```

It saves:

- `storage/standalone-cookies/zzz-storageState.json`
- `storage/standalone-cookies/zzz-cookie-header.txt`

Then copy the content of `zzz-cookie-header.txt` into the `token` field inside `ACCOUNTS`.

Important:

- Use your own account only
- Treat cookies like a password
- Do not share them
- If cookies expire, the script will stop being able to redeem codes until you refresh them

## Running

From the project root:

```bash
python scripts/standalone_crimsonwitch_auto_redeem.py
```

## Example output

```text
[codes] Fetching Genshin Impact codes from Crimson Witch...
[codes] Genshin Impact: 3 code(s)

[Main account] Genshin Impact
  role: ExampleName (700000000) region=os_euro
  ABC123DEF: success -> Redemption successful
  XYZ987AAA: already_redeemed -> Code already redeemed
```

## Supported logic

- `Genshin` uses the direct `webExchangeCdkey` endpoint
- `HSR` uses the `webExchangeCdkeyRisk` endpoint
- `ZZZ` uses the `webExchangeCdkeyRisk` endpoint and includes the required `x-rpc-signgame: zzz` header
- `ZZZ` also has a standalone fallback: if `verifyCookieToken` rejects the session, the script still tries role lookup before treating the cookies as unusable

## Limitations

- The script only parses `Crimson Witch`
- It does not store state between runs
- It does not skip previously attempted codes automatically
- It prints results to console only
- If a code is expired / invalid / already redeemed, that result is just reported back

## Safety notes

- This script uses live account cookies
- Keep the file private if you paste cookies directly into it
- Consider using a separate account dedicated to promo redemption if that fits your workflow better

## Troubleshooting

### `session invalid`

Your stored cookies are no longer accepted. Refresh the cookie string.

### `role not found`

The account session is valid, but no matching playable role was found for the selected game/server.

### `not_authenticated`

The verification endpoint rejected the cookies. Usually this means the cookies are stale or incomplete.

### `character_required`

The API did not return a usable role for redemption. Check the selected `server` and make sure the account actually has a character there.
                                                                                  