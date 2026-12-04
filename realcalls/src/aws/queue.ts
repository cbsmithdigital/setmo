// The processing queue. Messages carry ids only, never call content.
import { SendMessageCommand } from "@aws-sdk/client-sqs";

export type QueueMessage = { customerId: string; callId: string; inboxKey: string };
type SqsLike = { send(command: SendMessageCommand): Promise<unknown> };

export function makeQueue(sqs: SqsLike, queueUrl: string) {
  return {
    async send(msg: QueueMessage): Promise<void> {
      await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(msg) }));
    },
  };
}
export type Queue = ReturnType<typeof makeQueue>;
