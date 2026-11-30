// 调度器和 Claude 侧边栏共用的最终回复格式。正文里引用标签不会改变状态。
const sectionHeading = /^[ \t]*(被阻碍|交给总指挥|需要你选择)[:：](.*)$/;

function classifyReply(text) {
  const sections = { 被阻碍: [], 交给总指挥: [] };
  let body;
  let afterBlank = false;
  for (const line of text.split(/\r?\n/)) {
    const heading = sectionHeading.exec(line);
    if (heading) {
      body = null;
      if (sections[heading[1]]) {
        body = [];
        sections[heading[1]].push(body);
        if (heading[2].trim()) body.push(heading[2].trim());
      }
    } else if (body && line.trim()) {
      // Markdown 列表可以用空行分隔各项。普通的新段落则结束上一条说明。
      if (afterBlank && body.length && !/^[ \t]*(?:[-*+] |\d+[.、)）]\s*)/.test(line)) body = null;
      else body.push(line.trimEnd());
    }
    afterBlank = !line.trim();
  }
  const blocked = sections.被阻碍.map(lines => lines.join('\n').trim()).join('\n');
  const handoff = sections.交给总指挥.map(lines => lines.join('\n').trim() || '未说明具体事项').join('\n');
  const options = [];
  const choices = text.match(/^[ \t]*需要你选择[:：]?[ \t]*\r?\n([\s\S]*)$/m);
  if (choices) {
    for (const line of choices[1].split('\n')) {
      const option = line.match(/^\s*(?:[-*]\s*)?(\d+)[.、)）]\s*(.+?)\s*$/);
      if (option) options.push(option[2].replace(/\*\*/g, ''));
      else if (sectionHeading.test(line) || (options.length && line.trim())) break;
      if (options.length === 8) break;
    }
  }
  const status = sections.被阻碍.length ? 'blocked' : options.length ? 'question' : 'done';
  return { status, blocked, handoff, options };
}

module.exports = { classifyReply, sectionHeading };
