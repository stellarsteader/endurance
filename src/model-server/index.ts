import { abilitiesOf } from "./abilities";
import { managerManagement } from "./vllm-manager";
import { compatibleServer } from "./compatible";
import { llamacppServer } from "./llamacpp";
import { lmstudioServer } from "./lmstudio";
import { ollamaServer } from "./ollama";
import { positive } from "./shared";
import type { ModelServer, RuntimeTarget } from "./types";

function nativeServer(target: RuntimeTarget, transport?: typeof fetch): ModelServer {
  switch (target.runtime) {
    case "ollama": return ollamaServer(target, transport);
    case "lmstudio": return lmstudioServer(target, transport);
    case "llamacpp": return llamacppServer(target, transport);
    case "koboldcpp": return compatibleServer(target, { route: "/api/extra/true_max_context_length", read: (value) => positive(value.value) });
    case "tgi": return compatibleServer(target, { route: "/info", read: (value) => positive(value.max_total_tokens) ?? positive(value.max_input_tokens) });
    default: return compatibleServer(target);
  }
}

export function modelServer(target: RuntimeTarget, options?: { managed?: boolean; transport?: typeof fetch }): ModelServer {
  if (!(options?.managed ?? target.connection.managed)) return nativeServer(target, options?.transport);
  const can = abilitiesOf(target.runtime, true);
  return {
    ...compatibleServer(target),
    can,
    protocol: can.protocol,
    thinking: can.thinking,
    management: managerManagement(target.connection, options?.transport),
  };
}
