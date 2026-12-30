/**
 * Review a session with a model, using the person's analysis settings.
 *
 * Two transports, one contract:
 *   - "dsh"      `llm.stream()` on a model the Host already authenticates.
 *   - "external" an OpenAI-compatible chat-completions endpoint.
 *
 * Neither creates an Agent or a subagent, so a finished chat can be reviewed.
 */

import { composeSystemPrompt, settingsProblem, isUnset } from "./settings.mjs";

export { DEFAULT_PERSONA, OUTPUT_CONTRACT, composeSystemPrompt } from "./settings.mjs";

export async function collectStream(stream) {
  let text = "";
  let finish;
  let failure;
  for await (const chunk of stream) {
    if (chunk?.type === "text-delta") text += chunk.text ?? "";
    else if (chunk?.type === "finish") {
      finish = chunk.reason;
      if (finish?.kind === "error" || finish?.kind === "aborted") failure = finish.failure;
    }
  }
  return { text: text.trim(), finish, failure };
}

/** Turn a finished answer into the review shape the panel renders, or a failure. */
export async function testConnection({ settings, llm, resolveRoute, fetchImpl }) {
  const problem = settingsProblem(settings);
  if (problem) return { ok: false, ...problem };
  const probe = "Reply with the single word: ready.";
  if (settings.source === "external") {
    const doFetch = fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(settings.timeoutMs, 30000));
    try {
      const response = await doFetch(settings.endpoint, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: settings.externalModel,
          max_tokens: 16,
          messages: [
            { role: "system", content: probe },
            { role: "user", content: probe },
          ],
        }),
      });
      if (!response.ok) {
        let body = "";
        try {
          body = (await response.text()).slice(0, 200);
        } catch {
          body = "";
        }
        return {
          ok: false,
          reason: response.status === 401 || response.status === 403 ? "bad-key" : "failed",
          detail: `HTTP ${response.status}${body ? `: ${body}` : ""}`,
        };
      }
      return { ok: true, model: `${new URL(settings.endpoint).host}/${settings.externalModel}` };
    } catch (error) {
      return {
        ok: false,
        reason: controller.signal.aborted ? "timeout" : "failed",
        detail: String(error?.message ?? error).slice(0, 300),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!llm?.stream) return { ok: false, reason: "no-llm", detail: "The Host model service is unavailable." };
  let route;
  try {
    route = await resolveRoute(settings);
  } catch (error) {
    return { ok: false, reason: "no-model", detail: String(error?.message ?? error).slice(0, 300) };
  }
  if (!route?.provider || !route?.model) {
    return { ok: false, reason: "no-model", detail: "No provider/model is available." };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(settings.timeoutMs, 30000));
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      system: probe,
      messages: [{ role: "user", content: [{ type: "text", text: probe }] }],
      temperature: 0,
      maxTokens: 16,
      signal: controller.signal,
    });
    const { failure, finish } = await collectStream(stream);
    if (controller.signal.aborted) {
      return { ok: false, reason: "timeout", detail: "No answer in time." };
    }
    if (failure || finish?.kind === "error") {
      return { ok: false, reason: "failed", detail: `${failure?.code ?? "error"}: ${failure?.message ?? ""}` };
    }
    return { ok: true, model: `${route.provider}/${route.model}` };
  } catch (error) {
    return {
      ok: false,
      reason: controller.signal.aborted ? "timeout" : "failed",
      detail: String(error?.message ?? error).slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the Host route: the configured pair, else the live default, else the
 * model this session last ran on.
 */
export function createRouteResolver({ defaultModel, session }) {
  return async (settings) => {
    if (settings?.provider && settings?.model) {
      return { provider: settings.provider, model: settings.model };
    }
    const selection = defaultModel?.currentSelection?.();
    if (selection?.provider && selection?.model) {
      return { provider: selection.provider, model: selection.model };
    }
    const route = session?.requestHeader?.()?.config || session?.requestContext?.();
    if (route?.provider && route?.model) {
      return { provider: route.provider, model: route.model };
    }
    return undefined;
  };
}

/**
 * What to do about a saved provider/model pair that the catalogue no longer
 * matches. A model id may contain "/" ("copilot/auto"); a value saved while the
 * picker split on every slash arrives truncated there. Repair it to the single
 * model it started. When the provider serves nothing of that name at all, the
 * pair is dead and every call fails with UNKNOWN_MODEL, so the pair is cleared
 * and the DSH default (the "follow the default model" choice) takes over.
 * Returns a settings patch, or undefined when nothing needs changing.
 */
export async function repairModelRoute(llm, settings) {
  // Only the Host-model path uses this pair; an external endpoint has its own.
  if (settings?.source && settings.source !== "dsh") return undefined;
  if (!settings?.provider || !settings?.model || !llm?.listModels) return undefined;
  try {
    const models = (await llm.listModels(settings.provider)) ?? [];
    const ids = models.map(model => model?.id).filter(id => typeof id === "string" && id);
    if (!ids.length || ids.includes(settings.model)) return undefined;
    const longer = ids.filter(id => id.startsWith(`${settings.model}/`));
    if (longer.length === 1) return { model: longer[0] };
    return { provider: "", model: "" };
  } catch {
    return undefined;
  }
}
