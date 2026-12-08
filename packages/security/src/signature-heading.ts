import type * as TypeScript from 'typescript';
import type { Node } from 'typescript';
/** Only the generic assignment detector uses this scan-only view. Original
 * bytes still pass every provider-secret, PII, instruction and Secretlint check.
 * A Markdown API heading is not a credential assignment; opaque/fenced values
 * without an API declaration are not eligible. Function bodies remain untrusted
 * data and receive the complete ordinary content screening; nothing is executed. */
const headingBlock =
  /^([ \t]{0,3}(?:#{1,6}[ \t]+)?(?:\*\*Signature:\*\*|__Signature:__|Signature:)[ \t]*(?:\(([^)\r\n]{1,160})\)[ \t]*)?\r?\n(?:[ \t]*\r?\n){0,2})(`{3,6}|~{3,6})(?:ts|typescript)[ \t]*\r?\n([\s\S]*?)\r?\n\3[ \t]*(?=\r?\n|$)/gim;
// Finite documentation-status vocabulary, never an arbitrary inline value.
const statusWords = new Set(
  'api contract signature declaration definition type types draft proposed private public project unshipped experimental read only spec specification no for review header future prompt inline static touched file files edit edits edited branch branches change changes changed create created commit commits committed generated design code docs documentation implementation implemented work update updated details example examples output interface default defaults new existing and or context memory'.split(
    ' ',
  ),
);
function statusNote(note: string | undefined): boolean {
  if (!note) return true;
  // Bounded issue references are routing metadata, not opaque signatures.
  const words = note.replace(/\b[A-Z][A-Z0-9]{1,15}-[0-9]{1,6}\b/g, ' ');
  return (
    /^[A-Za-z ,;—–-]+$/.test(words) &&
    (words.match(/[A-Za-z]+/g) ?? []).every((word) => statusWords.has(word.toLowerCase()))
  );
}
function readableAtom(text: string): boolean {
  if (text.length > 64) return false;
  return (
    /^[a-z]{1,15}$/.test(text) ||
    /^[A-Z][a-z]{1,14}$/.test(text) ||
    /^[A-Za-z][a-z]+(?:[A-Z][a-z]+)+[0-9]?$/.test(text) ||
    /^(?:[A-Za-z]{2,15}|[0-9]{1,6})(?:[-_](?:[A-Za-z]{2,15}|[0-9]{1,6}))+$/.test(text)
  );
}
function readableLiteral(text: string): boolean {
  if (readableAtom(text)) return true;
  // Short human-readable error/type labels are not opaque signature material.
  const words = text.split(/\s+/);
  return (
    text.length <= 96 &&
    words.length > 1 &&
    words.length <= 6 &&
    /^[A-Za-z ,.!?'-]+$/.test(text) &&
    words.every((word) => readableAtom(word.replace(/[,.!?']+$/g, '')))
  );
}
function typeModule(text: string): boolean {
  return (
    text.length <= 96 &&
    /^(?:\.{1,2}\/|node:|@[a-z][a-z0-9-]*\/)?[A-Za-z][A-Za-z0-9._/-]*$/.test(text) &&
    text
      .split(/[/:.@]/)
      .filter(Boolean)
      .every((part) => readableAtom(part))
  );
}
function functionInitializer(ts: typeof TypeScript, node: Node): boolean {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}
function insideImplementation(ts: typeof TypeScript, node: Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (
      (ts.isFunctionDeclaration(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isArrowFunction(parent)) &&
      parent.body
    )
      return true;
  }
  return false;
}
async function declarationOnly(code: string): Promise<boolean> {
  if (Buffer.byteLength(code) > 8192) return false;
  const ts = await import('typescript');
  // Signature-only documentation often uses `const f = async <T>(...): R;`
  // without an implementation. Recognize that header as an ambient function
  // for this check only. Bodies, actual values and the stored source are untouched.
  const declarationSource = code.replace(
    /^([ \t]*(?:export[ \t]+)?)const[ \t]+([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:async[ \t]+)?(?=(?:<[^;\n]{1,256}>[ \t]*)?\()/gm,
    '$1declare function $2',
  );
  const parse = (source: string) =>
    ts.createSourceFile('signature.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const errors = (file: ReturnType<typeof parse>) =>
    (file as typeof file & { parseDiagnostics: unknown[] }).parseDiagnostics.length;
  let file = parse(code);
  if (errors(file)) file = parse(declarationSource);
  // Inline function signatures omit the `declare function` keywords.
  if (
    (errors(file) || !file.statements.some(ts.isFunctionDeclaration)) &&
    /^\s*[A-Za-z_$][\w$]*(?:<[^;\n]{1,256}>)?\s*\(/.test(code)
  ) {
    const candidate = parse('declare function ' + code.replace(/;?\s*$/, ';'));
    if (
      !errors(candidate) &&
      candidate.statements.length === 1 &&
      candidate.statements.every(
        (n) =>
          ts.isFunctionDeclaration(n) && !n.body && !!n.type && n.parameters.every((p) => !!p.type),
      )
    )
      file = candidate;
  }
  if (errors(file) || !file.statements.length) return false;
  if (
    !file.statements.every(
      (n) =>
        ts.isTypeAliasDeclaration(n) ||
        ts.isInterfaceDeclaration(n) ||
        (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly === true) ||
        (ts.isClassDeclaration(n) &&
          n.members.every(
            (member) =>
              (ts.isPropertyDeclaration(member) && !!member.type && !member.initializer) ||
              ((ts.isConstructorDeclaration(member) ||
                ts.isMethodDeclaration(member) ||
                ts.isGetAccessorDeclaration(member) ||
                ts.isSetAccessorDeclaration(member)) &&
                !member.body) ||
              ts.isIndexSignatureDeclaration(member) ||
              ts.isSemicolonClassElement(member),
          ) &&
          (n.heritageClauses ?? []).every((h) =>
            h.types.every(
              (t) => ts.isIdentifier(t.expression) || ts.isPropertyAccessExpression(t.expression),
            ),
          )) ||
        ts.isFunctionDeclaration(n) ||
        (ts.isVariableStatement(n) &&
          n.declarationList.declarations.every(
            (d) =>
              (n.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) === true &&
                !!d.type &&
                !d.initializer) ||
              (!!d.initializer && functionInitializer(ts, d.initializer)),
          )),
    )
  )
    return false;
  // Do not reinterpret opaque material as a public declaration simply because
  // it was put in a comment or used as an identifier.
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    code,
  );
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      [ts.SyntaxKind.SingleLineCommentTrivia, ts.SyntaxKind.MultiLineCommentTrivia].includes(
        token,
      ) &&
      [...scanner.getTokenText().matchAll(/[A-Za-z0-9+/_-]{24,}/g)].some((m) => !readableAtom(m[0]))
    )
      return false;
  }
  let safe = true,
    callable = false;
  const visit = (node: Node) => {
    if (!safe) return;
    if (
      'initializer' in node &&
      node.initializer &&
      !insideImplementation(ts, node) &&
      !(ts.isVariableDeclaration(node) && functionInitializer(ts, node.initializer as Node))
    )
      safe = false;
    if (ts.isClassDeclaration(node)) callable = true;
    if (ts.isIdentifier(node) && node.text.length >= 24 && !readableAtom(node.text)) safe = false;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionTypeNode(node) ||
      ts.isMethodSignature(node) ||
      ts.isCallSignatureDeclaration(node)
    ) {
      if (!('body' in node && node.body) && node.parameters.some((p) => p.initializer))
        safe = false;
      callable = true;
    }
    if (
      ts.isComputedPropertyName(node) ||
      ts.isImportTypeNode(node) ||
      ts.isTypeQueryNode(node) ||
      ts.isTemplateLiteralTypeNode(node) ||
      ts.isDecorator(node)
    )
      safe = false;
    if (
      ts.isStringLiteralLike(node) &&
      !(ts.isImportDeclaration(node.parent) ? typeModule(node.text) : readableLiteral(node.text))
    )
      safe = false;
    if (ts.isNumericLiteral(node) && !/^\d{1,4}$/.test(node.text)) safe = false;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return safe && callable;
}
async function normalizeText(text: string): Promise<string> {
  // Cheap normal path: no parser import or parsing for ordinary observations.
  if (!/signature:/i.test(text)) return text;
  let result = text;
  const inline = [
    ...result.matchAll(
      /^([ \t]{0,3}(?:#{1,6}[ \t]+)?(?:\*\*Signature:\*\*|__Signature:__|Signature:)[ \t]*)(`{1,2})([^`\r\n]{1,8192})\2/gim,
    ),
  ];
  if (inline.length > 8) return text;
  for (const m of inline.reverse()) {
    if (!(await declarationOnly(m[3]!))) continue;
    const start = m.index!,
      heading = m[1]!;
    result =
      result.slice(0, start) +
      heading.replace(/signature/i, 'API declaration') +
      result.slice(start + heading.length);
  }
  const matches = [...result.matchAll(headingBlock)];
  if (matches.length > 8) return text;
  for (const m of matches.reverse()) {
    if (!statusNote(m[2]) || !(await declarationOnly(m[4]!))) continue;
    const start = m.index!,
      heading = m[1]!;
    result =
      result.slice(0, start) +
      heading.replace(/signature/i, 'API declaration') +
      result.slice(start + heading.length);
  }
  return result;
}
/** Called after textRepresentations has enforced JSON traversal/byte bounds. */
export async function signatureAssignmentView(value: unknown): Promise<unknown> {
  if (typeof value === 'string') return normalizeText(value);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value),
    next: [string, unknown][] = [];
  let changed = false;
  for (const [key, child] of entries) {
    const normalized = await signatureAssignmentView(child);
    changed ||= normalized !== child;
    next.push([key, normalized]);
  }
  if (!changed) return value;
  return Array.isArray(value) ? next.map(([, child]) => child) : Object.fromEntries(next);
}
