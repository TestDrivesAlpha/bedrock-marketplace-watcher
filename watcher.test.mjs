import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Import as ESM without a package.json; production still copies watcher.js to watcher.mjs.
const source = await fs.readFile(new URL("./watcher.js", import.meta.url), "utf8");
const watcher = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

// Public catalog fields captured on 2026-10-17. No account tokens or webhook URLs.
const ID = "af73acc8-ae5b-4521-87b4-d95afd337869";
const SALE = "c645a775-52a3-4fe7-b66b-9deeb0e470a4";
const CURRENCY = "ecd19d3c-7635-402c-a185-eb11cb6c6946";
const IMAGE = "https://xforgeassets002.xboxlive.com/pf-namespace-b63a0803d3653643/13f357d0-33df-4307-9f46-87fa7890740b/SkeletonParty_Thumbnail_0.jpg";
const PRODUCT_URL = `https://www.minecraft.net/en-us/marketplace/pdp/yeggs/skeleton-party/${ID}`;
const START = "2026-10-16T17:00:00.000Z", END = "2026-11-02T18:00:00.000Z";
const NOW = Date.parse("2026-10-17T09:00:00Z");
const legacyKey = `${SALE}|33|${END}`;
const baseItem = {
  id: ID, title: "Skeleton Party", prices: [{ currencyId: CURRENCY, amount: 310 }],
  images: [{ Type: "Thumbnail", Url: IMAGE }],
  rawItem: { Id: ID, Title: { NEUTRAL: "Skeleton Party" }, DisplayProperties: { creatorName: "Yeggs", price: 310, skinPack: { count: 10 } } },
};
const baseSale = { id: SALE, title: "Skeleton Party", discountPercent: 33, startDate: START, endDate: END, items: [baseItem] };
const official = { title: "Skeleton Party", author: "Yeggs", image: IMAGE, url: PRODUCT_URL, price: 310, skinsCount: 10 };
const payload = { sales: { [SALE]: baseSale } };
const blank = () => ({ seenSales: {}, bestDiscounts: {} });
const earlyState = () => ({ seenSales: { [legacyKey]: "2026-10-15T17:14:32.672Z" }, bestDiscounts: { [ID]: 33 } });
const plan = (data = payload, state = blank(), extra = {}) => watcher.planNotifications(data, state, { now: NOW, metadata: async () => official, ...extra });
const field = (embed, name) => embed.fields.find((entry) => entry.name === name)?.value;

test("only recognized catalog responses can authorize cleanup, including an explicit empty sales list", () => {
  for (const valid of [payload, { sales: [] }, { sales: {} }, [], { data: [] }]) {
    assert.equal(watcher.recognizedSalesPayload(valid), true);
  }
  for (const invalid of [null, undefined, {}, { error: "upstream unavailable" }, "not JSON"]) {
    assert.equal(watcher.recognizedSalesPayload(invalid), false);
  }
});

test("captured Skeleton promotion includes exact image, creator, product link, reported percentage and unverified equal prices", async () => {
  const state = blank(), before = structuredClone(state);
  const result = await plan(payload, state);
  assert.equal(result.units.length, 1);
  const embed = result.units[0].embed;
  assert.equal(embed.title, "Skeleton Party");
  assert.equal(embed.url, PRODUCT_URL);
  assert.equal(embed.image.url, IMAGE);
  assert.match(embed.description, /Yeggs/);
  assert.match(embed.description, /10 skins/);
  assert.match(field(embed, "Reported promotion"), /33%/);
  assert.match(field(embed, "Price check"), /unverified/);
  assert.match(field(embed, "Available prices"), /Catalog \/ normal: \*\*310 Minecoins/);
  assert.match(field(embed, "Available prices"), /Promotion store: \*\*310 Minecoins/);
  assert.match(field(embed, "Bot history"), /First reported promotion/);
  assert.doesNotMatch(JSON.stringify(embed), /historical best/);
  assert.deepEqual(state, before);
});

