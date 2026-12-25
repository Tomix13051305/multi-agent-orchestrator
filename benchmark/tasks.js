import { isDeepStrictEqual } from 'node:util';
import { CODE_TASKS } from './code-tasks.js';

const clean = (text) => text.trim().replace(/^```[a-z]*\n([\s\S]*?)\n?```$/i, '$1').replaceAll('\r\n', '\n').trim();
const exactly = (expected) => (answer) => clean(answer).replace(/^\*\*|\*\*$|\.$/g, '') === String(expected);
const json = (expected) => (answer) => { try { return isDeepStrictEqual(JSON.parse(clean(answer)), expected); } catch { return false; } };

/** Expected values are calculated here, so that a typing mistake cannot make a wrong answer "right". */
const DAY = 86400000;
const sentence = 'The committee agreed that seventeen references were needed, even where the evidence seemed perfectly complete.';
const letters = [...sentence.toLowerCase()].filter((letter) => letter === 'e').length;
const daysBetween = (Date.UTC(2101, 2, 1) - Date.UTC(2099, 1, 10)) / DAY;
const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2000, 1, 29) + 1000 * DAY);
let power = 1;
for (let step = 0; step < 79; step += 1) power = (power * 23) % 101;
const base7 = (48879).toString(7);
const snippet = 'let a = [3, 1, 2];\nconst b = a;\nb.sort();\na = a.concat([0]);\nb.push(9);\nlet s = 0;\nfor (var i = 0; i < a.length; i++) { if (i % 2) continue; s += a[i] * (i + 1); }\nconst result = `${s}-${b.length}-${i}-${typeof null}`;';
const traced = (() => { let a = [3, 1, 2]; const b = a; b.sort(); a = a.concat([0]); b.push(9); let s = 0; let i = 0; for (; i < a.length; i += 1) if (i % 2 === 0) s += a[i] * (i + 1); return `${s}-${b.length}-${i}-object`; })();
/** Knights tell the truth, knaves lie. A: "B is a knave." B: "A and C are of the same kind." C: "Exactly one of us is a knight." D: "C lies, and A tells the truth." */
const knights = (() => {
  const solutions = [];
  for (let bits = 0; bits < 16; bits += 1) {
    const [a, b, c, d] = [0, 1, 2, 3].map((bit) => Boolean(bits & (1 << bit)));
    if (a === !b && b === (a === c) && c === (a + b + c + d === 1) && d === (!c && a)) solutions.push(['A', 'B', 'C', 'D'].filter((_, index) => [a, b, c, d][index]).join(','));
  }
  return solutions;
})();

const people = [['Zoe', 31, 'Riga'], ['adam', 25, 'Oslo'], ['Bea', 31, 'Bonn'], ['Carl', 25, 'Rome'], ['Émile', 40, 'Lyon'], ['Dan', 31, 'Cork']];
const sortedPeople = people.toSorted((a, b) => b[1] - a[1]).map(([name, age]) => `${age} ${name}`).join('\n');
const mails = ['Ann.Lee@Example.com', 'bob@test.org ', 'ann.lee@example.com', 'BOB@TEST.ORG', 'c+d@x.io', 'not-a-mail', 'c+d@X.io', 'eve@site'];
const uniqueMails = ['ann.lee@example.com', 'bob@test.org', 'c+d@x.io'];
const csvRows = [{ id: 7, note: 'plain' }, { id: 8, note: 'a, b' }, { id: 9, note: 'say "yes"' }, { id: 10, note: '' }];
const csv = 'id,note\n7,plain\n8,"a, b"\n9,"say ""yes"""\n10,';
const invoice = 'Hi, invoice no. INV-0093 from 3 Feb 2024 (due in 30 days). Items: 2x cable at 4.50 EUR, 1x router 59.99 EUR. We already got 20 EUR. Old number was INV-0039, please ignore it.';
const invoiceData = { number: 'INV-0093', date: '2024-02-03', due: '2024-03-04', total: 68.99, open: 48.99 };

function fiveLines(answer) {
  const lines = clean(answer).split('\n');
  return lines.length === 5 && lines.every((line, index) => {
    const words = line.split(' ');
    return words.length === 4 && words.every((word) => /^[A-Za-z]+$/.test(word) && word.toLowerCase().startsWith('PQRST'[index].toLowerCase())) && new Set(words.map((word) => word.toLowerCase())).size === 4;
  });
}

function table(answer) {
  const rows = clean(answer).split('\n').map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  return rows.length === 5 && rows[1].length === 3 && rows[1].every((cell) => /^:?-+:?$/.test(cell)) && isDeepStrictEqual([rows[0], ...rows.slice(2)], [['City', 'Mean', 'Max'], ['Oslo', '2.0', '7'], ['Riga', '2.5', '9'], ['Cork', '8.3', '11']]);
}

const code = CODE_TASKS.map(({ id, prompt, ...task }) => ({
  id, kind: 'code', type: 'code', ...task,
  prompt: `${prompt}\n\nWrite a JavaScript ES module without imports. Reply with only the code, in one code block.`,
  reference: `\`\`\`js\n${task.reference}\n\`\`\``, wrong: [`\`\`\`js\n${task.wrong}\n\`\`\``, 'I cannot do this.']
}));

