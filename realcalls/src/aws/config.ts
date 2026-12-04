// Secrets (Secrets Manager) and settings (SSM), cached for five minutes per
// warm Lambda so a burst of requests doesn't re-fetch them.
import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GetParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";

const TTL = 5 * 60_000;
const cache = new Map<string, { value: string; at: number }>();

async function cached(key: string, load: () => Promise<string>): Promise<string> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await load();
  cache.set(key, { value, at: Date.now() });
  return value;
}

export function secretValue(client: SecretsManagerClient, arn: string): Promise<string> {
  return cached(`secret:${arn}`, async () => {
    const r = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    if (!r.SecretString) throw new Error("secret has no value");
    return r.SecretString;
  });
}

export function parameterValue(client: SSMClient, name: string): Promise<string> {
  return cached(`param:${name}`, async () => {
    const r = await client.send(new GetParameterCommand({ Name: name }));
    if (!r.Parameter?.Value) throw new Error("parameter has no value");
    return r.Parameter.Value;
  });
}
