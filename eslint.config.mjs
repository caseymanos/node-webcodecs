import ts from '@typescript-eslint/eslint-plugin';

export default [
  ...ts.configs['flat/recommended'],
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
      // The native binding and optional SDK dependencies must resolve lazily from CJS.
      '@typescript-eslint/no-require-imports': ['error', { allow: ['^(sharp|mediabunny|node-gyp-build)$'] }],
    },
  },
  {
    files: ['src/native.ts'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // The N-API bindings are untyped. Keep the gaps visible while migrating them.
    files: ['src/*Encoder.ts', 'src/*Decoder.ts', 'src/VideoFrame.ts', 'src/native.ts', 'src/transform.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'warn' },
  },
];
