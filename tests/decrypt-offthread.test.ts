import { generateKeyPairSync } from "node:crypto";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DecryptEventsResult,
  LoadedChatIdentity,
  RuntimeChatCipher,
  SigningKeyEntry,
} from "../src/chat/cipher.js";
import { attachDecryptWorker, DecryptWorkerHost } from "../src/chat/decrypt-worker.js";
import {
  blobsNeedingFullKeys,
  decryptErrorNeedsFullKeyList,
  mergeDecryptFallback,
  subsetCanFallBack,
} from "../src/chat/decrypt-fallback.js";
import type { ChatHttp, RawChatEventsPage } from "../src/chat/http.js";
import { watermarkKey } from "../src/chat/ids.js";
import { generateIdentity } from "../src/chat/identity.js";
import { wrapCipher } from "../src/chat/wasm-engine.js";
import { saveRemoteKeyCache, type CachedRemoteUser } from "../src/chat/remote-key-cache.js";
import { ChatService } from "../src/chat/service.js";
import { selectSigningKeys } from "../src/chat/signing-subset.js";
import type { RemotePublicKey } from "../src/chat/wire.js";
import { Store } from "../src/store.js";

const GROUP = "g1800623949174460441";
const ECDSA = "Crypto error: Signature verification failed: ECDSA mismatch: key_version=1";

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores) store.close();
  stores.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function user(id: string): CachedRemoteUser {
  const key: RemotePublicKey = {
    userId: id,
    publicKeyVersion: "1",
    publicKey: `pk-${id}`,
    signingPublicKey: `sk-${id}`,
    identityPublicKeySignature: `sig-${id}`,
  };
  return {
    fetchedAt: Date.now(),
    keys: [key],
    signing: [
      {
        userId: id,
        publicKeyVersion: "1",
        publicKey: `sk-${id}`,
        identityPublicKey: `pk-${id}`,
        identityPublicKeySignature: `sig-${id}`,
      },
    ],
  };
}

class RecordingCipher implements RuntimeChatCipher {
  readonly calls: string[][] = [];
  error: string | undefined;

  setSigningKeys(_keys?: SigningKeyEntry[]): void | Promise<void> {}
  verifyKeyBinding(): boolean | Promise<boolean> {
    return true;
  }
  matchesRegisteredKey(): boolean {
    return false;
  }
  loadedIdentity(): LoadedChatIdentity | undefined {
    return undefined;
  }
  decryptEvents(eventsB64: string[], signingKeys?: SigningKeyEntry[]): DecryptEventsResult | Promise<DecryptEventsResult> {
    this.calls.push((signingKeys ?? []).map((key) => key.userId));
    if (this.error) {
      const errors: Record<string, string> = {};
      eventsB64.forEach((blob, index) => {
        errors[String(index)] = this.error!;
      });
      return { messages: [], errors };
    }
    return {
      messages: eventsB64.map((blob) => ({
        event: {
          type: "message",
          id: "plain",
          senderId: "member-a",
          content: { text: "hi" },
        },
        originalB64: blob,
      })),
      errors: {},
    };
  }
  encryptMessage() {
    return { messageId: "m", encryptedContent: "c", encodedEventSignature: "s" };
  }
  encryptReply() {
    return this.encryptMessage();
  }
  encryptStream(plaintext: Uint8Array) {
    return plaintext;
  }
  prepareMessageDelete() {
    return {
      messageId: "d",
      encodedMessageEventDetail: "d",
      signature: "s",
      signatureVersion: "1",
      publicKeyVersion: "1",
    };
  }
  prepareConversationKeyChange(params: { conversationId: string }) {
    return {
      conversationId: params.conversationId,
      conversationKeyVersion: "1",
      participantKeys: [],
      actionSignatures: [],
    };
  }
  signingPublicKey(): string {
    return "bot";
  }
}

class OffThreadRecordingCipher extends RecordingCipher {
  readonly decryptOffThread = true;
  readonly versions: string[][] = [];

  override setSigningKeys(keys: SigningKeyEntry[]): Promise<void> {
    return Promise.resolve().then(() => {
      this.versions.push(keys.map((key) => `${key.userId}:${key.publicKeyVersion}`));
    });
  }

  override verifyKeyBinding(): Promise<boolean> {
    return Promise.resolve(true);
  }

