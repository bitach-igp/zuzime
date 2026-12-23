// Thin wrapper over the AWS SDK for JavaScript v3 modular client (SESv2). Authentication is the
// default credential chain (the task IAM role in AWS; no keys, no secrets, nothing in config).
// Everything vendor-shaped stays in this file; the adapter sees only `SesClientLike`.
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { awsTimeout, SEND_TIMEOUT_MS, withinLimit } from '../time-limit.ts';

interface SesContent {
  Data: string;
  Charset?: string;
}

/** The SESv2 `SendEmail` input the adapter uses (a structural subset of `SendEmailCommandInput`). */
export interface SesSendInput {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  Content: { Simple: { Subject: SesContent; Body: { Html: SesContent; Text?: SesContent } } };
  EmailTags: { Name: string; Value: string }[];
  ConfigurationSetName?: string;
}

export interface SesClientLike {
  sendEmail(input: SesSendInput): Promise<{ messageId: string }>;
}

/** The part of `SESv2Client` that `wrapSesV2` needs. */
export interface SesV2Sender {
  send(command: SendEmailCommand, options: { abortSignal: AbortSignal }): Promise<{ MessageId?: string | undefined }>;
}

/** A send that has no answer after `timeoutMs` throws an error named `timeout`; the message may have been taken. */
export function wrapSesV2(sdk: SesV2Sender, timeoutMs: number = SEND_TIMEOUT_MS): SesClientLike {
  return {
    async sendEmail(input) {
      const res = await withinLimit(timeoutMs, (abortSignal) => sdk.send(new SendEmailCommand(input), { abortSignal }), awsTimeout);
      if (!res.MessageId) throw new Error('SES accepted the message but returned no MessageId');
      return { messageId: res.MessageId };
    },
  };
}

/** The SDK client. One attempt per send: an SDK retry after a lost response could send the email twice (SendEmail has no idempotency key). */
export function sesV2Client(opts: { region: string }): SESv2Client {
  return new SESv2Client({ region: opts.region, maxAttempts: 1 });
}

/** Builds the client without a network call; credentials are resolved lazily by the default chain. */
export function createSesClient(opts: { region: string; timeoutMs?: number }): SesClientLike {
  return wrapSesV2(sesV2Client(opts), opts.timeoutMs);
}
