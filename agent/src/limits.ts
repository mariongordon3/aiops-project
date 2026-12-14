// Caps how many tools an investigation may call, so a looping model cannot run up cost.
export interface Cancellable { cancel: boolean | string }

export function createToolLimiter(max: number) {
  let calls = 0;
  return {
    get calls() { return calls; },
    check(event: Cancellable): void {
      calls += 1;
      if (calls > max) {
        event.cancel = `Tool call limit (${max}) reached. Stop calling tools and write your final answer from the evidence you already have.`;
      }
    },
  };
}
