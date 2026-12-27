export interface AIAnalyzeRequest {
  raw_post_text: string;
  author_metadata?: Record<string, unknown>;
  company_metadata?: Record<string, unknown>;
  original_permalink?: string;
  captured_application_links?: string[];
  deterministic_extraction?: Record<string, unknown>;
  force?: boolean;
}

export interface AIFieldEvidence {
  value: unknown;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
  method: string;
}

export interface AIAnalyzeResponse {
  structured: Record<string, unknown>;
  warnings: string[];
  warning_details?: { severity: 'info' | 'warning' | 'error'; message: string }[];
  extraction_confidence: 'high' | 'medium' | 'low';
  provider: string;
  model: string;
  extraction_version: string;
  cache_status: 'hit' | 'miss';
}

export class BackendUnavailableError extends Error {}
export class BackendRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function analyzeWithBackend(
  request: AIAnalyzeRequest,
  baseUrl = 'http://127.0.0.1:8000',
): Promise<AIAnalyzeResponse> {
  let lastNetworkError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(`${baseUrl}/api/v1/intelligence/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (response.ok) return await response.json() as AIAnalyzeResponse;

      let message = `AI analysis request failed (${response.status})`;
      try {
        const payload = await response.json() as { detail?: { message?: string } };
        if (payload.detail?.message) message = payload.detail.message;
      } catch {
        // Avoid exposing response bodies or captured text in errors.
      }
      const error = new BackendRequestError(message, response.status);
      throw error;
    } catch (caught) {
      if (caught instanceof BackendRequestError) throw caught;
      lastNetworkError = caught;
      if (attempt < 2) await new Promise((resolve) => globalThis.setTimeout(resolve, 400 * (attempt + 1)));
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }
  throw new BackendUnavailableError(lastNetworkError instanceof Error && lastNetworkError.name === 'AbortError'
    ? 'InternRadar AI backend request timed out'
    : 'InternRadar AI backend is unavailable');
}

export async function checkBackendHealth(baseUrl = 'http://127.0.0.1:8000'): Promise<{
  status: string;
  ai_configured: boolean;
  provider: string;
  model: string;
}> {
  try {
    const response = await fetch(`${baseUrl}/health`, { method: 'GET', signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new BackendUnavailableError('InternRadar AI backend is unavailable');
    return await response.json();
  } catch {
    throw new BackendUnavailableError('InternRadar AI backend is unavailable');
  }
}
