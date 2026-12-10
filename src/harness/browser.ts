import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserAnswer, BrowserAsk, BrowserCancel, BrowserOperation } from "../browser/bridge";

type Reply = BrowserAnswer["reply"];
type BrowserTransport = (operation: BrowserOperation, signal: AbortSignal) => Promise<Reply>;
const browser = new AsyncLocalStorage<BrowserTransport>();

export const withBrowserTransport = <T>(transport: BrowserTransport, work: () => T) => browser.run(transport, work);
export const browserTransport = () => browser.getStore();

export function browserWorker(send: (message: BrowserAsk | BrowserCancel) => void) {
  let next = 0;
  const pending = new Map<number, (answer: Reply) => void>();
  return {
    run<T>(run: string, work: () => T) {
      return withBrowserTransport((operation, signal) => new Promise<Reply>((resolve, reject) => {
        signal.throwIfAborted();
        const request = ++next;
        const abort = () => {
          pending.delete(request);
          send({ type: "browser:cancel", run, request });
          reject(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        pending.set(request, (reply) => { signal.removeEventListener("abort", abort); resolve(reply); });
        send({ type: "browser:ask", run, request, operation });
      }), work);
    },
    answer(message: BrowserAnswer) {
      pending.get(message.request)?.(message.reply);
      pending.delete(message.request);
    },
  };
}