test("official API metadata supplies missing cover, creator and full product URL", async () => {
  let calls = 0;
  const data = { sales: [{ ...baseSale, items: [{ id: ID, title: "Skeleton Party" }] }] };
  const result = await plan(data, blank(), { metadata: async (id) => { calls++; assert.equal(id, ID); return official; } });
  assert.equal(calls, 1);
  assert.equal(result.units[0].embed.image.url, IMAGE);
  assert.equal(result.units[0].embed.url, PRODUCT_URL);
  assert.match(result.units[0].embed.description, /Yeggs/);
  assert.match(field(result.units[0].embed, "Available prices"), /Official web listing \(US\): \*\*310/);
});

test("missing product artwork uses a labeled watcher thumbnail in alerts and refreshes", async () => {
  const data = { sales: [{ ...baseSale, items: [{ ...baseItem, images: [] }] }] };
  const current = await plan(data, blank(), { metadata: async () => ({ ...official, image: null }) });
  const embed = current.units[0].embed;
  assert.equal(Object.hasOwn(embed, "image"), false);
  assert.equal(embed.thumbnail.url, "attachment://minecraft-sales-avatar.png");
  assert.match(embed.footer.text, /Watcher artwork; product image unavailable/);
  assert.equal(embed.title, "Skeleton Party");
  assert.equal(embed.url, PRODUCT_URL);
  assert.match(field(embed, "Available prices"), /Official web listing \(US\): \*\*310/);
  assert.match(field(embed, "Price check"), /unverified/);
  const refreshed = watcher.retentionSnapshot(current, NOW).items[ID].embed;
  assert.deepEqual(refreshed.thumbnail, embed.thumbnail);
  assert.equal(Object.hasOwn(refreshed, "image"), false);
  assert.equal(refreshed.footer.text, embed.footer.text);
  const genuine = (await plan()).units[0].embed;
  assert.equal(genuine.image.url, IMAGE);
  assert.equal(Object.hasOwn(genuine, "thumbnail"), false);
});

test("future, ended and invalid promotions never fetch metadata, notify or alter history", async () => {
  for (const [sale, now] of [
    [baseSale, Date.parse(START) - 1], [baseSale, Date.parse(END)],
    [{ ...baseSale, startDate: null }, NOW], [{ ...baseSale, endDate: "invalid" }, NOW],
    [{ ...baseSale, startDate: END, endDate: START }, NOW],
  ]) {
    const state = earlyState(), before = structuredClone(state);
    const result = await plan({ sales: [sale] }, state, { now, metadata: async () => assert.fail("inactive metadata request") });
    assert.equal(result.units.length, 0);
    let writes = 0;
    await watcher.deliverNotifications(result, state, { post: async () => assert.fail("inactive post"), save: async () => writes++ });
    assert.equal(writes, 0);
    assert.deepEqual(state, before);
  }
  assert.equal(watcher.saleWindow(baseSale, Date.parse(START)).active, true);
});

test("an old premature alert is repaired once at the real start, preserving old state", async () => {
  const state = earlyState(), original = structuredClone(state);
  const result = await plan(payload, state);
  assert.equal(result.units.length, 1);
  let saved, posts = 0;
  await watcher.deliverNotifications(result, state, {
    webhook: "https://discord.example/webhook", now: NOW,
    post: async () => posts++, save: async (value) => { saved = structuredClone(value); },
  });
  assert.equal(posts, 1);
  assert.equal(saved.legacySeenSales[legacyKey], original.seenSales[legacyKey]);
  assert.equal(saved.bestDiscounts[ID], 33);
  assert.equal(Object.keys(saved.notifiedItems).length, 1);
  assert.equal((await plan(payload, saved)).units.length, 0);
  assert.deepEqual(state, original);
  const alreadyCorrect = { ...blank(), seenSales: { [legacyKey]: START } };
  assert.equal((await plan(payload, alreadyCorrect)).units.length, 0);
});

