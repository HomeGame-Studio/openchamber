export function splitHtmlArtifact(content) {
  const text = String(content || '');
  const match = /```(?:html|htm)\s*\n([\s\S]*?)\n```/i.exec(text);
  if (!match) {
    const unfinished = /```(?:html|htm)\s*\n/i.exec(text);
    if (unfinished) return { summary: text.slice(0, unfinished.index).trim(), html: null, incomplete: true };
    return { summary: text, html: null, incomplete: false };
  }
  const html = match[1].trim();
  if (!/<(?:!doctype\s+html|html|style|main|section|div)\b/i.test(html)) return { summary: text, html: null, incomplete: false };
  const summary = [text.slice(0, match.index).trim(), text.slice(match.index + match[0].length).trim()].filter(Boolean).join('\n\n');
  if (/<(?:!doctype\s+html|html)\b/i.test(html) && !/<\/html\s*>/i.test(html)) return { summary, html: null, incomplete: true };
  return { summary, html, incomplete: false };
}

export function isUiRequest(content) {
  const text = String(content || '');
  // A repo name such as homegame-design-system is a noun, not an imperative.
  // Require an actual creation/show phrase followed by a UI object.
  return /\b(?:build|create|make|generate|code)\s+[\s\S]{0,160}\b(?:ui|interface|dashboard|landing page|web ?page|website|mockup|prototype|app screen|design)\b/i.test(text)
    || /\b(?:show|design|prototype)\s+(?:(?:me|us|a|an|the|some|sample|quick|new|polished|small|simple|compact)\s+){0,8}(?:ui|interface|dashboard|landing page|web ?page|website|mockup|prototype|app screen|design)\b/i.test(text);
}
