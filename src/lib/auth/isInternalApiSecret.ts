import {
  INTERNAL_API_SECRET,
  INTERNAL_API_SECRET_PREVIOUS,
} from "lib/config/env.config";
import secretsMatch from "lib/crypto/secretsMatch";

/**
 * Whether a key is the internal service secret. While the secret is rotated,
 * the value being retired (`INTERNAL_API_SECRET_PREVIOUS`) is accepted too, so
 * services that pick up the new value at different times are never refused.
 * Every configured value is compared, so the time taken does not reveal which
 * one matched
 * @param key - The presented key, without a `Bearer ` prefix
 * @param secrets - The accepted values, for tests
 */
const isInternalApiSecret = (
  key: string,
  secrets: ReadonlyArray<string | undefined> = [
    INTERNAL_API_SECRET,
    INTERNAL_API_SECRET_PREVIOUS,
  ],
): boolean => {
  let matched = false;
  for (const secret of secrets) {
    if (secret && secretsMatch(key, secret)) matched = true;
  }
  return matched;
};

export default isInternalApiSecret;
