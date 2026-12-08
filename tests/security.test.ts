import { describe, expect, it } from 'vitest';
import {
  assertSafe,
  newGitLabSigningToken,
  newToken,
  parseSensitiveTokenPrefixes,
} from '../packages/security/src/index.js';

it('rejects credentials emitted by the platform token generators', async () => {
  await expect(assertSafe({ content: newToken() })).rejects.toMatchObject({
    code: 'SENSITIVE_CONTENT_DETECTED',
    status: 422,
  });
  await expect(assertSafe({ content: newGitLabSigningToken() })).rejects.toMatchObject({
    code: 'SENSITIVE_CONTENT_DETECTED',
    status: 422,
  });
});

it('rejects signed cloud-storage URL signatures before persistence', async () => {
  const signatures = [
    `https://storage.example/object?X-Amz-Signature=${'a'.repeat(64)}`,
    `https://storage.example/object?X-Goog-Signature=${'b'.repeat(128)}`,
    `signature=${'c'.repeat(48)}`,
  ];
  for (const content of signatures) {
    await expect(assertSafe({ content })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  }
});

it('rejects Azure shared access signature URLs without requiring a credential label', async () => {
  const content = `https://account.blob.core.windows.net/container/blob?sv=2025-01-05&se=2026-01-01T00%3A00%3A00Z&sr=b&sp=read&sig=${'a'.repeat(64)}`;
  await expect(assertSafe({ content })).rejects.toMatchObject({
    code: 'SENSITIVE_CONTENT_DETECTED',
    status: 422,
  });
});

it('rejects unlabelled Replicate and Fireworks provider token prefixes', async () => {
  for (const content of [`r8_${'r'.repeat(37)}`, `fw_${'f'.repeat(40)}`]) {
    await expect(assertSafe({ content })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  }
});

it('rejects compound environment-variable names that assign credentials', async () => {
  for (const content of [
    `COHERE_API_KEY=${'c'.repeat(40)}`,
    `AWS_SECRET_ACCESS_KEY=${'a'.repeat(40)}`,
    `GITHUB_TOKEN=${'g'.repeat(40)}`,
  ]) {
    await expect(assertSafe({ content })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  }
});

describe('organization-specific token scanning', () => {
  it('rejects configured token prefixes before content can be published', async () => {
    await expect(
      assertSafe({ content: `example_prod_${'A'.repeat(32)}` }, ['example_prod_']),
    ).rejects.toMatchObject({ code: 'SENSITIVE_CONTENT_DETECTED', status: 422 });
  });

  it('accepts ordinary references and short values after a configured prefix', async () => {
    await expect(
      assertSafe({ content: 'The example_prod_ prefix appears in this guide.' }, ['example_prod_']),
    ).resolves.toBeUndefined();
    await expect(
      assertSafe({ content: `example_prod_${'A'.repeat(11)}` }, ['example_prod_']),
    ).resolves.toBeUndefined();
  });

  it('rejects organization tokens after URL and Base64 encoding', async () => {
    const token = `example_prod_${'A'.repeat(32)}`;
    const urlEncoded = encodeURIComponent(encodeURIComponent(token));
    const base64Encoded = Buffer.from(token).toString('base64');
    await expect(assertSafe({ content: urlEncoded }, ['example_prod_'])).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
    await expect(assertSafe({ content: base64Encoded }, ['example_prod_'])).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('rejects Base64 credentials split into short whitespace-delimited chunks', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const encoded = Buffer.from(token).toString('base64');
    const wrapped = encoded.match(/.{1,16}/g)!.join('\n');
    await expect(assertSafe({ content: wrapped })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('normalizes invisible formatting after decoding before scanning', async () => {
    const token = `example_prod_${'A'.repeat(32)}`;
    const obfuscated = token.replace('_prod_', '\u200b_prod_');
    const urlEncoded = encodeURIComponent(encodeURIComponent(obfuscated));
    const base64Encoded = Buffer.from(obfuscated).toString('base64');
    await expect(assertSafe({ content: urlEncoded }, ['example_prod_'])).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
    await expect(assertSafe({ content: base64Encoded }, ['example_prod_'])).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('rejects credentials obfuscated with invisible Unicode formatting characters', async () => {
    const token = `AKIA${'A'.repeat(16)}`;
    const obfuscated = token.split('').join('\u200b');
    await expect(assertSafe({ content: obfuscated })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('rejects credentials split by whitespace and accepts ordinary multiline text', async () => {
    const token = `ghp_${'x'.repeat(36)}`;
    for (const separator of [
      '\n',
      '\r\n',
      '\t',
      '\u2028',
      '\u2029',
      '\u000b',
      '\f',
      '\u0085',
      ' ',
      '\u00a0',
    ]) {
      const wrapped = token.match(/.{1,8}/g)!.join(separator);
      await expect(assertSafe({ content: wrapped })).rejects.toMatchObject({
        code: 'SENSITIVE_CONTENT_DETECTED',
        status: 422,
      });
    }
    await expect(
      assertSafe({
        content: 'The implementation guide covers token handling.\nReview it before release.',
      }),
    ).resolves.toBeUndefined();
  });

  it('fails closed when nested URL encoding exceeds the scan bound', async () => {
    const token = `example_prod_${'A'.repeat(32)}`;
    let encoded = token;
    for (let depth = 0; depth < 9; depth++) encoded = encodeURIComponent(encoded);
    await expect(assertSafe({ content: encoded }, ['example_prod_'])).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('rejects invalid or overly broad prefix configuration', () => {
    expect(parseSensitiveTokenPrefixes('example_prod_,payments_live-')).toEqual([
      'example_prod_',
      'payments_live-',
    ]);
    expect(() => parseSensitiveTokenPrefixes('token,')).toThrow();
    expect(() => parseSensitiveTokenPrefixes('example_prod_,example_prod_')).toThrow();
    expect(() =>
      parseSensitiveTokenPrefixes(Array.from({ length: 33 }, () => 'example_prod_').join(',')),
    ).toThrow();
  });

  it('rejects high-confidence payment and labelled national identifiers', async () => {
    for (const content of [
      'test card 4111 1111 1111 1111',
      'Aadhaar number: 1234 5678 9012',
      'PAN: ABCDE1234F',
      'SSN: 078-05-1120',
    ]) {
      await expect(assertSafe({ content })).rejects.toMatchObject({
        code: 'SENSITIVE_CONTENT_DETECTED',
        status: 422,
      });
    }
  });

  it('rejects a payment-card value encoded as canonical Base64', async () => {
    const encoded = Buffer.from('4111 1111 1111 1111').toString('base64');
    await expect(assertSafe({ content: encoded })).rejects.toMatchObject({
      code: 'SENSITIVE_CONTENT_DETECTED',
      status: 422,
    });
  });

  it('keeps reserved example contacts, placeholders and invalid card-like numbers usable', async () => {
    await expect(
      assertSafe({
        id: '123e4567-e89b-12d3-a456-426614174000',
        content: 'Support: engineer@example.com, phone <PHONE>, ref 4111111111111112',
      }),
    ).resolves.toBeUndefined();
  });
});
