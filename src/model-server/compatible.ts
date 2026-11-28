import { abilitiesOf } from "./abilities";
import type { ModelServer, RuntimeTarget } from "./types";
import { ask, base, compatibleDetails, list, positive, root } from "./shared";

export interface SingleModelWindow {
  route: string;
  read(value: Record<string, unknown>): number | undefined;
}

export function compatibleServer(target: RuntimeTarget, single?: SingleModelWindow): ModelServer {
  const can = abilitiesOf(target.runtime);
  const server: ModelServer = {
    can,
    protocol: can.protocol,
    thinking: can.thinking,
    async facts(modelId, transport = fetch) {
      if (single) return { loaded: single.read(await ask(target, root(target) + single.route, undefined, transport)) };
      const models = await ask(target, `${base(target)}/models`, undefined, transport);
      const item = list(models.data).find((entry) => entry.id === modelId);
      return { loaded: positive(item?.max_model_len) ?? positive(item?.context_length) ?? positive(item?.context_window) };
    },
    details: (modelId, transport = fetch) => compatibleDetails(target, server.facts, modelId, transport, true),
  };
  return server;
}
