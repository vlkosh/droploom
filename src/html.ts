const BODY_CLOSE_SOURCE = '</body\\s*>';

/**
 * Индекс последнего закрывающего тега </body> (регистронезависимо).
 * Регулярка ищет по исходной строке, поэтому UTF-16 суррогаты и не-ASCII символы не сдвигают позиции.
 */
export const findLastBodyClose = (html: string): number => {
  const pattern = new RegExp(BODY_CLOSE_SOURCE, 'gi');
  let index = -1;

  for (let match = pattern.exec(html); match !== null; match = pattern.exec(html)) {
    index = match.index;
  }

  return index;
};

/** Вставляет рекламный сниппет прямо перед </body>, либо в конец документа, если тега нет. */
export const applyAdSnippet = (html: string, snippet: string | null | undefined): string => {
  if (!snippet || snippet.trim() === '') return html;

  const block = `\n${snippet}\n`;
  const index = findLastBodyClose(html);

  if (index === -1) return `${html}${block}`;

  return `${html.slice(0, index)}${block}${html.slice(index)}`;
};

const escapeHtmlText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Добавляет <title>, если в документе его нет и заголовок передан. */
export const injectTitle = (html: string, title: string | undefined): string => {
  const value = title?.trim();

  if (!value || value === '') return html;
  if (/<title[\s>]/i.test(html)) return html;

  const tag = `<title>${escapeHtmlText(value)}</title>`;

  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return `${html.slice(0, at)}\n${tag}${html.slice(at)}`;
  }

  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}\n${tag}${html.slice(at)}`;
  }

  return `${tag}\n${html}`;
};
