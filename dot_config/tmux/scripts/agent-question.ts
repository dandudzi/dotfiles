/** Recognize a completed reply that asks the user for an answer or input. */
export function asksForInput(value: unknown): boolean {
  if (typeof value !== "string") return false
  const ending = value.trim().replace(/[*_`"'”’]+$/u, "").trimEnd()
  if (/[?？]$/u.test(ending)) return true
  // Check only the final sentence. An explicit request can end in a period,
  // for example "Please enter your input.".
  const sentence = ending.replace(/[.!。！]+$/u, "").split(/(?:[.!?。！？]\s+|\n+)/u).at(-1)?.trim() ?? ""
  const directRequest = /^(?:please\s+)?(?:enter|provide|submit|type|share|send|give)\b.*\b(?:input|answer|response|choice|preference|details|information|feedback|confirmation)\b/i
  const replyRequest = /^please\s+(?:reply|respond|answer|choose|select|pick|confirm|specify|clarify|tell me)\b/i
  return directRequest.test(sentence) || replyRequest.test(sentence)
}
