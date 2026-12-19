# Watcher artwork

These are the active channel identity assets for the personal Discord sale tracker. Product listing covers and official seasonal-sale images remain separate from these channel identity assets.

- Bedrock uses the original 941 × 941 PNG avatar and 1672 × 941 titled PNG banner from the Discord channel header. The full-size avatar opens from the square thumbnail. The landscape banner opens separately.
- Steam uses `steam-catgirl-glam-avatar.png` and `steam-catgirl-glam-banner.png`.
- Eneba uses `eneba-avatar.png` and `eneba-banner.png`.
- Pokémon uses `pokemon-avatar.png` and `pokemon-banner.png`.

Keep at least one of the two Bedrock header messages in `discord_media.BEDROCK_HEADERS`. The workflow uses the configured webhook to get fresh Discord attachment URLs and checks the original PNG hashes in `BEDROCK_DIGESTS`. If the artwork changes, update the source headers and the hashes together. Keep signed attachment URLs and webhook credentials out of the repository.
