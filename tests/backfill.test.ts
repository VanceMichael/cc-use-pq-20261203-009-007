import assert from 'node:assert/strict';
import test from 'node:test';
import { classEnd, classStart, day, fixture, slot } from './support.js';

/**
 * 现场样本均为合成数据：教练 lin、中途接手的教练 guo、侧面观察的助教 song，
 * 学员 a、b。覆盖断线补报、职责按发生时核对、交接、同源不重复计费、争议核定、
 * 先登记完整先修链、差异处理与财务追查。
 */
async function staffedClass(app: Awaited<ReturnType<typeof fixture>>, people = ['a', 'b']) {
    await app.defaults(people);
    await app.command('/lessons', slot);
    for (const id of people) {
        await app.enroll('seat-' + id, id);
    }
}

test('补报记录各自留痕发生时间与提交人，职责按事实发生时核对，越界负责被拒绝', async t => {
    const app = await fixture(t);
    await staffedClass(app);
    // 助教 song 在整段课次负责侧面观察。
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '侧面观察',
    });
    // 断线期间的事实，课后统一补报：发生时间早于提交时间。
    app.setTime(classEnd + 30);
    await app.backfillOpen();
    const denied = await app.request('/field/reports', {
        id: 'r-x', booking: 'seat-a', kind: 'observation', stage: 0, units: 10000,
        note: '非负责员工', occurredAt: classStart + 5,
    }, { role: 'assistant', actor: 'guo', expected: 422 });
    assert.equal(denied.code, 'responsibility_gap');
    const future = await app.request('/field/reports', {
        id: 'r-future', booking: 'seat-a', kind: 'observation', stage: 0, units: 10000,
        note: '时间穿越', occurredAt: classEnd + 31,
    }, { role: 'assistant', actor: 'song', expected: 422 });
    assert.equal(future.code, 'report_window');
    const report = await app.report({
        id: 'r-obs-a0', booking: 'seat-a', kind: 'observation', stage: 0, units: 10000,
        note: '助教看到学员完成入门', occurredAt: classStart + 5,
    }, { role: 'assistant', actor: 'song' });
    assert.equal(report.fact.status, 'observed');
    assert.equal(report.report.backfill, true);
    assert.equal(report.report.occurredAt, classStart + 5);
    assert.equal(report.report.submittedAt, classEnd + 30);
    const book = await app.query('/lessons/one/reports', 'office');
    const row = book.roster.find((item: { booking: string }) => item.booking === 'seat-a');
    assert.equal(row.reports[0].reporter, 'song');
    assert.equal(row.reports[0].reporterRole, 'assistant');
    assert.equal(book.duties[0].duty, 'lead');
});

test('教练授课与助教观察指向同一次练习只产生一个事实，多一个见证不重复计费', async t => {
    const app = await fixture(t);
    await staffedClass(app);
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '观察',
    });
    app.setTime(classEnd + 40);
    await app.backfillOpen();
    await app.report({
        id: 'att-a', booking: 'seat-a', kind: 'attendance',
        note: '到场', occurredAt: classStart + 1,
    }, { role: 'coach', actor: 'lin' });
    const teaching = await app.report({
        id: 'teach-a0', booking: 'seat-a', kind: 'teaching', stage: 0, units: 10000,
        note: '教练带练入门', occurredAt: classStart + 10,
    }, { role: 'coach', actor: 'lin' });
    assert.equal(teaching.fact.status, 'adopted');
    const witness = await app.report({
        id: 'obs-a0', booking: 'seat-a', kind: 'observation', stage: 0, units: 10000,
        note: '助教旁证同一练习', occurredAt: classStart + 11,
    }, { role: 'assistant', actor: 'song' });
    // 旁证归并进同一事实，不新增计费事实，状态保持已采纳。
    assert.equal(witness.fact.id, teaching.fact.id);
    assert.equal(witness.fact.status, 'adopted');
    assert.equal(witness.fact.reports.length, 2);
    const coverage = await app.query('/lessons/one/coverage', 'office');
    const line = coverage.rows.find((item: { booking: string }) => item.booking === 'seat-a');
    assert.deepEqual(line.disputedStages, []);
    assert.equal(line.recognizedBps, 2500);
});

