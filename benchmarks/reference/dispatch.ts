import { setTimeout as delay } from "node:timers/promises";

export async function waitForDispatch(
  deadline: number,
  now = () => performance.now(),
  sleep: (ms: number) => Promise<void> = delay,
) {
  // A timer may wake before its deadline on the performance clock.
  for (;;) {
    const remainder = deadline - now();
    if (remainder <= 0) return;
    await sleep(Math.ceil(remainder));
  }
}