const reasoning = [
  { id: 'reason-letters', prompt: `How many times does the letter "e" (either case) occur in this sentence?\n\n${sentence}\n\nReply with only the number.`, check: exactly(letters), reference: String(letters), wrong: [String(letters - 1), `The answer is ${letters + 1}`] },
  { id: 'reason-days', prompt: 'How many days are there from 10 February 2099 to 1 March 2101 in the Gregorian calendar? Count the end date but not the start date. Reply with only the number.', check: exactly(daysBetween), reference: String(daysBetween), wrong: [String(daysBetween + 1)] },
  { id: 'reason-weekday', prompt: '29 February 2000 was a Tuesday. Which weekday is exactly 1000 days later? Reply with only the English name of the day.', check: exactly(weekday), reference: weekday, wrong: ['Sunday'] },
  { id: 'reason-modulo', prompt: 'What is the remainder when 23 to the power of 79 is divided by 101? Reply with only the number.', check: exactly(power), reference: String(power), wrong: [String((power + 1) % 101)] },
  { id: 'reason-base', prompt: 'Write the decimal number 48879 in base 7. Reply with only the digits.', check: exactly(base7), reference: base7, wrong: ['262334'] },
  { id: 'reason-trace', prompt: `What is the value of \`result\` after this JavaScript code runs? Reply with only the string, without quotes.\n\n${snippet}`, check: exactly(traced), reference: traced, wrong: [traced.replace('object', 'null')] },
  { id: 'reason-knights', prompt: 'Four people are each either a knight, who always tells the truth, or a knave, who always lies. A says: "B is a knave." B says: "A and C are of the same kind." C says: "Exactly one of the four of us is a knight." D says: "C is a knave and A is a knight." Who are the knights? Reply with only their letters in alphabetical order, separated by commas without spaces.', check: exactly(knights[0]), solutions: knights, reference: knights[0], wrong: ['B,C', 'A'] }
];

const format = [
  { id: 'format-invoice', prompt: `Extract the data from this message:\n\n${invoice}\n\nReply with only a JSON object with the keys "number", "date" and "due" (YYYY-MM-DD), "total" (sum of the items) and "open" (what is still to be paid), both as numbers.`, check: json(invoiceData), reference: JSON.stringify(invoiceData), wrong: [JSON.stringify({ ...invoiceData, due: '2024-03-05' }), JSON.stringify({ ...invoiceData, total: '68.99' })] },
  { id: 'format-sort', prompt: `Sort these people by age from oldest to youngest. People of the same age must stay in the order given here.\n\n${people.map(([name, age, city]) => `${name}, ${age}, ${city}`).join('\n')}\n\nReply with only one line per person in the form "age name".`, check: exactly(sortedPeople), reference: sortedPeople, wrong: [people.toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, age]) => `${age} ${name}`).join('\n')] },
  { id: 'format-csv', prompt: `Convert this JSON to CSV as described in RFC 4180, with a header row and \\n line breaks. Quote a field only when it is necessary.\n\n${JSON.stringify(csvRows)}\n\nReply with only the CSV.`, check: exactly(csv), reference: csv, wrong: [csv.replace('"a, b"', 'a, b'), csv.replace('10,', '10,""')] },
  { id: 'format-lines', prompt: 'Write exactly 5 lines with exactly 4 different English words each, separated by single spaces. Every word of line 1 starts with P, of line 2 with Q, of line 3 with R, of line 4 with S and of line 5 with T. Use letters only, no punctuation or numbering. Reply with only the lines.', check: fiveLines, reference: 'Pink pigs play piano\nQuiet queens question quickly\nRed robots run races\nSeven sailors sing softly\nTall trees touch towers', wrong: ['Pink pigs play piano\nQuiet queens ask quickly\nRed robots run races\nSeven sailors sing softly\nTall trees touch towers', 'Pink pigs play piano.'] },
  { id: 'format-mails', prompt: `Clean this list of e-mail addresses: remove surrounding spaces, convert to lower case, drop entries that are not of the form name@domain.tld, and remove duplicates while keeping the order of first appearance.\n\n${JSON.stringify(mails)}\n\nReply with only a JSON array.`, check: json(uniqueMails), reference: JSON.stringify(uniqueMails), wrong: [JSON.stringify([...uniqueMails, 'eve@site']), JSON.stringify(uniqueMails.toSorted().reverse())] },
  { id: 'format-table', prompt: 'Temperatures: Riga 1, 9, -4, 4; Oslo -3, 2, 7; Cork 6, 11, 8. Make a Markdown table with the columns City, Mean and Max, sorted by mean from lowest to highest. Give the mean with exactly one decimal (round half up) and the maximum as an integer. Reply with only the table.', check: table, reference: '| City | Mean | Max |\n|---|---|---|\n| Oslo | 2.0 | 7 |\n| Riga | 2.5 | 9 |\n| Cork | 8.3 | 11 |', wrong: ['| City | Mean | Max |\n|---|\n| Oslo | 2.0 | 7 |\n| Riga | 2.5 | 9 |\n| Cork | 8.3 | 11 |', '| City | Mean | Max |\n|---|---|---|\n| Oslo | 2 | 7 |\n| Riga | 2.5 | 9 |\n| Cork | 8.3 | 11 |'] },
  { id: 'format-regex', kind: 'regex', prompt: 'Write one JavaScript regular expression that matches a complete string only if it is a 24-hour time from 00:00 to 23:59, optionally followed by seconds from :00 to :59. Hours always have two digits. Reply with only the pattern, without slashes, flags or quotes.', accept: ['00:00', '23:59', '09:05', '19:30:00', '23:59:59', '20:00'], reject: ['24:00', '9:05', '12:60', '12:5', '12:30:60', '12:30:', ' 12:30', '12:30\n', '1230', '29:00', '12:30:00:00'], reference: '^(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?$', wrong: ['^[0-2]\\d:[0-5]\\d(:[0-5]\\d)?$', '(?:[01]\\d|2[0-3]):[0-5]\\d'] }
];

/** 24 tasks with answers that a program can check. */
export const TASKS = [
  ...code,
  ...reasoning.map((task) => ({ kind: 'text', type: 'analysis', ...task })),
  ...format.map((task) => ({ kind: 'text', type: 'analysis', ...task }))
];
