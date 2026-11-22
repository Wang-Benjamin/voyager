export class ProviderBodyError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}
export type ChatMetrics = {
  generationId?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  finishReason?: "stop" | "length" | "content_filter" | "tool_calls" | "error";
  firstContentMs?: number;
  headersMs?: number;
  firstByteMs?: number;
  firstFrameMs?: number;
  responseType?: "sse" | "json" | "other";
  bodyBytes?: number;
  streamFrames?: number;
  keepaliveFrames?: number;
  reasoningObserved?: boolean;
  durationMs?: number;
  timeoutPhase?: "first_content" | "idle_content" | "total";
};
export type ChatOptions = {
  requestId?: string;
  firstContentTimeout?: number;
  idleTimeout?: number;
  onContent?: (content: string) => void;
  onMetrics?: (metrics: ChatMetrics) => void;
};
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export class ChatDecoder {
  private buffer = "";
  private data: string[] = [];
  private content = "";
  private json = false;
  private detected = false;
  private finished = false;
  outputFailure: "output_truncated" | "output_filtered" | undefined;
  private error: { error: unknown; id?: unknown; provider?: unknown } | undefined;
  terminal = false;
  metrics: ChatMetrics = {};
  private onContent: (content: string) => void;
  private onFrame: () => void;
  constructor(onContent: (content: string) => void = () => {}, onFrame: () => void = () => {}) {
    this.onContent = onContent;
    this.onFrame = onFrame;
  }
  private accept(value: unknown) {
    this.onFrame();
    this.metrics.streamFrames = (this.metrics.streamFrames ?? 0) + 1;
    const chunk = object(value);
    if (typeof chunk.id === "string" && /^gen-\d{8,16}-[a-zA-Z0-9]{6,80}$/.test(chunk.id))
      this.metrics.generationId = chunk.id;
    if (typeof chunk.model === "string" && /^[\w./:-]{1,120}$/.test(chunk.model))
      this.metrics.model = chunk.model;
    const usage = object(chunk.usage);
    const detail = object(usage.completion_tokens_details);
    for (const [key, count] of [
      ["promptTokens", usage.prompt_tokens],
      ["completionTokens", usage.completion_tokens],
      ["reasoningTokens", detail.reasoning_tokens],
    ] as const) {
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
        this.metrics[key] = count;
    }
    if (chunk.error) {
      this.error = { error: chunk.error, id: chunk.id, provider: chunk.provider };
      this.terminal = true;
      return;
    }
    const choice = object(Array.isArray(chunk.choices) ? chunk.choices[0] : null);
    const delta = object(choice.delta ?? choice.message);
    if (
      (typeof delta.reasoning === "string" && delta.reasoning.length) ||
      (typeof delta.reasoning_content === "string" && delta.reasoning_content.length) ||
      (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length)
    )
      this.metrics.reasoningObserved = true;
    if (typeof delta.content === "string" && delta.content.length) {
      this.content += delta.content;
      this.onContent(delta.content);
    }
    if (
      ["stop", "length", "content_filter", "tool_calls", "error"].includes(
        choice.finish_reason as string,
      )
    )
      this.metrics.finishReason = choice.finish_reason as ChatMetrics["finishReason"];
    if (choice.finish_reason === "length") this.outputFailure = "output_truncated";
    if (choice.finish_reason === "content_filter") this.outputFailure = "output_filtered";
    if (choice.finish_reason || choice.message) this.finished = true;
  }
  private event() {
    if (!this.data.length) return;
    const data = this.data.join("\n");
    this.data = [];
    if (data.trim() === "[DONE]") {
      this.finished = true;
      this.terminal = true;
    } else this.accept(JSON.parse(data));
  }
  push(text: string) {
    if (this.terminal) return;
    this.buffer += text;
    if (!this.detected) {
      const first = this.buffer.trimStart()[0];
      if (!first) return;
      this.detected = true;
      this.json = first === "{";
    }
    if (this.json) return;
    let end: number;
    while (!this.terminal && (end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      if (!line.trim()) this.event();
      else if (line.startsWith("data:")) this.data.push(line.slice(5).trimStart());
      else if (line.startsWith(":"))
        this.metrics.keepaliveFrames = (this.metrics.keepaliveFrames ?? 0) + 1;
      else if (!line.startsWith(":") && !/^(event|id|retry):/.test(line))
        throw new ProviderBodyError("invalid_stream_frame");
    }
  }
  result() {
    if (this.json) {
      this.accept(JSON.parse(this.buffer));
      this.buffer = "";
    } else if (!this.terminal) {
      this.push("\n\n");
    }
    if (this.error) return this.error;
    if (this.outputFailure) throw new ProviderBodyError(this.outputFailure);
    if (!this.finished || !this.content) throw new ProviderBodyError("incomplete_stream");
    return { model: this.metrics.model, choices: [{ message: { content: this.content } }] };
  }
}

export async function readChatBody(
  response: Response,
  signal: AbortSignal,
  decoder: ChatDecoder,
  onBytes?: () => void,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderBodyError("empty_response");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const utf8 = new TextDecoder();
  let bytes = 0;
  let usageDeadline: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    while (!decoder.terminal) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      decoder.metrics.bodyBytes = bytes;
      onBytes?.();
      if (bytes > 8 * 1024 * 1024) throw new ProviderBodyError("response_too_large");
      decoder.push(utf8.decode(value, { stream: true }));
      // Usage may follow the finish frame; allow a bounded drain before reporting failure.
      if (decoder.outputFailure && !usageDeadline) usageDeadline = setTimeout(cancel, 1000);
    }
    decoder.push(utf8.decode());
    return decoder.result();
  } catch (error) {
    signal.throwIfAborted();
    if (decoder.outputFailure) throw new ProviderBodyError(decoder.outputFailure);
    throw error;
  } finally {
    clearTimeout(usageDeadline);
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
