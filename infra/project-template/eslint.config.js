// Guards AI-written custom sections (prompt injection, D3): no network or eval APIs.
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const why = 'is banned in custom sections (no network or eval APIs).';
const network = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'];
const hosts = ['window', 'globalThis', 'self', 'navigator'];
// A scheme ("https:", "data:") or "//" prefix; \x2F because esquery regexes cannot hold "/".
const url = String.raw`/^([a-zA-Z][a-zA-Z0-9+.-]*:|\x2F\x2F)/`;

export default defineConfig(
  globalIgnores(['dist/']),
  { files: ['**/*.{ts,tsx}'], languageOptions: { parser: tseslint.parser } },
  {
    files: ['src/sections/custom/**'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...network.map((name) => ({ name, message: `${name} ${why}` })),
      ],
      'no-restricted-properties': [
        'error',
        ...hosts.flatMap((object) =>
          [...network, 'eval', 'Function', 'sendBeacon'].map((property) => ({
            object,
            property,
            message: `${property} ${why}`,
          })),
        ),
      ],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-syntax': [
        'error',
        // A computed specifier could be a URL at runtime.
        {
          selector: 'ImportExpression[source.type!="Literal"]',
          message: `import() of a computed specifier ${why}`,
        },
        { selector: `ImportExpression[source.value=${url}]`, message: `import() of a URL ${why}` },
        { selector: `ImportDeclaration[source.value=${url}]`, message: `import of a URL ${why}` },
      ],
    },
  },
);
