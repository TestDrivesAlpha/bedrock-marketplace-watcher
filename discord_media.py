"""Send original image bytes without resizing. Fetch only known image origins."""
import copy
import hashlib
import json
import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

ASSETS = Path(__file__).resolve().parent / "assets"
BEDROCK_HEADERS = ("1561634981283893249", "1581915872031678587")
BEDROCK_DIGESTS = {
    "avatar": "56515c809768b9c20172eaeec64177a78be1be677f19f78474f551fafcfe0b7e",
    "banner": "15793f27bc5b6ab787a3d86321d036dd695a645ef53cfa125d9479b51efa52c1",
}
BEDROCK_THUMB = "attachment://minecraft-sales-avatar.png"
ASSET_BASE = "https://raw.githubusercontent.com/TestDrivesAlpha/bedrock-marketplace-watcher/main/assets/"
MAX_BYTES = 8_000_000
FETCH_ERRORS = (OSError, HTTPException, ValueError, KeyError, IndexError, TypeError, AttributeError)


class DirectOnly(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def download(url, limit=MAX_BYTES):
    request = Request(url, headers={"User-Agent": "GameDealWatcher/1.0"})
    with build_opener(DirectOnly).open(request, timeout=8) as response:
        data = response.read(limit + 1)
        if response.status != 200 or len(data) > limit:
            raise ValueError("Image source unavailable or too large")
        return data


def png(data):
    if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) > MAX_BYTES:
        raise ValueError("Invalid PNG asset")
    return data


def bedrock_artwork(webhook, roles=("avatar", "banner")):
    """Get fresh attachment URLs from this webhook. Never log or persist the signed URLs."""
    parts = urlsplit(webhook)
    route = re.fullmatch(r"/api(?:/v\d+)?/webhooks/(\d+)/[\w.-]+/?", parts.path)
    if (parts.scheme != "https" or parts.netloc not in {"discord.com", "discordapp.com",
            "canary.discord.com", "ptb.discord.com"} or not route):
        raise ValueError("Unexpected webhook destination")
    base = parts._replace(query="", fragment="").geturl().rstrip("/")
    for mid in BEDROCK_HEADERS:
        try:
            message = json.loads(download(base + "/messages/" + mid, 1_000_000))
            if message["id"] != mid or message["webhook_id"] != route[1]:
                continue
            embed = message["embeds"][0]
            result = {}
            for role in roles:
                url = embed["thumbnail" if role == "avatar" else "image"]["url"]
                cdn = urlsplit(url)
                path = rf"/attachments/{int(message['channel_id'])}/\d+/minecraft-sales-{role}\.png"
                if cdn.scheme != "https" or cdn.netloc != "cdn.discordapp.com" or not re.fullmatch(path, cdn.path):
                    raise ValueError("Unexpected header attachment")
                data = png(download(url))
                if hashlib.sha256(data).hexdigest() != BEDROCK_DIGESTS[role]:
                    raise ValueError("The original header PNG has changed")
                result[role] = data
            return result
        except FETCH_ERRORS:
            continue
    raise ValueError("Neither Bedrock header contained the verified original artwork")


def header_files(slug, webhook):
    if slug == "minecraft-sales":
        images = bedrock_artwork(webhook)
    else:
        images = {role: png((ASSETS / f"{slug}-{role}.png").read_bytes()) for role in ("avatar", "banner")}
    return {f"{slug}-{role}.png": data for role, data in images.items()}


def multipart(payload, files):
    boundary = "Watcher" + uuid.uuid4().hex
    parts = [
        (f'--{boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\n'
         'Content-Type: application/json\r\n\r\n').encode(),
        json.dumps(payload, separators=(",", ":")).encode(), b"\r\n",
    ]
    for index, (filename, value) in enumerate(files.items()):
        ext = filename.rsplit(".", 1)[1]
        mime = "jpeg" if ext == "jpg" else ext
        parts.extend([
            (f'--{boundary}\r\nContent-Disposition: form-data; name="files[{index}]"; '
             f'filename="{filename}"\r\nContent-Type: image/{mime}\r\n\r\n').encode(),
            value, b"\r\n",
        ])
    parts.append(f"--{boundary}--\r\n".encode())
    return "multipart/form-data; boundary=" + boundary, b"".join(parts)


def image_source(url, webhook):
    try:
        if url == BEDROCK_THUMB:
            return bedrock_artwork(webhook, ("avatar",))["avatar"], "png"
        if url in (ASSET_BASE + "eneba-avatar.png", ASSET_BASE + "eneba-banner.png"):
            return png((ASSETS / url.rsplit("/", 1)[1]).read_bytes()), "png"
        parts = urlsplit(url)
        if parts.scheme != "https" or not re.fullmatch(
                r"(?:cdn\.dekudeals\.com|(?:[\w-]+\.)*(?:steamstatic\.com|eneba\.games|eneba\.com)"
                r"|steamcdn-a\.akamaihd\.net|xforgeassets00[12]\.xboxlive\.com"
                r"|content[12]\.prod\.catalog\.playfab\.com)(?::443)?", parts.netloc):
            return None
        data = download(url)
        if data.startswith(b"\xff\xd8\xff"):
            return data, "jpg"
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return data, "png"
        if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
            return data, "webp"
        if data.startswith((b"GIF87a", b"GIF89a")):
            return data, "gif"
    except FETCH_ERRORS:
        pass
    return None


def alert_body(payload, webhook):
    """Prepare a copy so snapshots, retries and sale history keep their original source URLs."""
    message = copy.deepcopy(payload)
    # The saved profile is already configured. Avoid requesting a new proxy avatar on each post.
    if message.get("avatar_url") in (ASSET_BASE + "eneba-avatar.png", ASSET_BASE + "pokemon-avatar.png"):
        message.pop("avatar_url")
    refs = {}
    for embed in message.get("embeds", []):
        for field in ("thumbnail", "image"):
            url = embed.get(field, {}).get("url")
            if url:
                refs.setdefault(url, []).append((embed, field))
    files = {}
    remaining = MAX_BYTES
    with ThreadPoolExecutor(max_workers=4) as pool:
        jobs = {url: pool.submit(image_source, url, webhook) for url in refs}
        for url in sorted(refs, key=lambda u: u != BEDROCK_THUMB):
            result = jobs[url].result()
            if not result or len(files) == 10 or len(result[0]) > remaining:
                # Keep the store URL if the store is unavailable. A missing optional
                # header must never result in a dangling attachment or a lost alert.
                if url == BEDROCK_THUMB:
                    for embed, field in refs[url]:
                        embed.pop(field)
                        footer = embed.get("footer", {})
                        if "text" in footer:
                            footer["text"] = footer["text"].removeprefix("Watcher artwork; ")
                continue
            data, ext = result
            name = "minecraft-sales-avatar.png" if url == BEDROCK_THUMB else f"art-{len(files)}.{ext}"
            files[name] = data
            remaining -= len(data)
            for embed, field in refs[url]:
                embed[field] = {"url": "attachment://" + name}
    if files:
        return multipart(message, files)
    return "application/json", json.dumps(message).encode()

if __name__ == "__main__":
    # The Node watcher shares this encoder. Keep the webhook out of command-line arguments.
    import os
    import sys
    content_type, body = alert_body(json.load(sys.stdin.buffer), os.environ.get("DISCORD_WEBHOOK_URL", ""))
    sys.stdout.buffer.write(content_type.encode("ascii") + b"\n" + body)