  override decryptEvents(eventsB64: string[], signingKeys?: SigningKeyEntry[]): DecryptEventsResult {
    const versions = (signingKeys ?? []).map((key) => key.publicKeyVersion);
    this.calls.push((signingKeys ?? []).map((key) => key.userId));
    if (!versions.includes("fresh")) {
      const errors: Record<string, string> = {};
      eventsB64.forEach((_blob, index) => {
        errors[String(index)] = ECDSA;
      });
      return { messages: [], errors };
    }
    return {
      messages: eventsB64.map((blob) => ({
        event: { type: "message", id: "plain", senderId: "member-a", content: { text: "hi" } },
        originalB64: blob,
      })),
      errors: {},
    };
  }
}

class Http implements ChatHttp {
  readonly keyGets: string[] = [];
  memberIds = ["member-a", "member-b"];
  page: RawChatEventsPage = { data: [] };
  keys = new Map<string, RemotePublicKey[]>();
  async getConversationEvents(): Promise<RawChatEventsPage> {
    return this.page;
  }
  async getMemberIds(): Promise<string[]> {
    return this.memberIds;
  }
  async getUserPublicKeys(userId: string): Promise<RemotePublicKey[]> {
    this.keyGets.push(userId);
    return this.keys.get(userId) ?? [];
  }
  async sendChatMessage() {
    return { messageId: "m" };
  }
  async deleteChatMessages() {
    return { deleted: true };
  }
  async addConversationKeys(): Promise<void> {}
  async addUserPublicKey() {
    return {};
  }
  async uploadChatMedia() {
    return "hash";
  }
}

function service(cipher: RuntimeChatCipher & { calls: string[][] }, http: Http, now = Date.now()) {
  const dir = mkdtempSync(path.join(tmpdir(), "decrypt-offthread-"));
  dirs.push(dir);
  const cache = path.join(dir, "chat-remote-keys.json");
  const users = new Map<string, CachedRemoteUser>([
    ["member-a", user("member-a")],
    ["member-b", user("member-b")],
    ["outsider", user("outsider")],
  ]);
  saveRemoteKeyCache(cache, { users, conversations: new Map() });
  for (const [id, cached] of users) http.keys.set(id, cached.keys);
  const store = new Store(":memory:");
  stores.push(store);
  store.authorizeChat(GROUP);
  store.mute(GROUP, "muted-1", now + 86_400_000);
  return new ChatService(http, cipher, store, { remoteKeyCachePath: cache, now: () => now });
}

describe("signing key subset", () => {
  it("keeps only the requested users, in order, once each", () => {
    const byUser = new Map<string, SigningKeyEntry[]>([
      ["a", [entry("a", "1"), entry("a", "2")]],
      ["b", [entry("b", "1")]],
    ]);
    expect(selectSigningKeys(byUser, ["b", "a", "b", "missing"]).map((key) => key.userId)).toEqual([
      "b",
      "a",
      "a",
    ]);
  });

  it("passes member keys plus the page sender, not the rest of the cache", async () => {
    const cipher = new RecordingCipher();
    const http = new Http();
    http.page = {
      data: [
        {
          id: "100",
          sender_id: "member-a",
          sequence_id: "100",
          encoded_event: "blob-a",
          created_at: "2026-11-29T00:00:00.000Z",
          conversation_id: GROUP,
        },
      ],
    };
    const chat = service(cipher, http);
    await chat.pullNew(GROUP, "1", 50);
    expect(cipher.calls.length).toBeGreaterThan(0);
    for (const call of cipher.calls) {
      expect(new Set(call)).toEqual(new Set(["member-a", "member-b"]));
      expect(call).not.toContain("outsider");
    }
  });
});

describe("negative decrypt cache", () => {
  it("skips a repeat verification failure and still returns sender and sequence", async () => {
    const cipher = new RecordingCipher();
    cipher.error = ECDSA;
    const http = new Http();
    http.memberIds = ["member-a", "muted-1"];
    http.page = {
      data: [
        {
          id: "evt-mute",
          sender_id: "muted-1",
          sequence_id: "2123387719409668096",
          encoded_event: "blob-mute",
          created_at: "2026-11-29T00:00:00.000Z",
          conversation_id: GROUP,
        },
      ],
    };
    const chat = service(cipher, http);
    const first = await chat.pullNew(GROUP, "1", 50);
    expect(first.events[0]).toMatchObject({
      senderId: "muted-1",
      sequenceId: "2123387719409668096",
    });
    const decrypts = cipher.calls.length;
    const fetches = http.keyGets.length;
    expect(decrypts).toBeGreaterThan(0);

    const second = await chat.pullNew(GROUP, "1", 50);
    expect(cipher.calls.length).toBe(decrypts);
    expect(http.keyGets.length).toBe(fetches);
    expect(second.events[0]).toMatchObject({
      senderId: "muted-1",
      sequenceId: "2123387719409668096",
    });
  });
});

