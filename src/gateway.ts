import { randomUUID } from "node:crypto";
import type { CanonicalContentBlock, CanonicalMessage, CanonicalStreamEvent, Protocol, RouteObservation } from "./types.ts";
import { ModelRegistry } from "./models/registry.ts";
import { SessionService } from "./sessions/service.ts";
import { RoutingService } from "./routing/service.ts";
import { AdapterRegistry } from "./adapters/provider.ts";
import { flattenToolReferences, normalizeMtelClaudeHistory } from "./adapters/anthropic.ts";
import { sse, stopSequences } from "./adapters/helpers.ts";
import type { ProviderClient } from "./providers/client.ts";
import { ContextManager } from "./context/manager.ts";
import type { Observer } from "./observability.ts";
import { NoopObserver } from "./observability.ts";
import { errorReason, GatewayError, normalizeError } from "./errors.ts";

export type GatewayResult =
  | { stream: false; sessionId: string; mode: "passthrough" | "converted"; body: Record<string, unknown> }
  | { stream: true; sessionId: string; mode: "passthrough" | "converted"; events: AsyncIterable<string> };

const comparable = (messages: CanonicalMessage[]): string => JSON.stringify(messages.map(({ role, content }) => ({ role, content })));
const withoutMetadata = (body: Record<string, unknown>): Record<string, unknown> => { if (body.metadata === undefined) return body; const { metadata: _metadata, ...rest } = body; return rest; };
// Claude Code names 1M-context variants "<id>[1m]" (auto mode's classifier asks for claude-sonnet-5[1m] by default).
// No upstream lists those IDs, so the tag is dropped before routing and the plain ID is what goes upstream.
const CONTEXT_TAG = /\[\d+m\]$/i;
const withoutContextTag = (body: Record<string, unknown>): Record<string, unknown> =>
  typeof body.model === "string" && CONTEXT_TAG.test(body.model) ? { ...body, model: body.model.replace(CONTEXT_TAG, "") } : body;
const modelFamily = (model: string): string => model.split("-", 1)[0].toLowerCase();
const hasImages = (messages: CanonicalMessage[]): boolean => messages.some(({ content }) => content.some((block) =>
  block.type === "image" || (block.type === "tool_result" && Array.isArray(block.content) && block.content.some((part) => part?.type === "image"))));
type ModelTier = "frontier" | "flagship" | "balanced" | "efficient";
const modelTier = (model: string): ModelTier | undefined => {
  const id = model.toLowerCase();
  if (/^claude-fable-|^gpt-\d+(?:\.\d+)?-astra(?:-|$)/.test(id)) return "frontier";
  if (/^claude-opus-|^gpt-\d+(?:\.\d+)?-sol(?:-|$)|^gpt-(?:5\.5|5\.6)$/.test(id)) return "flagship";
  if (/^claude-sonnet-|^gpt-\d+(?:\.\d+)?-terra(?:-|$)/.test(id)) return "balanced";
  if (/^claude-haiku-|^gpt-\d+(?:\.\d+)?-luna(?:-|$)/.test(id)) return "efficient";
};
const modelSeries = (model: string): string | undefined => {
  const id = model.toLowerCase();
  const claude = id.match(/^claude-(?:fable|opus|sonnet|haiku)-(\d+)/);
  if (claude) return `claude-${claude[1]}`;
  const gpt = id.match(/^gpt-(\d+)(?:\.(\d+))?(?:-|$)/);
  if (!gpt) return undefined;
  return gpt[1] === "6" ? "gpt-6" : `gpt-${gpt[1]}${gpt[2] ? `.${gpt[2]}` : ""}`;
};

// Find the earliest complete stop in the text. At equal positions, keep the caller's sequence order.
function firstStop(text: string, stops: string[]) {
  let match: { index: number; sequence: string } | undefined;
  for (const sequence of stops) {
    const index = text.indexOf(sequence);
    if (index >= 0 && (!match || index < match.index)) match = { index, sequence };
  }
  return match;
}

function cutAtStopSequence<T extends { type?: unknown; text?: unknown }>(blocks: T[], stops: string[] | undefined) {
  if (!stops?.length) return undefined;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const match = firstStop(block.text, stops);
    if (match) return { blocks: [...blocks.slice(0, index), { ...block, text: block.text.slice(0, match.index) }], sequence: match.sequence };
  }
  return undefined;
}

