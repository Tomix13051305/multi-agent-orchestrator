/** Remove common hidden-reasoning markup from a local model response. */
export function stripReasoning(text) {
  return String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

/** Call an OpenAI-compatible local server for a read-only text response. */
export async function runLocal(options, { config, fetchImpl = globalThis.fetch } = {}) {
  if (options.write) return { status: 'denied', answer: 'The local provider only supports read-only text answers.' };
  const baseUrl = config.providers.local.baseUrl.replace(/\/$/, '');
  const controller = new AbortController();
  let timedOut = false;
  const abortExternal = () => controller.abort();
  if (options.signal?.aborted) return { status: 'error', answer: 'Local provider request was aborted.' };
  options.signal?.addEventListener('abort', abortExternal, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? config.timeoutMs);
  try {
    let model = options.model ?? config.providers.local.model;
    if (model === null) {
      const models = await fetchImpl(`${baseUrl}/models`, { signal: controller.signal });
      if (!models.ok) return { status: 'error', answer: `Local provider returned HTTP ${models.status} for models.` };
      const listing = await models.json();
      model = listing?.data?.find((item) => typeof item?.id === 'string' && !/embedding/i.test(item.id))?.id;
      if (!model) return { status: 'error', answer: 'Local provider returned no non-embedding model.' };
    }
    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: options.prompt }] })
    });
    if (!response.ok) return { status: 'error', answer: `Local provider returned HTTP ${response.status}.` };
    let body;
    try { body = await response.json(); }
    catch { return { status: 'error', answer: 'Local provider returned invalid JSON.' }; }
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return { status: 'error', answer: 'Local provider returned a non-text answer.' };
    const answer = stripReasoning(content);
    return answer ? { status: 'ok', answer } : { status: 'error', answer: 'Local provider returned no text answer.' };
  } catch (error) {
    return { status: error.name === 'AbortError' && timedOut ? 'timeout' : 'network', answer: error.message };
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abortExternal); }
}
