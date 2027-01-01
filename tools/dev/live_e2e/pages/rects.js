// What a note on the screen must keep clear of: every line of text and every control, and the page they are in, in points of the screen.
function taken() {
  const frame = (outerWidth - innerWidth) / 2;  // the borders that count as part of a window on Windows
  const left = screenX + frame, top = screenY + outerHeight - innerHeight - frame, rects = [];
  const add = (r, text) => { if (r.width && r.height) rects.push({ x: left + r.x, y: top + r.y, width: r.width, height: r.height, text: text.trim() }); };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), range = document.createRange();
  while (texts.nextNode()) {
    if (!texts.currentNode.data.trim()) continue;
    range.selectNodeContents(texts.currentNode);
    for (const r of range.getClientRects()) add(r, texts.currentNode.data);
  }
  for (const control of document.querySelectorAll('button, input, select')) add(control.getBoundingClientRect(), control.textContent || control.id);
  return { page: { x: left, y: top, width: innerWidth, height: innerHeight }, taken: rects };
}