test("lower store prices are identified with the actual calculated reduction while keeping reported percent", async () => {
  const data = { sales: [{ ...baseSale, items: [{ ...baseItem, prices: [{ currencyId: CURRENCY, amount: 200 }] }] }] };
  const result = await plan(data);
  assert.match(field(result.units[0].embed, "Price check"), /35% below/);
  assert.match(field(result.units[0].embed, "Reported promotion"), /33%/);
  const unrelatedCurrency = { ...baseItem, prices: [{ currencyId: "some-other-token", amount: 10 }] };
  assert.equal(watcher.getItemInfo(unrelatedCurrency).storePrice, null);
});

test("all items fit Discord limits and only acknowledged batches are checkpointed after a failure", async () => {
  const items = Array.from({ length: 23 }, (_, index) => ({ ...baseItem, id: `${ID}-${index}`, title: `${"Long title ".repeat(35)} ${index}` }));
  const data = { sales: [{ ...baseSale, items }] };
  const result = await plan(data);
  const batches = watcher.batchNotifications(result.units);
  assert.ok(batches.length > 2);
  assert.equal(batches.flat().length, 23);
  for (const batch of batches) {
    assert.ok(batch.length <= 10);
    const message = watcher.discordPayload(batch);
    assert.equal(Object.hasOwn(message, "username"), false);
    assert.equal(Object.hasOwn(message, "avatar_url"), false);
    const embeds = message.embeds;
    const size = embeds.reduce((sum, embed) => sum + embed.title.length + embed.description.length + embed.footer.text.length + embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0), 0);
    assert.ok(size <= 6000);
    for (const embed of embeds) assert.ok(embed.title.length <= 256);
  }
  let calls = 0, saved;
  await assert.rejects(watcher.deliverNotifications(result, blank(), {
    webhook: "https://discord.example/webhook", now: NOW,
    post: async () => { if (++calls === 2) throw new Error("simulated delivery failure"); },
    save: async (state) => { saved = structuredClone(state); },
  }), /simulated delivery failure/);
  assert.equal(Object.keys(saved.notifiedItems).length, batches[0].length);
  assert.equal(saved.seenSales[legacyKey], undefined);
  const remaining = await plan(data, saved);
  assert.equal(remaining.units.length, 23 - batches[0].length);
  await watcher.deliverNotifications(remaining, saved, {
    webhook: "https://discord.example/webhook", now: NOW,
    post: async () => {}, save: async (state) => { saved = structuredClone(state); },
  });
  assert.equal((await plan(data, saved)).units.length, 0);
  assert.ok(saved.seenSales[legacyKey]);
});

test("major-sale pings require both a reported 75% discount and an actual comparable price reduction", async () => {
  const unit = (reported, normal, store) => ({ discount: reported, item: { normalPrice: normal, storePrice: store }, embed: {} });
  const verified = watcher.discordPayload([unit(80, 100, 20)]);
  assert.deepEqual(verified.allowed_mentions, { parse: ["everyone"] });
  assert.match(verified.content, /^@everyone /);
  for (const unqualified of [unit(90, 100, 100), unit(90, null, null), unit(70, 100, 20), unit(80, 100, 30)]) {
    const message = watcher.discordPayload([unqualified]);
    assert.deepEqual(message.allowed_mentions, { parse: [] });
    assert.doesNotMatch(message.content, /@everyone/);
  }
});

test("Discord 429 honors retry_after, requests acknowledgment and prevents unverified promotion pings", async () => {
  const result = await plan();
  const message = watcher.discordPayload(result.units);
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  const waits = [], seen = [], uploads = [];
  let encodes = 0;
  await watcher.postDiscord("https://discord.example/webhook?thread_id=123", message, {
    wait: async (ms) => waits.push(ms),
    encode: async () => { encodes++; return { body: Buffer.from("unchanged PNG bytes") }; },
    fetchFn: async (url, options) => {
      uploads.push(options.body);
      seen.push(url);
      return seen.length === 1
        ? new Response(JSON.stringify({ retry_after: 0.5 }), { status: 429 })
        : new Response(JSON.stringify({ id: "1561343633096052808", channel_id: "1557423972633808996", webhook_id: "1557423972633808997" }), { status: 200 });
    },
  });
  assert.deepEqual(waits, [500]);
  assert.equal(seen.length, 2);
  assert.equal(encodes, 1);
  assert.equal(uploads[0], uploads[1]);
  assert.equal(new URL(seen[1]).searchParams.get("wait"), "true");
  assert.equal(new URL(seen[1]).searchParams.get("thread_id"), "123");
});

