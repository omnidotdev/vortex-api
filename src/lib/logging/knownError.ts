/**
 * An error the log can tell apart: `describeError` prints its name and the HTTP
 * status behind it, never its message
 * @param name - The name the log shows, such as `RunTimedOut`
 * @param message - The message for callers
 * @param status - HTTP status of the response behind it
 */
const knownError = (name: string, message: string, status?: number): Error =>
  Object.assign(new Error(message), {
    name,
    // not `status`, which callers and the server read as the answer's own
    ...(status !== undefined && { response: { status } }),
  });

export default knownError;
