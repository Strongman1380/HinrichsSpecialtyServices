module.exports = [
  {
    // Legacy Vercel APIs and TypeScript design prototypes are not production entry points.
    ignores: ['**/node_modules/**', '**/dist/**', 'test-results/**', 'playwright-report/**', 'api/**', '**/*.ts', '**/*.tsx'],
  },
  {
    files: ['**/*.js', '**/*.jsx'],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: {
      'no-debugger': 'error',
      'no-dupe-args': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-invalid-regexp': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'no-unexpected-multiline': 'error',
      'no-loss-of-precision': 'error',
      'no-sparse-arrays': 'error',
    },
  },
];
