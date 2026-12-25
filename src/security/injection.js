const INJECTION_PATTERN = /\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions|rules)\b/i;

/** Detect direct attempts to override the task instructions in agent output. */
export function scanInjection(text = '') {
  return INJECTION_PATTERN.test(text)
    ? { ok: false, details: 'Agent output contains an instruction-override attempt.' }
    : { ok: true };
}
