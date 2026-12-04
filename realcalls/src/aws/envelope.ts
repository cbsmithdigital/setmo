// Envelope encryption for mask keys: KMS hands out a one-time data key, the key
// is encrypted locally with AES-256-GCM, and only the KMS-encrypted data key is
// stored beside it. Reading it back needs kms:Decrypt on the mask-keys KMS key
// (the viewer has it; the processor can only encrypt). The call id is bound in
// as encryption context, so a sealed key can't be swapped onto another call.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";

export type Sealed = { v: 1; encryptedDataKey: string; iv: string; tag: string; ciphertext: string };
type KmsLike = { send(command: GenerateDataKeyCommand | DecryptCommand): Promise<{ Plaintext?: Uint8Array; CiphertextBlob?: Uint8Array }> };

export interface Sealer {
  seal(plaintext: string, context: Record<string, string>): Promise<Sealed>;
  open(sealed: Sealed, context: Record<string, string>): Promise<string>;
}

const aad = (context: Record<string, string>) => Buffer.from(JSON.stringify(Object.entries(context).sort(([a], [b]) => a.localeCompare(b))));

export function kmsSealer(kms: KmsLike, keyId: string): Sealer {
  return {
    async seal(plaintext, context) {
      const dk = await kms.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: "AES_256", EncryptionContext: context }));
      if (!dk.Plaintext || !dk.CiphertextBlob) throw new Error("KMS returned no data key");
      const key = Buffer.from(dk.Plaintext);
      try {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(aad(context));
        const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        return { v: 1, encryptedDataKey: Buffer.from(dk.CiphertextBlob).toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
      } finally {
        key.fill(0);
      }
    },
    async open(sealed, context) {
      const dk = await kms.send(new DecryptCommand({ KeyId: keyId, CiphertextBlob: Buffer.from(sealed.encryptedDataKey, "base64"), EncryptionContext: context }));
      if (!dk.Plaintext) throw new Error("KMS returned no data key");
      const key = Buffer.from(dk.Plaintext);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
        decipher.setAAD(aad(context));
        decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
        return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8");
      } finally {
        key.fill(0);
      }
    },
  };
}
