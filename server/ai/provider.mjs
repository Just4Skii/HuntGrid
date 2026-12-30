/**
 * Provider-Independent AI Provider Contract & DeepSeek Adapter
 *
 * Keeps all platform AI credentials strictly server-side.
 * Never logs, returns, or embeds API keys in errors or browser payloads.
 */

export class AIProvider {
  constructor(name) {
    this.name = name;
  }

  isConfigured() {
    return false;
  }

  async complete(_request) {
    throw new Error(`AIProvider(${this.name}).complete() not implemented`);
  }

  getHealthSnapshot() {
    return {
      provider: this.name,
      configured: this.isConfigured(),
      status: this.isConfigured() ? 'ready' : 'not_configured',
    };
  }
}

function sanitizeErrorMessage(rawMessage, secretKey) {
  let msg = String(rawMessage ?? 'AI provider error');
  if (secretKey && secretKey.length >= 6) {
    msg = msg.split(secretKey).join('[REDACTED]');
  }
  msg = msg.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  return msg;
}

export class DeepSeekProvider extends AIProvider {
  constructor(options = {}) {
    super('deepseek');
    this.apiKey = String(options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '').trim();
    this.baseUrl = String(
      options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1'
    )
      .trim()
      .replace(/\/+$/, '');
    this.defaultModel = String(
      options.defaultModel ?? process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'
    ).trim();
    this.timeoutMs = Number(options.timeoutMs ?? process.env.DEEPSEEK_TIMEOUT_MS ?? 25_000);
    this.maxRetries = Number(options.maxRetries ?? 1);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    this.metrics = {
      totalCalls: 0,
      failedCalls: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCode: null,
    };
  }

  isConfigured() {
    return this.apiKey.length >= 8;
  }

  getHealthSnapshot() {
    return {
      provider: this.name,
      configured: this.isConfigured(),
      baseUrl: this.baseUrl,
      defaultModel: this.defaultModel,
      status: !this.isConfigured()
        ? 'not_configured'
        : this.metrics.lastErrorCode &&
          this.metrics.lastFailureAt &&
          (!this.metrics.lastSuccessAt ||
            this.metrics.lastFailureAt > this.metrics.lastSuccessAt)
        ? 'degraded'
        : 'ready',
      totalCalls: this.metrics.totalCalls,
      failedCalls: this.metrics.failedCalls,
      lastSuccessAt: this.metrics.lastSuccessAt,
      lastFailureAt: this.metrics.lastFailureAt,
      lastErrorCode: this.metrics.lastErrorCode,
    };
  }

  async complete({
    messages,
    model,
    maxTokens = 700,
    temperature = 0.2,
    jsonMode = false,
  }) {
    if (!this.isConfigured()) {
      const err = new Error(
        'Platform AI provider (DeepSeek) is not configured yet. Configure DEEPSEEK_API_KEY on the server, or use manual search and optional browser BYOK.'
      );
      err.code = 'PROVIDER_NOT_CONFIGURED';
      err.statusCode = 503;
      throw err;
    }

    const chosenModel = String(model || this.defaultModel || 'deepseek-chat').trim();
    const endpoint = `${this.baseUrl}/chat/completions`;
    const body = {
      model: chosenModel,
      messages,
      max_tokens: Math.min(Math.max(Number(maxTokens) || 512, 64), 2048),
      temperature: typeof temperature === 'number' ? temperature : 0.2,
    };
    if (jsonMode) {
      body.response_format = { type: 'json_object' };
    }

    let attempt = 0;
    let lastError = null;

    while (attempt <= this.maxRetries) {
      attempt += 1;
      this.metrics.totalCalls += 1;
      const startedMs = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);

        const latencyMs = Date.now() - startedMs;
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }

        if (!res.ok) {
          const isRetryable = res.status === 429 || res.status >= 500;
          const errMsg = sanitizeErrorMessage(
            data?.error?.message || `Upstream AI HTTP ${res.status}`,
            this.apiKey
          );
          const err = new Error(errMsg);
          err.code = res.status === 429 ? 'PROVIDER_RATE_LIMITED' : `PROVIDER_HTTP_${res.status}`;
          err.statusCode = res.status === 429 ? 429 : 502;
          lastError = err;
          this.metrics.failedCalls += 1;
          this.metrics.lastFailureAt = new Date().toISOString();
          this.metrics.lastErrorCode = err.code;
          if (isRetryable && attempt <= this.maxRetries) {
            continue;
          }
          throw err;
        }

        const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
        if (!content) {
          const err = new Error('AI provider returned an empty response.');
          err.code = 'PROVIDER_EMPTY_RESPONSE';
          err.statusCode = 502;
          throw err;
        }

        const inputTokens = Number(data?.usage?.prompt_tokens ?? 0) || 0;
        const outputTokens = Number(data?.usage?.completion_tokens ?? 0) || 0;
        const providerRequestId = String(data?.id ?? `ds_${Date.now()}`);

        this.metrics.lastSuccessAt = new Date().toISOString();
        this.metrics.lastErrorCode = null;

        return {
          provider: this.name,
          model: String(data?.model ?? chosenModel),
          content,
          inputTokens,
          outputTokens,
          providerRequestId,
          latencyMs,
        };
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err?.name === 'AbortError';
        const wrapped = new Error(
          sanitizeErrorMessage(
            isAbort ? 'AI provider request timed out.' : err?.message || 'AI request failed',
            this.apiKey
          )
        );
        wrapped.code = isAbort ? 'PROVIDER_TIMEOUT' : err?.code || 'PROVIDER_ERROR';
        wrapped.statusCode = err?.statusCode || (isAbort ? 504 : 502);
        lastError = wrapped;
        this.metrics.failedCalls += 1;
        this.metrics.lastFailureAt = new Date().toISOString();
        this.metrics.lastErrorCode = wrapped.code;
        if (!isAbort && attempt <= this.maxRetries && wrapped.statusCode >= 500) {
          continue;
        }
        throw wrapped;
      }
    }

    throw lastError ?? new Error('AI provider request failed');
  }
}
