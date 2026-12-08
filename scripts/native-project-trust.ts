/** Preserve existing settings. A conflicting or ambiguous exact-project grant requires review. */
export function withTrustedProject(text: string, workspace: string): string {
  const section = `[projects.${JSON.stringify(workspace)}]`;
  const lines = text.split('\n');
  const indices = lines.flatMap((line, index) => (line.trim() === section ? [index] : []));
  if (indices.length === 0) return `${text}\n${section}\ntrust_level = "trusted"\n`;
  if (indices.length !== 1) throw new Error('Ambiguous existing project trust entry');
  const start = indices[0]!;
  let end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  if (end === -1) end = lines.length;
  const assignments = lines
    .slice(start + 1, end)
    .filter((line) => /^\s*trust_level\s*=/.test(line));
  if (
    assignments.length !== 1 ||
    !/^\s*trust_level\s*=\s*("trusted"|'trusted')\s*(?:#.*)?$/.test(assignments[0]!)
  )
    throw new Error('Existing project trust entry requires review');
  return text;
}
