// Guards AI-written custom sections (prompt injection, D3): no network or eval APIs.
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const why = 'is banned in custom sections (no network or eval APIs).';
const network = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'];
// Banned as a member of anything, not of a list of hosts: covers top/parent/opener/frames,
// aliases (const w = window; w.fetch) and TS forms like top!.fetch.
const members = [...network, 'eval', 'Function', 'sendBeacon'];
const member = `/^(${members.join('|')})$/`;
const memberWhy = `Members named ${members.join(', ')} are banned in custom sections.`;
// A scheme ("https:", "data:") or "//" prefix; \x2F because esquery regexes cannot hold "/".
const url = String.raw`/^([a-zA-Z][a-zA-Z0-9+.-]*:|\x2F\x2F)/`;

export default defineConfig(
  globalIgnores(['dist/']),
  { files: ['**/*.{ts,tsx}'], languageOptions: { parser: tseslint.parser } },
  {
    files: ['src/sections/custom/**'],
    // eslint-disable comments and inline rule config must not switch the guard off.
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-globals': [
        'error',
        ...network.map((name) => ({ name, message: `${name} ${why}` })),
      ],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: `MemberExpression[property.name=${member}]`, message: memberWhy },
        { selector: `MemberExpression[property.value=${member}]`, message: memberWhy },
        { selector: `Property[key.name=${member}]`, message: memberWhy },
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
