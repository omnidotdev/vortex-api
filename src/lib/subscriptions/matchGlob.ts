/**
 * Match a subscription glob pattern exactly as the worker's event router does
 * (case-sensitive, `*` matches any run of characters), so a redelivery can
 * only send what the live router would have sent.
 */
const matchGlob = (pattern: string, value: string): boolean => {
  if (pattern === "*") return true;

  const regexPattern = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");

  return new RegExp(`^${regexPattern}$`).test(value);
};

export default matchGlob;