// Streaming form: holds back only the tail that could still grow into a stop sequence, releases the rest at once.
class StopSequenceGuard {
  #held = ""; matched?: string;
  constructor(private stops: string[]) {}
  push(text: string): string {
    const buffer = this.#held + text;
    const match = firstStop(buffer, this.stops);
    if (match) { this.matched = match.sequence; this.#held = ""; return buffer.slice(0, match.index); }
    let keep = 0;
    for (const stop of this.stops) for (let length = Math.min(stop.length - 1, buffer.length); length > keep; length--) if (stop.startsWith(buffer.slice(buffer.length - length))) { keep = length; break; }
    this.#held = buffer.slice(buffer.length - keep);
    return buffer.slice(0, buffer.length - keep);
  }
  flush(): string { const held = this.#held; this.#held = ""; return held; }
}

class StreamAccumulator {
  id = `msg_${randomUUID()}`; blocks: CanonicalContentBlock[] = []; usage: { inputTokens?: number; outputTokens?: number } = {}; reason?: string;
  readonly #tools = new Map<string, { block: Extract<CanonicalContentBlock, { type: "tool_call" }>; json: string }>();
  add(event: CanonicalStreamEvent): void {
    if (event.type === "message_start") this.id = event.id;
    else if (event.type === "text_delta") { const last = this.blocks.at(-1); if (last?.type === "text") last.text += event.text; else this.blocks.push({ type: "text", text: event.text }); }
    else if (event.type === "tool_call_start") { const block = { type: "tool_call" as const, id: event.id, name: event.name, arguments: {} }; this.blocks.push(block); this.#tools.set(event.id, { block, json: "" }); }
    else if (event.type === "tool_call_delta") { const tool = this.#tools.get(event.id) ?? [...this.#tools.values()].at(-1); if (tool) tool.json += event.argumentsDelta; }
    else if (event.type === "tool_call_end") { const tool = this.#tools.get(event.id) ?? [...this.#tools.values()].at(-1); if (tool) { try { tool.block.arguments = JSON.parse(tool.json || "{}"); } catch { tool.block.arguments = tool.json; } } }
    else if (event.type === "usage") this.usage = { inputTokens: event.inputTokens ?? this.usage.inputTokens, outputTokens: event.outputTokens ?? this.usage.outputTokens };
    else if (event.type === "message_end") this.reason = event.reason;
  }
  message(): CanonicalMessage { for (const tool of this.#tools.values()) if (tool.json && Object.keys(tool.block.arguments as object).length === 0) { try { tool.block.arguments = JSON.parse(tool.json); } catch { tool.block.arguments = tool.json; } } return { id: this.id, role: "assistant", content: this.blocks, createdAt: new Date() }; }
}

export class Gateway {
  splitLinkedSessionReminders = false;
  // Upstream models (provider/upstreamModel) that rejected the metadata field; later requests to them leave it out.
  readonly #metadataRejected = new Set<string>();
  constructor(private models: ModelRegistry, private sessions: SessionService, private routing: RoutingService, private adapters: AdapterRegistry, private providers: ProviderClient,
    private context = new ContextManager(), private observer: Observer = new NoopObserver()) {}

  async handle(protocol: Protocol, incomingBody: Record<string, unknown>, sessionId?: string, clientHeaders: Record<string, string> = {}): Promise<GatewayResult> {
    const started = performance.now();
    const body = withoutContextTag(incomingBody);
    const clientAdapter = this.adapters.get(protocol);
    const session = await this.sessions.resolve(sessionId);
    const parsed = clientAdapter.parseIncomingRequest(body, session.id);
    const before = comparable(session.messages); const incoming = comparable(parsed.messages);
    const merged = await this.sessions.mergeIncoming(session, parsed.messages);
    const route = this.routing.get();
    const selectedModel = this.models.get(route.modelId);
    const requestedModel = typeof body.model === "string" && body.model ? body.model : undefined;
    const selectedFamily = modelFamily(selectedModel.upstreamModel);
    const sameFamily = requestedModel !== undefined && modelFamily(requestedModel) === selectedFamily;
    const requestedTier = requestedModel && modelTier(requestedModel);
    const selectedSeries = modelSeries(selectedModel.upstreamModel);
    const candidates = route.mode === "force-provider" && requestedModel
      ? this.models.list().filter((candidate) => candidate.provider === selectedModel.provider && modelFamily(candidate.upstreamModel) === selectedFamily)
      : [];
    const exactModel = candidates.find((candidate) => candidate.upstreamModel === requestedModel || candidate.id === requestedModel);
    const tierModel = !exactModel && requestedTier
      ? candidates.filter((candidate) => modelTier(candidate.upstreamModel) === requestedTier
          && (requestedTier === "frontier" || modelSeries(candidate.upstreamModel) === selectedSeries))
        .sort((a, b) => b.upstreamModel.localeCompare(a.upstreamModel, undefined, { numeric: true }))[0]
      : undefined;
    const model = exactModel ?? tierModel ?? selectedModel; const targetAdapter = this.adapters.get(model.providerProtocol);
    const incomingEffort = parsed.settings.reasoning;
    const effortMatches = route.reasoningEffort === undefined || incomingEffort === route.reasoningEffort;
    // A same-family Claude fallback only needs an ID rewrite. Keep native tool definitions and history intact.
    const forceProviderPassthrough = route.mode === "force-provider" && protocol === model.providerProtocol
      && (exactModel ? requestedModel === exactModel.upstreamModel : sameFamily && selectedFamily === "claude" && protocol === "anthropic");
    if (!forceProviderPassthrough && route.reasoningEffort !== undefined) parsed.settings.reasoning = route.reasoningEffort;
    this.context.assertFits(merged, model, parsed.settings.maxOutputTokens ?? model.maxOutputTokens ?? 0);
    const completeIncomingHistory = before === "[]" || before === incoming || comparable(merged.messages) === incoming;
    const modelMatches = requestedModel === undefined || requestedModel === model.id || requestedModel === model.upstreamModel;
    const mode = forceProviderPassthrough || (protocol === model.providerProtocol && modelMatches && effortMatches && completeIncomingHistory) ? "passthrough" : "converted";
    const builtBody = forceProviderPassthrough ? { ...structuredClone(body), model: model.upstreamModel } : mode === "passthrough" ? clientAdapter.buildPassthroughRequest(body, model) : targetAdapter.buildUpstreamRequest(parsed, merged, model);
    // MTEL's Anthropic bridge rejects GPT 6 temperature overrides, including Auto mode's temperature: 0.
    if (mode === "converted" && model.provider === "mtel" && model.providerProtocol === "anthropic" && modelSeries(model.upstreamModel) === "gpt-6") {
      delete builtBody.temperature;
    }
    // MTEL's Claude transport requires alternating roles and rejects stop_sequences.
    const mtelClaude = model.provider === "mtel" && model.providerProtocol === "anthropic" && modelFamily(model.upstreamModel) === "claude";
    const localStops = mtelClaude ? stopSequences(builtBody.stop_sequences) ?? parsed.settings.stopSequences
      : mode === "converted" ? parsed.settings.stopSequences : undefined;
    if (mtelClaude) delete builtBody.stop_sequences;
    const historyBody = mtelClaude && mode === "passthrough" ? normalizeMtelClaudeHistory(builtBody, this.splitLinkedSessionReminders) : builtBody;
    const metadataKey = `${model.provider}/${model.upstreamModel}`;
    const upstreamBody = this.#metadataRejected.has(metadataKey) ? withoutMetadata(historyBody) : historyBody;
    // Safety nets only, each retried once and said so: an upstream that replays history (Meridian without a
    // resumable session) can reject tool_reference blocks, and one that bridges GPT over the Anthropic protocol
    // (Polycon's Codex OAuth transport) rejects metadata. Metadata is kept otherwise: it carries the session identity.
    const flattenedBody = model.providerProtocol === "anthropic" ? flattenToolReferences(upstreamBody) : upstreamBody;
    const retryBodyFor = (error: unknown): Record<string, unknown> | undefined => {
      if (!(error instanceof GatewayError)) return undefined;
      if (upstreamBody.metadata !== undefined && /metadata is not supported/i.test(error.message)) {
        this.#metadataRejected.add(metadataKey);
        console.warn(`[metadata] ${model.upstreamModel} rejected the metadata field; retrying once without it and leaving it out for this model from now on.`);
        return withoutMetadata(upstreamBody);
      }
      if (flattenedBody !== upstreamBody && error.message.includes("tool_reference")) {
        console.warn("[tool-reference] upstream rejected tool_reference blocks; retrying once with all of them as text. Frequent retries mean the upstream is not resuming sessions.");
        return flattenedBody;
      }
      return undefined;
    };
    const observation: RouteObservation = { incomingProtocol: protocol, incomingModel: requestedModel ?? null, selectedModel: model.id, upstreamProvider: model.provider, upstreamModel: model.upstreamModel, mode,
      toolDefinitions: Array.isArray(incomingBody.tools) ? incomingBody.tools.length : 0 };
    const normalizeRouteError = (normalized: GatewayError) => {
      if (model.provider === "mtel" && model.providerProtocol === "anthropic" && modelFamily(observation.upstreamModel) === "gpt"
          && normalized.status === 400 && /unsupported content block type/i.test(normalized.message)
          && hasImages(mode === "passthrough" ? parsed.messages : merged.messages)) {
        return new GatewayError("INVALID_REQUEST", "MTEL GPT rejected a request containing images. To send images with GPT, use Force model and select a vision-capable codex- model with the built-in ChatGPT connection.", 400);
      }
      return normalized;
    };
    const recordFailure = (error: unknown): GatewayError => {
      const original = normalizeError(error);
      const normalized = normalizeRouteError(original);
      Object.assign(observation, { error: normalized.code, errorStatus: normalized.status,
        errorReason: errorReason(original.message), latencyMs: performance.now() - started });
      this.observer.record(observation);
      return normalized;
    };
    try {
      if (!parsed.stream) {
        const complete = (body: Record<string, unknown>) => this.providers.complete({ providerId: model.provider, protocol: model.providerProtocol, body, stream: false, headers: clientHeaders });
        let raw: Record<string, unknown>;
        try { raw = await complete(upstreamBody); }
        catch (error) { const retry = retryBodyFor(error); if (!retry) throw error; raw = await complete(retry); }
        let reply = raw;
        if (mode === "passthrough" && mtelClaude && Array.isArray(raw.content)) {
          // Cut native blocks before normalizing so thinking, citations, and other native fields survive.
          const cut = cutAtStopSequence(raw.content, localStops);
          if (cut) reply = { ...raw, content: cut.blocks, stop_reason: "stop_sequence", stop_sequence: cut.sequence };
        }
        const canonical = targetAdapter.normalizeUpstreamResponse(reply);
        if (mode === "converted") {
          const cut = cutAtStopSequence(canonical.message.content, localStops);
          if (cut) { canonical.message.content = cut.blocks; canonical.stopReason = "stop_sequence"; canonical.stopSequence = cut.sequence; }
        }
        await this.sessions.appendAssistant(merged.id, canonical.message);
        Object.assign(observation, { latencyMs: performance.now() - started, inputTokens: canonical.usage?.inputTokens, outputTokens: canonical.usage?.outputTokens, toolCalls: canonical.message.content.filter((b) => b.type === "tool_call").length });
        this.observer.record(observation);
        return { stream: false, sessionId: merged.id, mode, body: mode === "passthrough" ? reply : clientAdapter.buildClientResponse(canonical) };
      }
      const self = this;
      async function* upstreamEvents(): AsyncIterable<Record<string, unknown>> {
        let received = false;
        try { for await (const event of self.providers.stream({ providerId: model.provider, protocol: model.providerProtocol, body: upstreamBody, stream: true, headers: clientHeaders })) { received = true; yield event; } }
        catch (error) {
          const retry = received ? undefined : retryBodyFor(error);
          if (!retry) throw error;
          yield* self.providers.stream({ providerId: model.provider, protocol: model.providerProtocol, body: retry, stream: true, headers: clientHeaders });
        }
      }
      async function* translate(): AsyncIterable<string> {
        const accumulator = new StreamAccumulator(); let firstToken: number | undefined;
        const upstreamState: Record<string, unknown> = {}; const clientState: Record<string, unknown> = {};
        const guard = localStops?.length ? new StopSequenceGuard(localStops) : undefined;
        const deliver = (event: CanonicalStreamEvent): string[] => {
          if (firstToken === undefined && (event.type === "text_delta" || event.type === "tool_call_start")) firstToken = performance.now();
          accumulator.add(event); return clientAdapter.buildClientStreamEvents(event, clientState);
        };
        try {
          upstream: for await (const nativeEvent of upstreamEvents()) {
            for (const event of targetAdapter.translateStreamEvent(nativeEvent, upstreamState)) {
              if (event.type === "error") {
                const failure = recordFailure(new GatewayError(event.error.code, event.error.message, event.error.status, event.error.retryable));
                yield* deliver({ type: "error", error: failure.canonical() });
                return;
              }
              if (!guard) { yield* deliver(event); continue; }
              if (event.type === "text_delta") {
                const text = guard.push(event.text);
                if (text) yield* deliver({ type: "text_delta", text });
                // Leaving the loop closes the upstream stream, so the provider stops generating past the stop sequence.
                if (guard.matched) { yield* deliver({ type: "message_end", reason: "stop_sequence", stopSequence: guard.matched }); break upstream; }
                continue;
              }
              const held = guard.flush(); if (held) yield* deliver({ type: "text_delta", text: held });
              yield* deliver(event);
            }
          }
          const tail = guard?.flush(); if (tail) yield* deliver({ type: "text_delta", text: tail });
          await self.sessions.appendAssistant(merged.id, accumulator.message());
          Object.assign(observation, { latencyMs: performance.now() - started, timeToFirstTokenMs: firstToken === undefined ? undefined : firstToken - started,
            inputTokens: accumulator.usage.inputTokens, outputTokens: accumulator.usage.outputTokens, toolCalls: accumulator.blocks.filter((b) => b.type === "tool_call").length });
          self.observer.record(observation);
        } catch (error) { const normalized = recordFailure(error); yield* clientAdapter.buildClientStreamEvents({ type: "error", error: normalized.canonical() }, clientState); }
      }
      // Anthropic-to-Anthropic passthrough: forward native events unchanged so thinking blocks, signatures, pings and
      // any newer event types reach the client. The proxy only reads them for the session and the request log, and
      // rewrites text deltas solely to apply a stop sequence it enforces locally.
      async function* forwardNative(): AsyncIterable<string> {
        const accumulator = new StreamAccumulator(); let firstToken: number | undefined;
        const upstreamState: Record<string, unknown> = {};
        const guard = localStops?.length ? new StopSequenceGuard(localStops) : undefined;
        let textIndex: unknown;
        const emit = (nativeEvent: Record<string, unknown>): string => {
          for (const event of targetAdapter.translateStreamEvent(nativeEvent, upstreamState)) {
            if (firstToken === undefined && (event.type === "text_delta" || event.type === "tool_call_start")) firstToken = performance.now();
            accumulator.add(event);
          }
          return sse(nativeEvent, String(nativeEvent.type));
        };
        const flush = (): string[] => {
          const held = guard?.flush();
          return held ? [emit({ type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: held } })] : [];
        };
        try {
          for await (const nativeEvent of upstreamEvents()) {
            if (nativeEvent.type === "error") {
              const failed = targetAdapter.translateStreamEvent(nativeEvent, upstreamState).find((event) => event.type === "error");
              const error = failed?.type === "error" ? failed.error : { code: "UPSTREAM_UNAVAILABLE" as const, message: "Anthropic stream error", status: 502 };
              recordFailure(new GatewayError(error.code, error.message, error.status, error.retryable));
              yield sse(nativeEvent, "error");
              return;
            }
            const delta = nativeEvent.delta as { type?: unknown; text?: unknown } | undefined;
            if (guard && nativeEvent.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
              if (textIndex !== undefined && textIndex !== nativeEvent.index) yield* flush();
              textIndex = nativeEvent.index;
              const text = guard.push(delta.text);
              if (text) yield emit({ ...nativeEvent, delta: { ...delta, text } });
              if (guard.matched) {
                // Leaving the loop closes the upstream stream, so the provider stops generating past the stop sequence.
                yield emit({ type: "content_block_stop", index: textIndex });
                yield emit({ type: "message_delta", delta: { stop_reason: "stop_sequence", stop_sequence: guard.matched }, usage: { output_tokens: accumulator.usage.outputTokens ?? 0 } });
                yield emit({ type: "message_stop" });
                break;
              }
              continue;
            }
            yield* flush();
            yield emit(nativeEvent);
          }
          yield* flush();
          await self.sessions.appendAssistant(merged.id, accumulator.message());
          Object.assign(observation, { latencyMs: performance.now() - started, timeToFirstTokenMs: firstToken === undefined ? undefined : firstToken - started,
            inputTokens: accumulator.usage.inputTokens, outputTokens: accumulator.usage.outputTokens, toolCalls: accumulator.blocks.filter((b) => b.type === "tool_call").length });
          self.observer.record(observation);
        } catch (error) { const normalized = recordFailure(error); yield* clientAdapter.buildClientStreamEvents({ type: "error", error: normalized.canonical() }, {}); }
      }
      const nativeStream = mode === "passthrough" && protocol === "anthropic" && model.providerProtocol === "anthropic";
      return { stream: true, sessionId: merged.id, mode, events: nativeStream ? forwardNative() : translate() };
    } catch (error) { throw recordFailure(error); }
  }
}
