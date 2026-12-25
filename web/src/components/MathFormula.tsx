import { createElement, type ReactNode } from 'react';
import {
  containsUnsafeMarkup,
  parseSafeMathAst,
  type MathAstNode,
} from '../lib/mathRender';

function renderNode(node: MathAstNode, key: string): ReactNode {
  switch (node.type) {
    case 'ident':
      return createElement('mi', { key }, node.value);
    case 'number':
      return createElement('mn', { key }, node.value);
    case 'op':
      return createElement('mo', { key }, node.value);
    case 'text':
      return node.value ? createElement('mtext', { key }, node.value) : null;
    case 'frac':
      return createElement(
        'mfrac',
        { key },
        createElement('mrow', { key: `${key}-n` }, node.num.map((n, i) => renderNode(n, `${key}-n-${i}`))),
        createElement('mrow', { key: `${key}-d` }, node.den.map((n, i) => renderNode(n, `${key}-d-${i}`))),
      );
    case 'sqrt':
      return createElement(
        'msqrt',
        { key },
        createElement('mrow', { key: `${key}-b` }, node.body.map((n, i) => renderNode(n, `${key}-b-${i}`))),
      );
    case 'sup':
      return createElement(
        'msup',
        { key },
        renderNode(node.base, `${key}-b`),
        createElement('mrow', { key: `${key}-e` }, node.exp.map((n, i) => renderNode(n, `${key}-e-${i}`))),
      );
    case 'sub':
      return createElement(
        'msub',
        { key },
        renderNode(node.base, `${key}-b`),
        createElement('mrow', { key: `${key}-s` }, node.sub.map((n, i) => renderNode(n, `${key}-s-${i}`))),
      );
    case 'subsup':
      return createElement(
        'msubsup',
        { key },
        renderNode(node.base, `${key}-b`),
        createElement('mrow', { key: `${key}-s` }, node.sub.map((n, i) => renderNode(n, `${key}-s-${i}`))),
        createElement('mrow', { key: `${key}-p` }, node.sup.map((n, i) => renderNode(n, `${key}-p-${i}`))),
      );
    case 'group':
      return createElement(
        'mrow',
        { key },
        node.children.map((n, i) => renderNode(n, `${key}-g-${i}`)),
      );
  }
}

export function MathFormula({
  tex,
  display = false,
}: {
  tex: string;
  display?: boolean;
}) {
  const safe = String(tex ?? '').trim();
  if (!safe || containsUnsafeMarkup(safe)) {
    return createElement(
      'code',
      { className: `md-math md-math--literal${display ? ' md-math--display' : ''}` },
      display ? `$$${safe}$$` : `$${safe}$`,
    );
  }
  const ast = parseSafeMathAst(safe);
  const mathElement = createElement(
    'math',
    {
      display: display ? 'block' : 'inline',
      'aria-label': safe,
    },
    createElement(
      'mrow',
      null,
      ast.map((node, index) => renderNode(node, `m-${index}`)),
    ),
  );
  return createElement(
    display ? 'div' : 'span',
    {
      className: display ? 'md-math md-math--display' : 'md-math md-math--inline',
      'data-math-mode': display ? 'display' : 'inline',
    },
    mathElement,
  );
}