test('两份材料对完成量有分歧时挂起争议，有权员工核定后才进入可承认链', async t => {
    const app = await fixture(t);
    await staffedClass(app);
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '观察',
    });
    app.setTime(classEnd + 50);
    await app.backfillOpen();
    await app.report({
        id: 'att-a', booking: 'seat-a', kind: 'attendance', note: '到场', occurredAt: classStart + 1,
    }, { role: 'coach', actor: 'lin' });
    await app.report({
        id: 'teach-a1', booking: 'seat-a', kind: 'teaching', stage: 0, units: 10000,
        note: '教练称入门完成', occurredAt: classStart + 8,
    }, { role: 'coach', actor: 'lin' });
    const clash = await app.report({
        id: 'obs-a1', booking: 'seat-a', kind: 'observation', stage: 0, units: 6000,
        note: '助教仅看到部分完成', occurredAt: classStart + 9,
    }, { role: 'assistant', actor: 'song' });
    assert.equal(clash.fact.status, 'disputed');
    // 争议未决时，承认比例为 0，且不能登记。
    const blocked = await app.request('/field/bookings/seat-a/register', {}, { expected: 422 });
    assert.equal(blocked.code, 'nothing_recognized');
    const notAllowed = await app.request('/field/bookings/seat-a/facts/0/settle', {
        decision: 'confirm', units: 10000, note: '助教无权核定',
    }, { role: 'assistant', actor: 'song', expected: 403 });
    assert.equal(notAllowed.code, 'role');
    const settled = await app.settle('seat-a', 0, {
        decision: 'confirm', units: 10000, note: '教务复核采用教练记录',
    }, { role: 'office' });
    assert.equal(settled.status, 'confirmed');
    assert.equal(settled.adoptedUnits, 10000);
    const coverage = await app.query('/lessons/one/coverage', 'office');
    const line = coverage.rows.find((item: { booking: string }) => item.booking === 'seat-a');
    assert.equal(line.recognizedBps, 2500);
    assert.equal(line.nextTeachableStage, 1);
});

test('与争议无先修关系且完整的训练可先登记，先修链在争议处截断', async t => {
    const app = await fixture(t);
    await staffedClass(app, ['a']);
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '观察',
    });
    app.setTime(classEnd + 60);
    await app.backfillOpen();
    await app.report({
        id: 'att-a', booking: 'seat-a', kind: 'attendance', note: '到场', occurredAt: classStart + 1,
    }, { role: 'coach', actor: 'lin' });
    // 阶段 0 完整且无争议，先登记。
    await app.report({
        id: 't0', booking: 'seat-a', kind: 'teaching', stage: 0, units: 10000,
        note: '入门完成', occurredAt: classStart + 10,
    }, { role: 'coach', actor: 'lin' });
    const first = await app.register('seat-a', { role: 'office' });
    assert.equal(first.recognizedBps, 2500);
    assert.equal(first.registeredThroughStage, 0);
    // 阶段 1 出现争议；阶段 2 即使有旁证也因先修关系不能承认。
    await app.report({
        id: 't1', booking: 'seat-a', kind: 'teaching', stage: 1, units: 10000,
        note: '教练称练习完成', occurredAt: classStart + 25,
    }, { role: 'coach', actor: 'lin' });
    await app.report({
        id: 'o1', booking: 'seat-a', kind: 'observation', stage: 1, units: 4000,
        note: '助教认为练习未完成', occurredAt: classStart + 26,
    }, { role: 'assistant', actor: 'song' });
    await app.report({
        id: 'o2', booking: 'seat-a', kind: 'observation', stage: 2, units: 10000,
        note: '复盘出现过', occurredAt: classStart + 45,
    }, { role: 'assistant', actor: 'song' });
    const duplicate = await app.request('/field/bookings/seat-a/register', {}, { expected: 409 });
    assert.equal(duplicate.code, 'already_billed');
    const settlement = await app.query('/lessons/one/settlement', 'finance');
    const line = settlement.rows.find((item: { booking: string }) => item.booking === 'seat-a');
    assert.equal(line.invoice, 'seat-a');
    assert.equal(line.recognized, 2500);
    assert.deepEqual(line.blockers.map((b: { stage: number }) => b.stage), [1, 2]);
});

