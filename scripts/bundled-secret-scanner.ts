import { lintSource } from '@secretlint/core';
import { creator } from '@secretlint/secretlint-rule-preset-recommend';
import { isDeepStrictEqual } from 'node:util';
import { extname } from 'node:path';

const descriptor = {
  rules: [
    {
      id: '@secretlint/secretlint-rule-preset-recommend',
      rules: [{ id: '@secretlint/secretlint-rule-filter-comments', disabled: true }],
    },
  ],
};
/** Standalone equivalent of the one engine configuration used by assertSafe.
 * Static rule imports avoid loading executable scanner code from a consumer's repository.
 * Unknown configuration fails closed, rather than silently dropping a rule or option.
 */
export async function createEngine(options: unknown) {
  if (
    !isDeepStrictEqual(options, {
      formatter: 'json',
      color: false,
      terminalLink: false,
      maskSecrets: true,
      configFileJSON: descriptor,
    })
  )
    throw Error('Unsupported bundled scanner configuration');
  return {
    async executeOnContent({ content, filePath }: { content: string; filePath: string }) {
      const result = await lintSource({
        source: { content, filePath, ext: extname(filePath), contentType: 'text' },
        options: {
          maskSecrets: true,
          config: { rules: [{ ...descriptor.rules[0]!, rule: creator }] },
        },
      });
      // Identical to @secretlint/node: only error-severity messages fail scanning.
      // The caller consumes ok only; discard formatted diagnostics and source content.
      return { ok: !result.messages.some((message) => message.severity === 'error'), output: '' };
    },
  };
}
