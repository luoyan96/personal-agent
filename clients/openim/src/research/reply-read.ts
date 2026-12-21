import { transientReadFailure } from "./read-errors";
import { assertRequestActive, withRequestDeadline } from "./request-deadline";

// Progress and detail snapshots can briefly fail during service contention.
// Retry only the read, once, before replacing the visible snapshot with an error.
export async function readReply<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal) {
  assertRequestActive(signal);
  try {
    return await read(signal);
  } catch (failure) {
    if (signal.aborted || !transientReadFailure(failure)) throw failure;
    return withRequestDeadline(async retrySignal => {
      await new Promise<void>(resolve => setTimeout(resolve, 500));
      assertRequestActive(retrySignal);
      return read(retrySignal);
    }, 6000, signal);
  }
}
