// Thin wrapper over the AWS SDK for JavaScript v3 modular client (`@aws-sdk/client-pinpoint-sms-voice-v2`,
// the End User Messaging SMS API). Authentication is the default credential chain (the task IAM role in
// AWS; no keys, no secrets, nothing in config). Everything vendor-shaped stays in this file; the adapter
// sees only `EumSmsClientLike`.
import { PinpointSMSVoiceV2Client, SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { awsTimeout, SEND_TIMEOUT_MS, withinLimit } from '../time-limit.ts';

/** The `SendTextMessage` input the adapter uses (a structural subset of `SendTextMessageCommandInput`). */
export interface EumSmsSendInput {
  DestinationPhoneNumber: string;
  OriginationIdentity: string;
  MessageBody: string;
  MessageType: 'TRANSACTIONAL' | 'PROMOTIONAL';
  ConfigurationSetName?: string;
}

export interface EumSmsClientLike {
  sendTextMessage(input: EumSmsSendInput): Promise<{ messageId: string }>;
}

/** The part of `PinpointSMSVoiceV2Client` that `wrapEumSms` needs. */
export interface EumSmsSender {
  send(command: SendTextMessageCommand, options: { abortSignal: AbortSignal }): Promise<{ MessageId?: string | undefined }>;
}

/** A send that has no answer after `timeoutMs` throws an error named `timeout`; the message may have been taken. */
export function wrapEumSms(sdk: EumSmsSender, timeoutMs: number = SEND_TIMEOUT_MS): EumSmsClientLike {
  return {
    async sendTextMessage(input) {
      const res = await withinLimit(timeoutMs, (abortSignal) => sdk.send(new SendTextMessageCommand(input), { abortSignal }), awsTimeout);
      if (!res.MessageId) throw new Error('End User Messaging accepted the message but returned no MessageId');
      return { messageId: res.MessageId };
    },
  };
}

/** The SDK client. One attempt per send: an SDK retry after a lost response could send the SMS twice (SendTextMessage has no idempotency key). */
export function eumSmsSdkClient(opts: { region: string }): PinpointSMSVoiceV2Client {
  return new PinpointSMSVoiceV2Client({ region: opts.region, maxAttempts: 1 });
}

/** Builds the client without a network call; credentials are resolved lazily by the default chain. */
export function createEumSmsClient(opts: { region: string; timeoutMs?: number }): EumSmsClientLike {
  return wrapEumSms(eumSmsSdkClient(opts), opts.timeoutMs);
}