test('中途交接保留前后实际负责关系，接手教练按交接后区间补报', async t => {
    const app = await fixture(t);
    await staffedClass(app, ['a']);
    const handoverAt = classStart + 20;
    await app.handover('one', {
        id: 'take-guo', at: handoverAt, outgoing: 'lin', incoming: 'guo',
        learners: [], note: 'lin 临时接手其他学员，guo 接续',
    });
    app.setTime(classEnd + 70);
    await app.backfillOpen();
    // guo 不能补报交接前的事实。
    const before = await app.request('/field/reports', {
        id: 'early', booking: 'seat-a', kind: 'teaching', stage: 0, units: 10000,
        note: '交接前', occurredAt: classStart + 5,
    }, { role: 'coach', actor: 'guo', expected: 422 });
    assert.equal(before.code, 'responsibility_gap');
    // lin 不能补报交接后的事实。
    const after = await app.request('/field/reports', {
        id: 'late', booking: 'seat-a', kind: 'attendance',
        note: '交接后', occurredAt: handoverAt + 5,
    }, { role: 'coach', actor: 'lin', expected: 422 });
    assert.equal(after.code, 'responsibility_gap');
    // lin 报交接前、guo 报交接后，各按实际负责关系成立。
    await app.report({
        id: 'lin-att', booking: 'seat-a', kind: 'attendance', note: 'lin 签到',
        occurredAt: classStart + 2,
    }, { role: 'coach', actor: 'lin' });
    await app.report({
        id: 'lin-t0', booking: 'seat-a', kind: 'teaching', stage: 0, units: 10000,
        note: '入门由 lin 完成', occurredAt: classStart + 10,
    }, { role: 'coach', actor: 'lin' });
    await app.report({
        id: 'guo-t1', booking: 'seat-a', kind: 'teaching', stage: 1, units: 10000,
        note: '练习由 guo 接续', occurredAt: handoverAt + 8,
    }, { role: 'coach', actor: 'guo' });
    const book = await app.query('/lessons/one/reports', 'office');
    const duties = book.duties.filter((d: { staff: string }) => d.staff === 'guo' || d.staff === 'lin');
    assert.ok(duties.some((d: { staff: string; from: number; to: number }) =>
        d.staff === 'lin' && d.to === handoverAt));
    assert.ok(duties.some((d: { staff: string; from: number }) =>
        d.staff === 'guo' && d.from === handoverAt));
    const coverage = await app.query('/lessons/one/coverage', 'office');
    assert.equal(coverage.rows[0].recognizedBps, 7500);
});

test('核定后补报涉及其他学员或共同证明的阶段按差异处理，整堂课不重复收费', async t => {
    const app = await fixture(t);
    await staffedClass(app);
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '观察',
    });
    app.setTime(classStart);
    const opened = await app.openClass();
    await app.command('/field/bookings/seat-a/checkin', { expected: 1 }, { role: 'coach' });
    app.setTime(classStart + 10);
    await app.stage('seat-a', 2, 0, 10000);
    app.setTime(classStart + 20);
    await app.stage('seat-a', 3, 1, 10000);
    app.setTime(classStart + 30);
    await app.stage('seat-a', 4, 2, 10000);
    await app.resolve('seat-a', 5, 'taught');
    app.setTime(classEnd);
    await app.resolve('seat-b', 1, 'absent');
    const closed = await app.command('/field/lessons/one/close',
        { expected: opened.lesson.rosterRevision }, { role: 'coach' });
    const originalInvoice = closed.invoices.find((i: { booking: string }) => i.booking === 'seat-a');
    // 课后更多补报到达：旁证同一已计费阶段 -> 共同证明差异；分歧 -> 计费后冲突差异。
    app.setTime(classEnd + 90);
    const corroborated = await app.report({
        id: 'late-obs', booking: 'seat-a', kind: 'observation', stage: 0, units: 10000,
        note: '助教补传旁证', occurredAt: classStart + 11,
    }, { role: 'assistant', actor: 'song' });
    assert.equal(corroborated.difference.code, 'jointly_corroborated');
    const conflictReport = await app.report({
        id: 'late-conflict', booking: 'seat-a', kind: 'teaching', stage: 1, units: 5000,
        note: '另一名教练补报不同完成量', occurredAt: classStart + 22,
    }, { role: 'coach', actor: 'lin' });
    assert.equal(conflictReport.difference.code, 'post_billing_conflict');
    // 另一名先前无材料学员的补报 -> 额外主体差异，仍不产生第二张账单。
    const extra = await app.report({
        id: 'late-att-b', booking: 'seat-b', kind: 'attendance',
        note: '补报称 b 实际到场', occurredAt: classStart + 3,
    }, { role: 'coach', actor: 'lin' });
    assert.equal(extra.difference.code, 'extra_subject');
    const charges = await app.query('/lessons/one/charges', 'finance');
    assert.equal(charges.rows.length, 2);
    const stillOne = charges.rows.find((r: { booking: string }) => r.booking === 'seat-a');
    assert.equal(stillOne.invoiced, originalInvoice.cash);
    const settlement = await app.query('/lessons/one/settlement', 'finance');
    const codes = settlement.differences.map((d: { code: string }) => d.code).sort();
    assert.deepEqual(codes, ['extra_subject', 'jointly_corroborated', 'post_billing_conflict']);
});