test("dry-run is offline with a fixture, needs no webhook and cannot modify saved history", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "minecraft-watcher-test-"));
  try {
    const modulePath = path.join(temporary, "watcher.mjs"), fixturePath = path.join(temporary, "fixture.json"), statePath = path.join(temporary, "state.json");
    const journalPath = path.join(temporary, "journal.json"), snapshotPath = path.join(temporary, "snapshot.json");
    await fs.writeFile(modulePath, source);
    await fs.writeFile(fixturePath, JSON.stringify({ payload, metadata: { [ID]: official } }));
    const original = JSON.stringify(earlyState());
    await fs.writeFile(statePath, original);
    const env = { ...process.env, DRY_RUN: "true", WATCHER_STATE_FILE: statePath, DISCORD_RETENTION_FILE: journalPath, DISCORD_RETENTION_SNAPSHOT: snapshotPath };
    delete env.DISCORD_WEBHOOK_URL;
    const output = execFileSync(process.execPath, [modulePath, "--fixture", fixturePath, "--at", new Date(NOW).toISOString()], { env, encoding: "utf8" });
    const result = JSON.parse(output);
    assert.equal(result.dryRun, true);
    assert.equal(result.messages[0].embeds[0].image.url, IMAGE);
    assert.equal(await fs.readFile(statePath, "utf8"), original);
    await assert.rejects(fs.stat(journalPath), { code: "ENOENT" });
    const snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
    assert.equal(snapshot.destination, "minecraft");
    assert.equal(snapshot.items[ID].embed.image.url, IMAGE);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test("retention snapshot rechecks announced products, preserves price warnings and removes new-discovery claims", async () => {
  const first = await plan();
  const state = { ...blank(), schemaVersion: 2, notifiedItems: { [first.units[0].key]: START } };
  let calls = 0;
  const current = await plan(payload, state, { metadata: async () => { calls++; return official; } });
  assert.equal(current.units.length, 0);
  assert.equal(current.currentUnits.length, 1);
  assert.equal(calls, 1);
  const snapshot = watcher.retentionSnapshot(current, NOW);
  assert.deepEqual(snapshot.coverage, { "minecraft:catalog": true });
  assert.equal(snapshot.items[ID].scope, "minecraft:catalog");
  assert.equal(snapshot.items[ID].expires_at, END);
  assert.match(field(snapshot.items[ID].embed, "Price check"), /unverified/);
  assert.equal(field(snapshot.items[ID].embed, "Bot history"), undefined);
  assert.equal(Object.keys(watcher.retentionSnapshot(await plan(null), NOW).items).length, 0);
  const malformed = await plan({ sales: [{ ...baseSale, endDate: "unknown" }] });
  assert.equal(watcher.retentionSnapshot(malformed, NOW).coverage["minecraft:catalog"], false);
});

test("normal alerts and retention refreshes use the saved webhook profile while keeping product artwork", async () => {
  const current = await plan();
  const message = watcher.discordPayload(current.units);
  assert.equal(Object.hasOwn(message, "username"), false);
  assert.equal(Object.hasOwn(message, "avatar_url"), false);
  assert.equal(message.embeds[0].image.url, IMAGE);
  assert.equal(message.embeds[0].url, PRODUCT_URL);
  const snapshot = watcher.retentionSnapshot(current, NOW);
  assert.deepEqual(snapshot.identity, {
    content: "Current Minecraft Marketplace promotions. Check each item's price verification and dates.",
  });
  assert.equal(snapshot.items[ID].embed.image.url, IMAGE);
  assert.equal(snapshot.items[ID].embed.url, PRODUCT_URL);
});

test("acknowledged Minecraft deliveries register durable cleanup IDs without changing historical deduplication", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "minecraft-journal-test-"));
  try {
    const journalFile = path.join(temporary, "journal.json"), sourceState = blank(), current = await plan();
    let saved;
    await watcher.deliverNotifications(current, sourceState, {
      webhook: "https://discord.example/webhook", journalFile, now: NOW,
      post: async () => ({ id: "1561343633096052808", channel_id: "1557423972633808996", webhook_id: "1557423972633808997" }),
      save: async (value) => { saved = structuredClone(value); },
    });
    const journal = JSON.parse(await fs.readFile(journalFile, "utf8"));
    const message = journal.messages["1561343633096052808"];
    assert.equal(message.created_at, new Date(NOW).toISOString());
    assert.equal(message.message_id, "1561343633096052808");
    assert.equal(message.webhook_id, "1557423972633808997");
    assert.deepEqual(message.items, [{ key: ID, scope: "minecraft:catalog" }]);
    assert.deepEqual(message.replacement_ids, []);
    assert.equal((await plan(payload, saved)).units.length, 0);
    assert.deepEqual(sourceState, blank());
    const before = await fs.readFile(journalFile, "utf8");
    await assert.rejects(watcher.recordDiscordDelivery(journalFile, { id: "malformed" }, current.units, NOW), /valid message and channel/);
    assert.equal(await fs.readFile(journalFile, "utf8"), before);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test("a successful HTTP response without Discord IDs is not treated as acknowledged delivery", async () => {
  await assert.rejects(watcher.postDiscord("https://discord.example/webhook", {}, {
    fetchFn: async () => new Response(JSON.stringify({ id: "not-a-discord-id" }), { status: 200 }),
  }), /valid message and channel/);
});

test("a new Minecraft delivery must include a numeric webhook origin", async () => {
  for (const origin of [undefined, null, "invalid", "https://discord.com/api/webhooks/secret"]) {
    const ack = { id: "1561343633096052808", channel_id: "1557423972633808996", webhook_id: origin };
    assert.throws(() => watcher.validateDiscordAcknowledgement(ack), /valid message and channel IDs/);
  }
});

test("corrupt history fails instead of silently resending every promotion", async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "minecraft-state-test-"));
  try {
    const stateFile = path.join(temporary, "state.json");
    await fs.writeFile(stateFile, "{corrupt");
    await assert.rejects(watcher.readState(stateFile));
    assert.deepEqual(await watcher.readState(path.join(temporary, "missing.json")), blank());
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test("the largest available cover wins over smaller variants and unrelated screenshots", () => {
  const url = "https://example.com/large.png";
  const item = { images: [
    { Type: "Thumbnail", Url: IMAGE, Width: 300, Height: 220 },
    { Type: "Screenshot", Url: "https://example.com/screen.png", Width: 3800, Height: 2160 },
    { Type: "Thumbnail", Url: url, Width: 1500, Height: 1100 },
  ] };
  assert.equal(watcher.getItemInfo(item).image, url);
});

test("the shared image encoder passes bytes intact through Node without network access", async () => {
  const image = "https://raw.githubusercontent.com/TestDrivesAlpha/bedrock-marketplace-watcher/main/assets/eneba-avatar.png";
  const payload = { embeds: [{ thumbnail: { url: image } }] };
  const result = await watcher.discordBody(payload, "https://discord.invalid/");
  assert.match(result.headers["Content-Type"], /^multipart\/form-data/);
  assert.ok(result.body.includes(await fs.readFile(new URL("./assets/eneba-avatar.png", import.meta.url))));
  assert.ok(result.body.includes("attachment://art-0.png"));
  assert.equal(payload.embeds[0].thumbnail.url, image);
});
