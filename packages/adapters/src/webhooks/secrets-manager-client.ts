// Thin wrapper over the AWS SDK for JavaScript v3 Secrets Manager client. Authentication is the default credential chain
// (the task IAM role in AWS; no keys in config). Everything vendor-shaped stays in this file; the adapter sees only
// `SecretsClientLike` and, of an error, its name.
import { CreateSecretCommand, DeleteSecretCommand, DescribeSecretCommand, GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient, UpdateSecretVersionStageCommand } from '@aws-sdk/client-secrets-manager';

/** One call with its retries ends inside this, well inside a delivery's lease. */
const CALL_DEADLINE_MS = 3_000;

export interface SecretsClientLike {
  /** `KmsKeyId` is the key the secret is kept under; its later versions stay under it. */
  createSecret(input: { Name: string; SecretString: string; KmsKeyId: string }): Promise<unknown>;
  /** The version labelled AWSCURRENT. */
  getSecretValue(input: { SecretId: string }): Promise<{ VersionId?: string | undefined; SecretString?: string | undefined }>;
  putSecretValue(input: { SecretId: string; SecretString: string; VersionStages: string[] }): Promise<{ VersionId?: string | undefined }>;
  /** Fails unless the label is on `RemoveFromVersionId`. */
  updateSecretVersionStage(input: { SecretId: string; VersionStage: string; MoveToVersionId: string; RemoveFromVersionId: string }): Promise<unknown>;
  deleteSecret(input: { SecretId: string; RecoveryWindowInDays: number }): Promise<unknown>;
  describeSecret(input: { SecretId: string }): Promise<{ DeletedDate?: Date | undefined }>;
}

type SecretsCommand = CreateSecretCommand | GetSecretValueCommand | PutSecretValueCommand | UpdateSecretVersionStageCommand | DeleteSecretCommand | DescribeSecretCommand;

/** The part of `SecretsManagerClient` that `wrapSecretsManager` needs. */
export interface SecretsManagerSender {
  send(command: SecretsCommand, options: { abortSignal: AbortSignal }): Promise<object>;
}

export function wrapSecretsManager(sdk: SecretsManagerSender): SecretsClientLike {
  const send = (command: SecretsCommand): Promise<object> => sdk.send(command, { abortSignal: AbortSignal.timeout(CALL_DEADLINE_MS) });
  return {
    createSecret: (input) => send(new CreateSecretCommand(input)),
    getSecretValue: (input) => send(new GetSecretValueCommand(input)),
    putSecretValue: (input) => send(new PutSecretValueCommand(input)),
    updateSecretVersionStage: (input) => send(new UpdateSecretVersionStageCommand(input)),
    deleteSecret: (input) => send(new DeleteSecretCommand(input)),
    describeSecret: (input) => send(new DescribeSecretCommand(input)),
  };
}

/** Builds the client without a network call; credentials are resolved lazily by the default chain. */
export function createSecretsManagerClient(opts: { region: string }): SecretsClientLike {
  return wrapSecretsManager(new SecretsManagerClient({ region: opts.region }));
}
