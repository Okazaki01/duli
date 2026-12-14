import type { EventBus } from "./event-bus";
export function startEventDispatcher(bus: () => Promise<EventBus> | EventBus) {
  let stopped = false,
    timer: NodeJS.Timeout | undefined,
    running: Promise<void> | undefined,
    currentBus: EventBus | undefined;
  const tick = () => {
    if (stopped) return;
    let delay = 1000;
    running = (async () => {
      try {
        currentBus=await bus();
        if(stopped)return;
        const result = await currentBus.dispatch(32);
        if (result.delivered) delay = 50;
      } catch {
      } finally {
        running = undefined;
        if (!stopped) {
          timer = setTimeout(tick, delay);
          timer.unref();
        }
      }
    })();
  };
  timer = setTimeout(tick, 10);
  timer.unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    currentBus?.stopDispatch();
    await running;
  };
}