test('在线授课与断线补报兼容：同一学员先在线签到、课后补报后续阶段并正常结课计费', async t => {
    const app = await fixture(t);
    await staffedClass(app, ['a']);
    await app.duty('one', {
        id: 'assist-song', staff: 'song', duty: 'assistant',
        from: classStart, to: classEnd, learners: [], note: '观察',
    });
    app.setTime(classStart);
    const opened = await app.openClass();
    // 网络尚通时在线完成签到和第一阶段。
    await app.command('/field/bookings/seat-a/checkin', { expected: 1 }, { role: 'coach' });
    app.setTime(classStart + 8);
    await app.stage('seat-a', 2, 0, 10000);
    // 网络中断，课后补报剩余阶段。
    app.setTime(classEnd + 20);
    await app.report({
        id: 'bf-t1', booking: 'seat-a', kind: 'teaching', stage: 1, units: 10000,
        note: '断线补报练习阶段', occurredAt: classStart + 25,
    }, { role: 'coach', actor: 'lin' });
    await app.report({
        id: 'bf-t2', booking: 'seat-a', kind: 'teaching', stage: 2, units: 10000,
        note: '断线补报复盘', occurredAt: classStart + 40,
    }, { role: 'coach', actor: 'lin' });
    const visit = await app.query('/bookings/seat-a');
    assert.equal(visit.visit.marks.length, 3);
    await app.resolve('seat-a', visit.visit.revision, 'taught');
    const closed = await app.command('/field/lessons/one/close',
        { expected: opened.lesson.rosterRevision }, { role: 'coach' });
    assert.equal(closed.lesson.status, 'closed');
    const full = closed.invoices.find((i: { booking: string }) => i.booking === 'seat-a');
    assert.equal(full.recognized, 10000);
    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true);
});

test('账段封存后补报不能改写旧账，差异仍可被财务追查', async t => {
    const app = await fixture(t);
    await staffedClass(app, ['a']);
    app.setTime(classStart);
    const opened = await app.openClass();
    await app.command('/field/bookings/seat-a/checkin', { expected: 1 }, { role: 'coach' });
    app.setTime(classStart + 10);
    await app.stage('seat-a', 2, 0, 10000);
    await app.resolve('seat-a', 3, 'interrupted');
    app.setTime(classEnd);
    await app.command('/field/lessons/one/close',
        { expected: opened.lesson.rosterRevision }, { role: 'coach' });
    const from = day;
    const to = classEnd + 1;
    app.setTime(to);
    const preview = await app.query('/periods/preview?from=' + from + '&to=' + to, 'finance');
    await app.command('/periods', { id: 'sealed', from, to, expected: preview }, { role: 'finance' });
    app.setTime(classEnd + 120);
    // 已封存账段内的事实不再被改写；补报作为差异留痕，且不新增账单。
    const late = await app.report({
        id: 'sealed-late', booking: 'seat-a', kind: 'teaching', stage: 1, units: 10000,
        note: '账段封存后的补报', occurredAt: classStart + 30,
    }, { role: 'coach', actor: 'lin' });
    assert.equal(late.difference.code, 'post_billing_conflict');
    const settlement = await app.query('/lessons/one/settlement', 'finance');
    assert.ok(settlement.differences.some((d: { report: string }) => d.report === 'sealed-late'));
});
