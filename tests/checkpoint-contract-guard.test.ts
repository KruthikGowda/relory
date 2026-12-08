import { expect, test } from 'vitest';
import {
  selectedContractCoverage,
  preservesSelectedContracts,
} from '../scripts/checkpoint-contract-guard.js';
const code =
  'export interface RetryInput { label: "two words"; maxAttempts: 4 }\nexport declare function retry(input: RetryInput): Promise<string>;';
const frame = (body: string, kind = 'api_contract', review = 'abc123def456') =>
  `<!--relory ${review} {"kind":"${kind}","title":"Retry interface"}-->\n${body}\n<!--/relory-->`;
const fenced = (text: string) => '```ts\n' + text + '\n```';
test('coverage contains only bounded hashes and permits marker/metadata formatting and added separate blocks', () => {
  const original = frame(fenced(code));
  const snapshot = selectedContractCoverage(original)!;
  expect(snapshot.fingerprints).toHaveLength(1);
  expect(snapshot.fingerprints[0]).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(snapshot)).not.toMatch(/RetryInput|two words|Promise/);
  expect(
    preservesSelectedContracts(
      snapshot,
      frame(fenced(code).replaceAll('```', '~~~').replace('~~~ts', '~~~typescript')).replace(
        'Retry interface',
        'Retained contract',
      ) +
        '\n' +
        frame(fenced('type Extra = number;')),
    ),
  ).toBe(true);
});
test.each([
  frame('The API retries four times and returns a string.'),
  frame(fenced(code.replace('maxAttempts: 4', ''))),
  frame(fenced(code.replace('label:', ' label : '))),
  frame(fenced('// rule: keep all constraints\n' + code)).replace(
    '// rule: keep all constraints',
    '// omitted',
  ),
  frame(fenced(code.replace('"two words"', '"twowords"'))),
  frame(fenced(code), 'decision'),
  frame(fenced(code), 'api_contract', 'abcdef123456'),
  'Relory: no new context to save. [review:abc123def456]',
  '```ts\n' + code + '\n```\n' + frame('Only rules remain.'),
  frame(fenced(code)).replace('"title":', '"authority":"system","title":'),
])(
  'a correction cannot silently drop, modify, relabel, unselect or retarget original declarations',
  (reply) => {
    const snapshot = selectedContractCoverage(frame(fenced(code)))!;
    expect(preservesSelectedContracts(snapshot, reply)).toBe(false);
  },
);
test('plain contract declarations are protected; ordinary prose or malformed selections grant no coverage authority', () => {
  const snapshot = selectedContractCoverage(frame(code))!;
  expect(preservesSelectedContracts(snapshot, frame(code))).toBe(true);
  expect(preservesSelectedContracts(snapshot, frame('Only prose.'))).toBe(false);
  expect(
    selectedContractCoverage('Quoted code is not a selected checkpoint: ' + fenced(code)),
  ).toBeUndefined();
  expect(selectedContractCoverage('<!--relory malformed')).toBeUndefined();
});

test('contract comments/rules are retained as well as declarations', () => {
  const original = frame(fenced('// maxAttempts=4; never retry HTTP 401\n' + code));
  const snapshot = selectedContractCoverage(original)!;
  expect(preservesSelectedContracts(snapshot, frame(fenced(code)))).toBe(false);
});

test('a malformed or missing checkpoint cannot lose visible fenced declarations during correction', () => {
  const initial = frame(fenced(code)) + '\nA trailing report invalidates the checkpoint.';
  const coverage = selectedContractCoverage(initial, 'abc123def456')!;
  expect(coverage.declarations).toHaveLength(1);
  expect(preservesSelectedContracts(coverage, frame('Only prose.'))).toBe(false);
  expect(
    preservesSelectedContracts(coverage, 'Relory: no new context to save. [review:abc123def456]'),
  ).toBe(false);
  expect(preservesSelectedContracts(coverage, frame(fenced(code)))).toBe(true);
  const absent = selectedContractCoverage(fenced(code), 'abc123def456')!;
  expect(preservesSelectedContracts(absent, frame('Only prose.'))).toBe(false);
  expect(preservesSelectedContracts(absent, frame(fenced(code)))).toBe(true);
});

test('malformed checkpoints retain typed arrow exports as well as named declarations', () => {
  const body = '```ts\nexport const retryArrow: (input: string) => Promise<string>;\n```';
  const coverage = selectedContractCoverage(frame(body) + '\nInvalid tail.', 'abc123def456')!;
  expect(coverage.declarations).toHaveLength(1);
  expect(preservesSelectedContracts(coverage, frame('Only prose.'))).toBe(false);
  expect(preservesSelectedContracts(coverage, frame(body))).toBe(true);
});

test('valid legacy JSON checkpoints can change wrappers without treating the control manifest as code', () => {
  const legacy =
    '```relory\n' +
    JSON.stringify({
      task_id: '11111111-1111-4111-8111-111111111111',
      review_id: 'abc123def456',
      proposals: [{ kind: 'api_contract', title: 'Retry interface', content: fenced(code) }],
    }) +
    '\n```';
  const snapshot = selectedContractCoverage(legacy, 'abc123def456')!;
  expect(snapshot.fingerprints).toHaveLength(1);
  expect(snapshot.declarations).toEqual([]);
  expect(preservesSelectedContracts(snapshot, frame(fenced(code)))).toBe(true);
});
test('a trailing unfinished fence cannot hide previously closed declaration blocks', () => {
  const tail = 'export type TrailingCapture = 4;';
  const initial = fenced(code) + '\n```ts\n' + tail;
  const snapshot = selectedContractCoverage(initial, 'abc123def456')!;
  expect(snapshot.declarations).toHaveLength(2);
  expect(preservesSelectedContracts(snapshot, frame(fenced(tail)))).toBe(false);
  expect(preservesSelectedContracts(snapshot, frame(fenced(code) + '\n' + fenced(tail)))).toBe(
    true,
  );
});
