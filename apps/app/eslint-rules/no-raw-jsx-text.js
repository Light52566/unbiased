// Flags user-visible text written directly in JSX, e.g. <Text>Hello</Text> or
// <Text>{'Hello'}</Text>. Put the string in src/i18n/*.json and use t('key').
// Text without letters (numbers, punctuation such as "·") is allowed.
const LETTER = /\p{L}/u;

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow hard-coded UI text in JSX; use i18n keys instead.' },
    messages: {
      rawText: 'Hard-coded UI text "{{text}}". Add it to src/i18n/*.json and use t().',
    },
    schema: [],
  },
  create(context) {
    const report = (node, text) =>
      context.report({ node, messageId: 'rawText', data: { text: text.trim().slice(0, 40) } });

    return {
      JSXText(node) {
        if (LETTER.test(node.value)) report(node, node.value);
      },
      // Only expression children of an element, not attributes like style={...}.
      'JSXElement > JSXExpressionContainer > Literal, JSXFragment > JSXExpressionContainer > Literal'(
        node,
      ) {
        if (typeof node.value === 'string' && LETTER.test(node.value)) report(node, node.value);
      },
      'JSXElement > JSXExpressionContainer > TemplateLiteral, JSXFragment > JSXExpressionContainer > TemplateLiteral'(
        node,
      ) {
        const text = node.quasis.map((q) => q.value.cooked ?? '').join('');
        if (LETTER.test(text)) report(node, text);
      },
    };
  },
};
