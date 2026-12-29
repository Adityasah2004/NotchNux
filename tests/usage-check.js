// Run: gjs -m tests/usage-check.js  (exit 1 on the first failure)
// Day arithmetic in helpers/appusage.js and colours in helpers/covertint.js.
import { dayKey, parseUsage, usageTotals } from '../src/helpers/appusage.js';
import { dominantTint } from '../src/helpers/covertint.js';

let n = 0;
const eq = (a, b, what) => {
    n++;
    if (JSON.stringify(a) !== JSON.stringify(b)) {
        printerr(`FAIL: ${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
        imports.system.exit(1);
    }
};
const now = new Date(2026, 2, 1, 12);
eq(dayKey(now), '2026-03-01', 'day key');
const saved = parseUsage(JSON.stringify({ '2026-03-01': { a: 60, b: 90, bad: 'x' }, '2026-02-23': { a: 100 },
    '2026-02-22': { a: 5 }, '2026-01-30': { a: 9 }, junk: { a: 1 } }), now);
eq(Object.keys(saved), ['2026-03-01', '2026-02-23', '2026-02-22'], 'days older than 30 and junk keys dropped');
eq(usageTotals(saved, 1, now), [{ id: 'b', seconds: 90 }, { id: 'a', seconds: 60 }], 'today, longest first');
eq(usageTotals(saved, 7, now)[0], { id: 'a', seconds: 160 }, '7 days span the month change');
eq(usageTotals(saved, 30, now)[0], { id: 'a', seconds: 165 }, '30 days');
eq([parseUsage(null, now), usageTotals({}, 7, now)], [{}, []], 'nothing saved');
const fill = rgb => new Uint8Array(Array.from({ length: 16 }, () => rgb).flat());
eq(dominantTint(fill([120, 120, 120]), 3, 12, 4, 4), null, 'grey cover has no tint');
const red = dominantTint(fill([120, 10, 10]), 3, 12, 4, 4);
eq(parseInt(red.slice(1, 3), 16) > 200 && parseInt(red.slice(3, 5), 16) < 140, true, `dark red is lightened (${red})`);
print(`usage-check: ${n} checks passed`);
