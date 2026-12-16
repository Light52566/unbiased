// Flags a checkbox, radio or switch role written inline in JSX, e.g.
// <Pressable accessibilityRole="radio" accessibilityState={{ checked }} />.
// React Native Web 0.21 ignores accessibilityState, so such a toggle has no
// aria-checked on web unless someone remembers to add it. Spread
// toggleA11y(role, checked) from @unbiased/ui instead: it sets the role,
// accessibilityState and aria-checked from one place.
const TOGGLE_ROLES = new Set(['checkbox', 'radio', 'switch']);
const ROLE_PROPS = new Set(['role', 'accessibilityRole']);

/**
 * String values an attribute expression can produce, for the shapes used in JSX:
 * literals, templates without expressions, ternaries and logical operators.
 * @param {any} node
 * @returns {string[]}
 */
function strings(node) {
  if (!node) return [];
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node.value] : [];
    case 'TemplateLiteral':
      return node.expressions.length === 0 ? [node.quasis[0].value.cooked ?? ''] : [];
    case 'JSXExpressionContainer':
      return strings(node.expression);
    case 'ConditionalExpression':
      return [...strings(node.consequent), ...strings(node.alternate)];
    case 'LogicalExpression':
      return [...strings(node.left), ...strings(node.right)];
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return strings(node.expression);
    default:
      return [];
  }
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require toggleA11y() for checkbox, radio and switch roles so web gets aria-checked.',
    },
    messages: {
      inlineToggle:
        'Toggle role "{{role}}" written inline. Spread toggleA11y(\'{{role}}\', checked) from @unbiased/ui so web gets aria-checked.',
    },
    schema: [],
  },
  create(context) {
    return {
      /** @param {any} node */
      JSXAttribute(node) {
        if (node.name.type !== 'JSXIdentifier' || !ROLE_PROPS.has(node.name.name)) return;
        const role = strings(node.value).find((value) => TOGGLE_ROLES.has(value));
        if (role) context.report({ node, messageId: 'inlineToggle', data: { role } });
      },
    };
  },
};

export default rule;
