import { parentPort } from "node:worker_threads";
import type { ConversationKeySet, DecryptEventsResult, SigningKeyEntry } from "./cipher.js";
import {
  blobsNeedingFullKeys,
  mergeDecryptFallback,
  subsetCanFallBack,
} from "./decrypt-fallback.js";
import { mergeConversationKeySets } from "./conversation-keys.js";
import { createWasmChat, importIdentity, wrapCipher } from "./wasm-engine.js";
import type { ChatCipher } from "./cipher.js";

/**
 * chat-xdk 0.5.0 `decryptEvents` verifies every signing key it is given, about
 * 0.78ms each, on every call, whether there is one message or a page.
 * `setSigningKeys` only fills the list used when the argument is omitted. It
 * does not cache that verification. This thread owns that work.
 *
 * chat-xdk 0.7.x (not upgraded; this process stays on 0.5.0) still runs the
 * same identity-binding check for stored keys as for keys passed on the call.
 * A key whose binding fails is left out (`rejected_signing_keys`). Decrypt
 * filters to the sender. `setCacheKeys` caches conversation keys, not
 * signing-key ECDSA verification. A smaller per-call list is still required
 * on 0.5.0, which is why the parent passes a subset and this thread retries
 * with the full cache only after a no-matching-key or verification error.
 */

interface InitMessage {
  id: number;
  op: "init";
  privateKeysB64: string;
  version: string;
  userId: string;
}

interface SetKeysMessage {
  id: number;
  op: "setSigningKeys";
  keys: SigningKeyEntry[];
}

interface DecryptMessage {
  id: number;
  op: "decryptEvents";
  events: string[];
  signingKeys?: SigningKeyEntry[];
  conversationKeys?: ConversationKeySet;
}

interface VerifyMessage {
  id: number;
  op: "verifyKeyBinding";
  identityPublicKey: string;
  signingPublicKey: string;
  signature: string;
}

interface ShutdownMessage {
  id: number;
  op: "shutdown";
}

type WorkerRequest = InitMessage | SetKeysMessage | DecryptMessage | VerifyMessage | ShutdownMessage;

let cipher: ChatCipher | undefined;
let fullKeys: SigningKeyEntry[] = [];

async function handle(message: WorkerRequest): Promise<unknown> {
  if (message.op === "init") {
    const chat = await createWasmChat();
    importIdentity(chat, message.privateKeysB64, message.version);
    chat.setCacheKeys(true);
    chat.setIdentity(message.userId, message.version);
    cipher = wrapCipher(chat, {
      userId: message.userId,
      version: message.version,
      publicKey: "",
    });
    return { ready: true };
  }
  if (!cipher) throw new Error("Decrypt worker is not initialized.");
  if (message.op === "setSigningKeys") {
    fullKeys = message.keys;
    cipher.setSigningKeys(message.keys);
    return { count: message.keys.length };
  }
  if (message.op === "verifyKeyBinding") {
    return cipher.verifyKeyBinding(
      message.identityPublicKey,
      message.signingPublicKey,
      message.signature,
    );
  }
  if (message.op === "shutdown") {
    fullKeys = [];
    cipher = undefined;
    return { stopped: true };
  }
  return decryptOffThread(cipher, message);
}

function decryptOffThread(active: ChatCipher, message: DecryptMessage): DecryptEventsResult {
  const subset = message.signingKeys;
  const prior = message.conversationKeys;
  if (!subsetCanFallBack(subset, fullKeys)) {
    const keys = subset && subset.length > 0 ? subset : fullKeys.length > 0 ? fullKeys : undefined;
    return active.decryptEvents(message.events, keys, prior) as DecryptEventsResult;
  }
  const first = active.decryptEvents(message.events, subset, prior) as DecryptEventsResult;
  const failed = blobsNeedingFullKeys(message.events, first.errors);
  if (failed.length === 0) return first;
  const second = active.decryptEvents(
    failed,
    fullKeys,
    mergeConversationKeySets(prior, first.conversationKeys),
  ) as DecryptEventsResult;
  return mergeDecryptFallback(message.events, first, second, failed);
}

const port = parentPort;
if (!port) throw new Error("cipher-worker must run as a worker thread.");

port.on("message", (message: WorkerRequest) => {
  void handle(message)
    .then((result) => {
      port.postMessage({ id: message.id, ok: true, result });
    })
    .catch((error: unknown) => {
      const text = error instanceof Error ? error.message : "decrypt worker failed";
      port.postMessage({ id: message.id, ok: false, error: text });
    });
});
