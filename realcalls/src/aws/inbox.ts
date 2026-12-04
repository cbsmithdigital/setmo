// The inbox: raw calls waiting to be processed (and recordings waiting for
// Transcribe), in the KMS-encrypted, unversioned bucket that expires objects
// after a day. A processed call's object is deleted right away.
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Turn } from "../mask/types";
import type { CallMeta } from "../pipeline/types";

/** What intake writes and the processor reads. */
export type RawCall = { meta: CallMeta; turns: Turn[] };
/** A recording's call details while Transcribe works on it. */
export type PendingRecording = { meta: CallMeta; recordingKey: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type S3Like = { send(command: PutObjectCommand | GetObjectCommand | DeleteObjectCommand): Promise<any> };

export const inboxKey = (customerId: string, callId: string) => `calls/${customerId}/${callId}.json`;
export const pendingKey = (customerId: string, callId: string) => `pending/${customerId}/${callId}.json`;

export function makeInbox(s3: S3Like, bucket: string) {
  const putJson = async (key: string, value: unknown) => {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: JSON.stringify(value), ContentType: "application/json" }));
  };
  const getJson = async <T>(key: string): Promise<T> => {
    const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await r.Body.transformToString("utf-8")) as T;
  };
  return {
    putJson,
    getJson,
    /** A recording, as downloaded from a phone system. */
    async putBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: contentType }));
    },
    put: (key: string, call: RawCall) => putJson(key, call),
    get: (key: string) => getJson<RawCall>(key),
    async delete(key: string): Promise<void> {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}
export type Inbox = ReturnType<typeof makeInbox>;

/** A presigned PUT for a recording (5 minutes). Needs a real S3 client. */
export function presignRecordingPut(s3: S3Client, bucket: string, key: string, contentType: string): Promise<string> {
  return getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 300 });
}
