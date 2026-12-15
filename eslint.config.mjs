import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      '**/dist/**',
      'dist-migrator/**',
      'coverage/**',
      '.local/**',
      'integrations/native/**/*.mjs',
      'contracts/**',
      'examples/hooks/context-guard.mjs',
      'integrations/claude/relory/scripts/runtime.mjs',
      'examples/hooks/memory-checkpoint.mjs',
      'examples/hooks/native-memory.mjs',
      'examples/hooks/field-evidence-worker.mjs',
      'integrations/claude/relory/scripts/field-evidence-worker.mjs',
      'examples/hooks/source-protection.mjs',
      'integrations/claude/relory/scripts/source-protection.mjs',
      'examples/hooks/copilot-context-guard.mjs',
      'examples/hooks/cursor-context-guard.mjs',
      'examples/hooks/pi-context-guard.mjs',
      'examples/hooks/pi-lifecycle.mjs',
      'examples/hooks/opencode-context-guard.js',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