describe("full key list fallback", () => {
  it("retries only no-matching-key and verification errors", () => {
    expect(decryptErrorNeedsFullKeyList("signature missing or no matching signing key")).toBe(true);
    expect(decryptErrorNeedsFullKeyList("ECDSA mismatch: key_version=1")).toBe(true);
    expect(
      decryptErrorNeedsFullKeyList("Conversation key version 9 is not in available versions"),
    ).toBe(false);
    expect(subsetCanFallBack([entry("a", "1")], [entry("a", "1"), entry("b", "1")])).toBe(true);
    expect(subsetCanFallBack(undefined, [entry("a", "1")])).toBe(false);
    const first: DecryptEventsResult = {
      messages: [{ event: { type: "message" }, originalB64: "ok" }],
      errors: { "1": "no matching signing key" },
    };
    const second: DecryptEventsResult = {
      messages: [{ event: { type: "message", id: "recovered" }, originalB64: "bad" }],
      errors: {},
    };
    const merged = mergeDecryptFallback(["ok", "bad"], first, second, ["bad"]);
    expect(merged.messages.map((message) => message.originalB64).sort()).toEqual(["bad", "ok"]);
    expect(merged.errors).toEqual({});
    expect(blobsNeedingFullKeys(["ok", "bad"], { "1": "no matching signing key" })).toEqual(["bad"]);
  });
});

describe("refreshed keys on the worker path", () => {
  it("waits for the new binding before the signature retry", async () => {
    const cipher = new OffThreadRecordingCipher();
    const http = new Http();
    http.page = {
      data: [
        {
          id: "100",
          sender_id: "member-a",
          sequence_id: "100",
          encoded_event: "blob-a",
          created_at: "2026-11-29T00:00:00.000Z",
          conversation_id: GROUP,
        },
      ],
    };
    const chat = service(cipher, http);
    const fresh = user("member-a");
    fresh.keys[0]!.publicKeyVersion = "fresh";
    http.keys.set("member-a", fresh.keys);
    const pulled = await chat.pullNew(GROUP, "1", 50);
    expect(pulled.events[0]?.text).toBe("hi");
    const retry = cipher.calls.at(-1) ?? [];
    expect(retry).toContain("member-a");
    expect(cipher.versions.some((row) => row.some((mark) => mark.endsWith(":fresh")))).toBe(true);
  });
});

describe("decrypt worker", () => {
  it("rejects later calls immediately after the worker exits", async () => {
    const worker = new Worker(
      `const { parentPort } = require("node:worker_threads");
       parentPort.on("message", () => process.exit(1));`,
      { eval: true },
    );
    const host = new DecryptWorkerHost(worker);
    await expect(rejectsSoon(host.request("decryptEvents", {}))).rejects.toThrow(/exited/);
    await expect(rejectsSoon(host.request("decryptEvents", {}))).rejects.toThrow(/exited/);
    await rejectsSoon(host.stop());
  });

  it("does not block the main thread for a decrypt with 1,500 keys", async () => {
    const identity = await generateIdentity("2102775573999235073");
    const opened = wrapCipher(identity.chat, {
      userId: identity.file.user_id,
      version: identity.file.version,
      publicKey: identity.file.public_key,
    });
    const cipher = await attachDecryptWorker(opened, {
      privateKeysB64: identity.file.private_keys_b64,
      version: identity.file.version,
      userId: identity.file.user_id,
    });
    try {
      const keys = Array.from({ length: 1_500 }, (_, index) => realKey(index));
      await cipher.setSigningKeys(keys);
      let maxGap = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
      }, 5);
      await cipher.decryptEvents(["not-a-real-event"], keys);
      clearInterval(timer);
      expect(maxGap).toBeLessThan(50);
    } finally {
      await cipher.close();
    }
  }, 120_000);
});

function rejectsSoon<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("decrypt worker request hung")), 1_000);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function entry(userId: string, version: string): SigningKeyEntry {
  return {
    userId,
    publicKeyVersion: version,
    publicKey: `pk-${userId}-${version}`,
    identityPublicKey: `id-${userId}-${version}`,
    identityPublicKeySignature: `sig-${userId}-${version}`,
  };
}

function realKey(index: number): SigningKeyEntry {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return {
    userId: String(1_000_000_000 + index),
    publicKeyVersion: "1",
    publicKey: spki,
    identityPublicKey: spki,
    identityPublicKeySignature: Buffer.alloc(64, index % 255).toString("base64"),
  };
}
