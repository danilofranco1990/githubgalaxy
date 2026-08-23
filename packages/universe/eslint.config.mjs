import baseConfig from '@gu/config/eslint';

export default [
  ...baseConfig,
  {
    files: ['test/perf/**/*.js'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
      },
    },
  },
];
