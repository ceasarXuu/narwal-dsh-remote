// Check the handwritten browser sources, never the generated loader bundle.
export default [{
  files: ['ui/**/*.{js,jsx}'],
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
    globals: Object.fromEntries([
      'AbortController', 'Blob', 'CSS', 'EventSource', 'FileReader', 'MutationObserver', 'ResizeObserver', 'crypto',
      'localStorage', 'URL', 'URLSearchParams', 'window', 'document', 'location', 'navigator', 'fetch', 'console',
      'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
      'requestAnimationFrame', 'cancelAnimationFrame', '__NARWAL_CLIENT_VERSION__', '__MAID_VERSION__',
    ].map(name => [name, 'readonly'])),
  },
  rules: {
    'no-undef': 'error',
    'no-dupe-keys': 'error',
    'no-unreachable': 'error',
    'no-cond-assign': 'error',
    'no-restricted-syntax': ['error', 'ImportExpression'],
  },
}]
