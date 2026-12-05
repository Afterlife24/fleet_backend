import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Backend: Node only. Browser stores, frontend modules and browser-only packages are not allowed.
export default tseslint.config(
  { ignores: ['dist', 'build-artifacts'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.ts'],
  },
  {
    // Server and shared code must stay free of browser stores, services and
    // browser-only modules (frontend state, UI libraries, the `@/` alias).
    files: ['**/*.ts'],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/src/store/**', '**/src/services/**'],
              message:
                'The backend must not import frontend stores or services.',
            },
            {
              group: [
                '**/src/components/**',
                '**/src/hooks/**',
                '**/src/app/**',
                '@/*',
              ],
              message:
                'The backend must not import browser-only frontend modules.',
            },
            {
              group: [
                'react',
                'react/*',
                'react-dom',
                'react-dom/*',
                'react-router-dom',
                'zustand',
                'zustand/*',
                '@tanstack/react-query',
                '@radix-ui/*',
                'framer-motion',
                'lucide-react',
                'jspdf',
                'jsqr',
                'qrcode',
              ],
              message: 'Browser-only package; not allowed in the backend.',
            },
          ],
        },
      ],
    },
  }
);
