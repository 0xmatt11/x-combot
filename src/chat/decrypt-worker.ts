import { Worker } from "node:worker_threads";
import type {
  ChatCipher,
  ConversationKeySet,
  DecryptEventsResult,
  EncryptMessageOptions,
  EncryptReplyOptions,
  LoadedChatIdentity,
  PreparedKeyChange,
  PublicKeyMaterial,
  RuntimeChatCipher,
  SendPayload,
  SigningKeyEntry,
} from "./cipher.js";

interface WorkerOk {
  id: number;
  ok: true;
  result: unknown;
}

interface WorkerErr {
  id: number;
  ok: false;
  error: string;
}

/**
 * Parent side of the decrypt worker. Encrypt, delete, and key rotation stay
 * on `inner`, which holds the identity used to send. Decrypt, signing-key
 * updates, and identity-binding checks are posted to the worker so they
 * cannot freeze the Activity reader or timers.
 */
export async function attachDecryptWorker(
  inner: ChatCipher,
  identity: { privateKeysB64: string; version: string; userId: string },
): Promise<RuntimeChatCipher & { close(): Promise<void> }> {
  const worker = new Worker(new URL("./cipher-worker.ts", import.meta.url), {
    execArgv: ["--import", "tsx"],
  });
  const host = new DecryptWorkerHost(worker);
  try {
    await host.request("init", {
      privateKeysB64: identity.privateKeysB64,
      version: identity.version,
      userId: identity.userId,
    });
  } catch (error) {
    await host.stop();
    throw error;
  }
  return new OffThreadCipher(inner, host);
}

export class DecryptWorkerHost {
  private nextId = 1;
  /** Set once the worker errors or exits. Later requests reject with this. */
  private dead: Error | undefined;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  /** One call at a time. The worker is single-threaded; the queue keeps order. */
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly worker: Worker) {
    worker.on("message", (message: WorkerOk | WorkerErr) => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error));
    });
    worker.on("error", (error) => {
      this.fail(error);
    });
    worker.on("exit", (code) => {
      this.fail(
        new Error(code === 0 ? "Decrypt worker exited" : `Decrypt worker exited (${code})`),
      );
    });
  }

  request(op: string, fields: Record<string, unknown>): Promise<unknown> {
    if (this.dead) return Promise.reject(this.dead);
    const run = this.tail.then(() => {
      if (this.dead) return Promise.reject(this.dead);
      return this.send(op, fields);
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private send(op: string, fields: Record<string, unknown>): Promise<unknown> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      if (this.dead) {
        reject(this.dead);
        return;
      }
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, op, ...fields });
      } catch (error) {
        this.pending.delete(id);
        const wrapped = error instanceof Error ? error : new Error(String(error));
        this.fail(wrapped);
        reject(this.dead ?? wrapped);
      }
    });
  }

  private fail(error: Error): void {
    if (!this.dead) this.dead = error;
    for (const pending of this.pending.values()) pending.reject(this.dead);
    this.pending.clear();
  }

  async stop(): Promise<void> {
    if (!this.dead) {
      try {
        await this.request("shutdown", {});
      } catch {
        // The worker is already gone.
      }
    }
    await this.worker.terminate();
  }
}

class OffThreadCipher implements RuntimeChatCipher {
  readonly decryptOffThread = true;
  readonly identity: LoadedChatIdentity | undefined;

  constructor(
    private readonly inner: ChatCipher,
    private readonly host: DecryptWorkerHost,
  ) {
    this.identity = inner.identity;
  }

  setSigningKeys(keys: SigningKeyEntry[]): Promise<void> {
    return this.host.request("setSigningKeys", { keys }).then(() => undefined);
  }

  decryptEvents(
    eventsB64: string[],
    signingKeys?: SigningKeyEntry[],
    conversationKeys?: ConversationKeySet,
  ): Promise<DecryptEventsResult> {
    return this.host.request("decryptEvents", {
      events: eventsB64,
      ...(signingKeys ? { signingKeys } : {}),
      ...(conversationKeys ? { conversationKeys } : {}),
    }) as Promise<DecryptEventsResult>;
  }

  verifyKeyBinding(
    identityPublicKey: string,
    signingPublicKey: string,
    identityPublicKeySignature: string,
  ): Promise<boolean> {
    return this.host.request("verifyKeyBinding", {
      identityPublicKey,
      signingPublicKey,
      signature: identityPublicKeySignature,
    }) as Promise<boolean>;
  }

  matchesRegisteredKey(publicKey: string): boolean {
    return this.inner.matchesRegisteredKey(publicKey);
  }

  loadedIdentity(): LoadedChatIdentity | undefined {
    return this.inner.loadedIdentity();
  }

  encryptMessage(conversationId: string, text: string, options?: EncryptMessageOptions): SendPayload {
    return this.inner.encryptMessage(conversationId, text, options);
  }

  encryptReply(conversationId: string, text: string, options?: EncryptReplyOptions): SendPayload {
    return this.inner.encryptReply(conversationId, text, options);
  }

  encryptStream(plaintext: Uint8Array, conversationKey: Uint8Array): Uint8Array {
    return this.inner.encryptStream(plaintext, conversationKey);
  }

  encryptedMediaSize(plaintextBytes: number): number {
    const size = this.inner.encryptedMediaSize;
    if (!size) throw new Error("This chat cipher cannot size media ciphertext.");
    return size.call(this.inner, plaintextBytes);
  }

  encryptMediaForMessage(params: Parameters<NonNullable<ChatCipher["encryptMediaForMessage"]>>[0]): Uint8Array {
    const seal = this.inner.encryptMediaForMessage;
    if (!seal) throw new Error("This chat cipher cannot seal media for a message.");
    return seal.call(this.inner, params);
  }

  decryptMediaForMessage(params: Parameters<NonNullable<ChatCipher["decryptMediaForMessage"]>>[0]): Uint8Array {
    const open = this.inner.decryptMediaForMessage;
    if (!open) throw new Error("This chat cipher cannot open media for a message.");
    return open.call(this.inner, params);
  }

  decryptStream(encrypted: Uint8Array, conversationKey: Uint8Array): Uint8Array {
    const decrypt = this.inner.decryptStream;
    if (!decrypt) throw new Error("This chat cipher cannot decrypt media.");
    return decrypt.call(this.inner, encrypted, conversationKey);
  }

  prepareMessageDelete(
    conversationId: string,
    sequenceIds: string[],
    deleteForAll: boolean,
  ): ReturnType<ChatCipher["prepareMessageDelete"]> {
    return this.inner.prepareMessageDelete(conversationId, sequenceIds, deleteForAll);
  }

  prepareConversationKeyChange(params: {
    conversationId: string;
    publicKeys: PublicKeyMaterial[];
  }): PreparedKeyChange {
    return this.inner.prepareConversationKeyChange(params);
  }

  signingPublicKey(): string {
    return this.inner.signingPublicKey();
  }

  close(): Promise<void> {
    return this.host.stop();
  }
}
