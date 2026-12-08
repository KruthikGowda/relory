import ts from 'typescript';

const event = /\bon(?:Click|Load|Error)\s*=/;
const privileged = new Set([
  'eval',
  'Function',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'document',
  'window',
  'globalThis',
  'global',
  'process',
  'require',
  'import',
  'navigator',
  'location',
  'localStorage',
  'sessionStorage',
  'constructor',
  '__proto__',
  'prototype',
  'setTimeout',
  'setInterval',
]);

/** A scan-only view for one HTML-event detector. No text is executed or stored. */
function jsxCodeView(source: string): string {
  if (!event.test(source) || Buffer.byteLength(source) > 16000) return source;
  const trimmed = source.trim(),
    tag = /^<([A-Z][A-Za-z0-9_.]*)\b/.exec(trimmed)?.[1];
  const attempts = [
    { prefix: '', suffix: '' },
    ...(tag ? [{ prefix: 'const __view = (', suffix: `</${tag}>);` }] : []),
    { prefix: 'const __view = (<ContextComponent ', suffix: ' />);' },
  ];
  for (const { prefix, suffix } of attempts) {
    const file = ts.createSourceFile(
      'context.tsx',
      prefix + source + suffix,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    if (
      (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
        ?.length
    )
      continue;
    const changes: { start: number; end: number; value: string }[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        if (/^[A-Z][A-Za-z0-9_.]*$/.test(node.tagName.getText(file)))
          for (const prop of node.attributes.properties) {
            if (
              !ts.isJsxAttribute(prop) ||
              !/^on(?:Click|Load|Error)$/.test(prop.name.getText(file)) ||
              !prop.initializer ||
              !ts.isJsxExpression(prop.initializer) ||
              !prop.initializer.expression
            )
              continue;
            const expression = prop.initializer.expression;
            if (
              !ts.isArrowFunction(expression) &&
              !ts.isFunctionExpression(expression) &&
              !ts.isIdentifier(expression) &&
              !ts.isPropertyAccessExpression(expression)
            )
              continue;
            let unsafe = false;
            const inspect = (part: ts.Node) => {
              if (
                (ts.isIdentifier(part) && privileged.has(part.text)) ||
                ts.isElementAccessExpression(part) ||
                part.kind === ts.SyntaxKind.ImportKeyword
              )
                unsafe = true;
              ts.forEachChild(part, inspect);
            };
            inspect(expression);
            const start = prop.name.getStart(file) - prefix.length,
              end = prop.name.getEnd() - prefix.length;
            if (!unsafe && start >= 0 && end <= source.length)
              changes.push({
                start,
                end,
                value: 'react' + prop.name.getText(file).slice(2) + 'Handler',
              });
          }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (changes.length) {
      let view = source;
      for (const change of changes.sort((a, b) => b.start - a.start))
        view = view.slice(0, change.start) + change.value + view.slice(change.end);
      return view;
    }
  }
  return source;
}

export function jsxEventPolicyValue(value: unknown): unknown | undefined {
  let changed = false,
    nodes = 0;
  const transform = (input: unknown, depth: number): unknown => {
    if (++nodes > 4096 || depth > 8) return input;
    if (typeof input === 'string') {
      if (!event.test(input)) return input;
      if (input.length <= 128 * 1024 && /^\s*[{[]/.test(input)) {
        try {
          const parsed: unknown = JSON.parse(input);
          const prior = changed;
          const result = transform(parsed, depth + 1);
          if (changed !== prior || JSON.stringify(parsed) !== JSON.stringify(result))
            return JSON.stringify(result);
        } catch {
          /* not a structured code artifact */
        }
      }
      return input.replace(
        /(^|\n)([ \t]*)(`{3,}|~{3,})(?:tsx|jsx)[ \t]*\r?\n([\s\S]*?)\r?\n\2\3[ \t]*(?=\n|$)/g,
        (whole, lead: string, indent: string, fence: string, code: string) => {
          const view = jsxCodeView(code);
          if (view === code) return whole;
          changed = true;
          return `${lead}${indent}${fence}tsx\n${view}\n${indent}${fence}`;
        },
      );
    }
    if (Array.isArray(input)) return input.map((item) => transform(item, depth + 1));
    if (!input || typeof input !== 'object') return input;
    const record = input as Record<string, unknown>,
      out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (
        (key === 'old' || key === 'new') &&
        typeof item === 'string' &&
        typeof record.path === 'string' &&
        !record.path.startsWith('/') &&
        !record.path.split(/[\\/]/).some((p) => p.startsWith('.')) &&
        /\.(?:tsx|jsx)$/.test(record.path) &&
        Object.keys(record).every((k) => ['path', 'old', 'new'].includes(k))
      ) {
        const view = jsxCodeView(item);
        if (view !== item) changed = true;
        out[key] = view;
      } else out[key] = transform(item, depth + 1);
    }
    return out;
  };
  const result = transform(value, 0);
  return changed ? result : undefined;
}
