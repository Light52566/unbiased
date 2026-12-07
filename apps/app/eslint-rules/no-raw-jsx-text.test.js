const { RuleTester } = require('eslint');

const rule = require('./no-raw-jsx-text');

const tester = new RuleTester({
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
});

tester.run('no-raw-jsx-text', rule, {
  valid: [
    "<Text>{t('tabs.feed')}</Text>",
    '<Text>{title}</Text>',
    '<Text>  </Text>',
    '<Text>{count} · 42</Text>',
    '<View style={{ textAlign: \'center\' }} accessibilityRole="header" />',
  ],
  invalid: [
    { code: '<Text>Hello</Text>', errors: [{ messageId: 'rawText' }] },
    { code: '<Text>Merhaba dünya</Text>', errors: [{ messageId: 'rawText' }] },
    { code: "<Text>{'Feed'}</Text>", errors: [{ messageId: 'rawText' }] },
    { code: '<>{`Saved ${n}`}</>', errors: [{ messageId: 'rawText' }] },
    { code: '<Text>{n} items</Text>', errors: [{ messageId: 'rawText' }] },
  ],
});
