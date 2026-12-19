import copy
import hashlib
import json
import unittest
from email import policy
from email.parser import BytesParser
from unittest.mock import patch

import discord_media as media

PNG = b"\x89PNG\r\n\x1a\n\x00\xff\r\nopaque image bytes\r\n"
STORE = "https://content1.prod.catalog.playfab.com/item.png"
HOOK = "https://discord.com/api/webhooks/123/test"


def parse_body(content_type, body):
    if content_type == "application/json":
        return json.loads(body), {}
    parts = BytesParser(policy=policy.default).parsebytes(
        b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + body).get_payload()
    return json.loads(parts[0].get_payload(decode=True)), {
        part.get_filename(): part.get_payload(decode=True) for part in parts[1:]}


class MediaTests(unittest.TestCase):
    def test_store_bytes_survive_multipart_and_duplicate_urls_share_one_file(self):
        message = {"embeds": [{"image": {"url": STORE}, "thumbnail": {"url": STORE}}],
                   "allowed_mentions": {"parse": []}, "content": "Pokémon"}
        snapshot = copy.deepcopy(message)
        with patch.object(media, "download", return_value=PNG) as download:
            payload, files = parse_body(*media.alert_body(message, HOOK))
        download.assert_called_once_with(STORE)
        self.assertEqual(files, {"art-0.png": PNG})
        self.assertEqual(payload["embeds"][0]["image"]["url"], "attachment://art-0.png")
        self.assertEqual(payload["embeds"][0]["thumbnail"], payload["embeds"][0]["image"])
        self.assertEqual(payload["allowed_mentions"], message["allowed_mentions"])
        self.assertEqual(payload["content"], message["content"])
        self.assertEqual(message, snapshot)

    def test_headers_preserve_every_local_pair(self):
        for slug in ("pokemon", "steam-catgirl-glam", "eneba"):
            with self.subTest(slug=slug):
                files = media.header_files(slug, HOOK)
                _, sent = parse_body(*media.multipart({}, files))
                for role in ("avatar", "banner"):
                    name = f"{slug}-{role}.png"
                    self.assertEqual(sent[name], (media.ASSETS / name).read_bytes())

    def test_bedrock_uses_fresh_urls_and_checks_both_original_bytes(self):
        avatar, banner = PNG + b"A", PNG + b"B"
        hashes = {k: hashlib.sha256(data).hexdigest() for k, data in
                  (("avatar", avatar), ("banner", banner))}
        prefix = "https://cdn.discordapp.com/attachments/456/789/minecraft-sales-"
        header = {"id": media.BEDROCK_HEADERS[1], "channel_id": "456", "webhook_id": "123",
                  "embeds": [{"image": {"url": prefix + "banner.png?ex=1"},
                              "thumbnail": {"url": prefix + "avatar.png?ex=2"}}]}
        with patch.object(media, "BEDROCK_DIGESTS", hashes), patch.object(
                media, "download", side_effect=[OSError(), json.dumps(header), avatar, banner]) as get:
            files = media.header_files("minecraft-sales", HOOK + "?wait=true")
        self.assertEqual(files["minecraft-sales-avatar.png"], avatar)
        self.assertEqual(files["minecraft-sales-banner.png"], banner)
        self.assertEqual(get.call_args_list[1].args[0], HOOK + "/messages/" + header["id"])
        self.assertEqual(get.call_args_list[2].args[0], prefix + "avatar.png?ex=2")

    def test_bad_digest_cannot_replace_saved_art(self):
        item = {"channel_id": "456", "webhook_id": "123", "embeds": [{"thumbnail": {
            "url": "https://cdn.discordapp.com/attachments/456/789/minecraft-sales-avatar.png"}}]}
        data = [v for mid in media.BEDROCK_HEADERS for v in (json.dumps(dict(item, id=mid)), PNG)]
        with patch.object(media, "download", side_effect=data), self.assertRaises(ValueError):
            media.header_files("minecraft-sales", HOOK)

    def test_store_over_budget_uses_original_url_and_prioritizes_avatar(self):
        message = {"embeds": [{"image": {"url": STORE}}, {"thumbnail": {"url": media.BEDROCK_THUMB}}]}
        with patch.object(media, "MAX_BYTES", len(PNG)), patch.object(media, "download", return_value=PNG), \
                patch.object(media, "bedrock_artwork", return_value={"avatar": PNG}):
            payload, files = parse_body(*media.alert_body(message, HOOK))
        self.assertEqual(files, {"minecraft-sales-avatar.png": PNG})
        self.assertEqual(payload, message)

    def test_no_requests_to_untrusted_origins_or_other_ports(self):
        with patch.object(media, "download") as get:
            for url in ("https://cdn.dekudeals.com.bad.test/a.png", "http://cdn.dekudeals.com/a.png",
                        "https://cdn.dekudeals.com:9000/x", "https://cdn.dekudeals.com@foo.test/a"):
                self.assertIsNone(media.image_source(url, HOOK))
            get.assert_not_called()

    def test_unavailable_store_preserves_links_and_missing_header_drops_only_thumbnail(self):
        message = {"embeds": [{"image": {"url": STORE}},
                              {"thumbnail": {"url": media.BEDROCK_THUMB},
                               "footer": {"text": "Watcher artwork; product image unavailable"}}]}
        with patch.object(media, "download", side_effect=TimeoutError()):
            payload, files = parse_body(*media.alert_body(message, HOOK))
        self.assertFalse(files)
        self.assertEqual(payload["embeds"][0]["image"]["url"], STORE)
        self.assertEqual(payload["embeds"][1], {"footer": {"text": "product image unavailable"}})

    def test_saved_profile_and_local_eneba_fallback(self):
        for slug in ("pokemon", "eneba"):
            msg = {"avatar_url": media.ASSET_BASE + slug + "-avatar.png", "username": slug,
                   "embeds": [{"image": {"url": media.ASSET_BASE + "eneba-banner.png"}}]}
            payload, files = parse_body(*media.alert_body(msg, HOOK))
            self.assertNotIn("avatar_url", payload)
            self.assertEqual(files["art-0.png"], (media.ASSETS / "eneba-banner.png").read_bytes())
            self.assertIn("avatar_url", msg)
