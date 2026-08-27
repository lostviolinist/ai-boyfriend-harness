import type { ModelAdapter, ModelResult } from "../domain/types.js";

interface OpenRouterResponse {
  model?: string;
  provider?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
  };
}

export class ModelRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export class OpenRouterAdapter implements ModelAdapter {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://openrouter.ai/api/v1",
  ) {}

  async #request(
    body: Record<string, unknown>,
    maxAttempts = 3,
  ): Promise<{ response: OpenRouterResponse; latencyMs: number }> {
    const started = performance.now();
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            "X-OpenRouter-Title": "AI Boyfriend Harness",
          },
          body: JSON.stringify({
            ...body,
            provider: {
              zdr: true,
              data_collection: "deny",
              require_parameters: true,
            },
          }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        if (attempt === maxAttempts) {
          throw new ModelRequestError("Model transport failed", "transport_error", true);
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
        continue;
      }

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < maxAttempts) {
          const retryAfter = Number(response.headers.get("retry-after") ?? 0);
          await new Promise((resolve) => setTimeout(resolve, Math.max(retryAfter * 1_000, 250 * 2 ** attempt)));
          continue;
        }
        throw new ModelRequestError(
          `Model request failed with HTTP ${response.status}`,
          `http_${response.status}`,
          retryable,
        );
      }
      return {
        response: (await response.json()) as OpenRouterResponse,
        latencyMs: Math.round(performance.now() - started),
      };
    }
    throw new ModelRequestError("Model request exhausted retries", "retry_exhausted", true);
  }

  async generateText(input: {
    model: string;
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    maxTokens?: number;
  }): Promise<ModelResult<string>> {
    const { response, latencyMs } = await this.#request({
      model: input.model,
      messages: [{ role: "system", content: input.system }, ...input.messages],
      max_tokens: input.maxTokens ?? 700,
    });
    const content = response.choices?.[0]?.message?.content;
    if (!content) throw new ModelRequestError("Model returned no text", "empty_response", false);
    return {
      value: content,
      model: response.model ?? input.model,
      latencyMs,
      usage: {
        provider: response.provider,
        promptTokens: response.usage?.prompt_tokens,
        completionTokens: response.usage?.completion_tokens,
        costUsd: response.usage?.cost,
      },
    };
  }

  async generateObject<T>(input: {
    model: string;
    system: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    schemaName: string;
    schema: Record<string, unknown>;
    parse: (value: unknown) => T;
  }): Promise<ModelResult<T>> {
    const { response, latencyMs } = await this.#request({
      model: input.model,
      messages: [{ role: "system", content: input.system }, ...input.messages],
      response_format: {
        type: "json_schema",
        json_schema: { name: input.schemaName, strict: true, schema: input.schema },
      },
    });
    const content = response.choices?.[0]?.message?.content;
    if (!content) throw new ModelRequestError("Model returned no structured value", "empty_response", false);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ModelRequestError("Model returned invalid JSON", "invalid_json", false);
    }
    return {
      value: input.parse(parsed),
      model: response.model ?? input.model,
      latencyMs,
      usage: {
        provider: response.provider,
        promptTokens: response.usage?.prompt_tokens,
        completionTokens: response.usage?.completion_tokens,
        costUsd: response.usage?.cost,
      },
    };
  }
}
