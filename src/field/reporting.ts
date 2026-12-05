import {
    conflict, find, insert, interval, refuse,
    type Actor, type Booking, type DutySegment, type FactStatus, type FieldDifference,
    type FieldReport, type Lesson, type Minute, type ReportKind, type StageFact, type State,
} from '../model.js';
import { canTeach } from '../program/catalog.js';

export function factKey(booking: string, stage: number) {
    return booking + '#s' + stage;
}

export function reportsOf(state: State, booking: string) {
    return Object.values(state.reports).filter(row => row.booking === booking)
        .sort((a, b) => a.occurredAt - b.occurredAt || a.id.localeCompare(b.id));
}

export function factsOf(state: State, booking: string) {
    return Object.values(state.facts).filter(row => row.booking === booking)
        .sort((a, b) => a.stage - b.stage);
}

function enrolledLearners(state: State, lesson: Lesson) {
    return Object.values(state.bookings)
        .filter(row => row.lesson === lesson.id && row.status === 'enrolled')
        .map(row => row.learner);
}

function scopeCovers(segment: DutySegment, learner: string) {
    return segment.learners.length === 0 || segment.learners.includes(learner);
}

/** 按事实发生时的职责区间核对员工角色与负责学员范围，而不是按提交时的岗位现状。 */
export function responsibilityAt(state: State, lesson: Lesson, booking: Booking, actor: Actor,
    at: Minute, duty: DutySegment['duty']): DutySegment {
    const segment = Object.values(state.duties).find(row =>
        row.lesson === lesson.id && row.staff === actor.id && row.duty === duty
        && row.from <= at && at < row.to && scopeCovers(row, booking.learner));
    if (!segment) {
        refuse('responsibility_gap', '该员工在事实发生时不负责此学员，不能以该身份补报');
    }
    return segment;
}

function validateStaff(state: State, lesson: Lesson, staff: string, duty: DutySegment['duty'],
    from: Minute, to: Minute) {
    const coach = find(state.coaches, staff, 'staff');
    if (duty === 'lead') {
        if (!canTeach(coach, lesson.product, from, to)) {
            refuse('staff_qualification', '接手指派的教练无该课型资格或时间不能覆盖区间 ' + staff);
        }
    } else if (!coach.endorsements.includes(lesson.product.track)) {
        refuse('staff_qualification', '助教没有该板种的观察资质 ' + staff);
    }
}

function validateScope(state: State, lesson: Lesson, learners: string[]) {
    const roster = new Set(enrolledLearners(state, lesson));
    for (const learner of learners) {
        if (!roster.has(learner)) {
            refuse('scope_learner', '负责范围中的学员不在该课已确认名册内 ' + learner);
        }
    }
    if (new Set(learners).size !== learners.length) {
        refuse('scope_duplicate', '负责学员范围重复');
    }
}

export interface DutyInput {
    id: string;
    staff: string;
    duty: DutySegment['duty'];
    from: Minute;
    to: Minute;
    learners: string[];
    note: string;
}

/** 登记某员工在课次中的职责区间（当班教练或侧面观察的助教）。 */
export function assignDuty(state: State, lessonId: string, input: DutyInput, actor: Actor, now: Minute) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (lesson.status === 'cancelled') {
        conflict('lesson_cancelled', '已取消课次不能再登记职责');
    }
    interval(input.from, input.to);
    if (input.from < lesson.start || input.to > lesson.end) {
        refuse('duty_window', '职责区间必须落在课次时段内');
    }
    validateStaff(state, lesson, input.staff, input.duty, input.from, input.to);
    validateScope(state, lesson, input.learners);
    const clash = Object.values(state.duties).find(row =>
        row.lesson === lesson.id && row.staff === input.staff && row.duty === input.duty
        && row.from < input.to && input.from < row.to
        && (row.learners.length === 0 || input.learners.length === 0
            || input.learners.some(id => row.learners.includes(id))));
    if (clash) {
        conflict('duty_overlap', '同一员工在交叠区间已承担相同职责，请改用交接');
    }
    const segment: DutySegment = {
        id: input.id, lesson: lessonId, staff: input.staff, duty: input.duty,
        from: input.from, to: input.to, learners: [...input.learners], note: input.note,
    };
    return insert(state.duties, segment.id, segment);
}

export interface HandoverInput {
    id: string;
    from: Minute;
    outgoing: string;
    incoming: string;
    learners: string[];
    note: string;
}

/**
 * 中途交接：把 outgoing 在交接时刻之后对指定学员的负责关系切给 incoming，
 * 交接前后的实际负责区间都保留。
 */
export function handoverDuty(state: State, lessonId: string, input: HandoverInput, actor: Actor, now: Minute) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (lesson.status === 'cancelled') {
        conflict('lesson_cancelled', '已取消课次不能再办理交接');
    }
    if (!(input.from > lesson.start && input.from < lesson.end)) {
        refuse('handover_window', '交接时刻必须落在课次进行中');
    }
    if (input.outgoing === input.incoming) {
        refuse('handover_staff', '交接双方须是不同员工');
    }
    find(state.coaches, input.incoming, 'staff');
    validateScope(state, lesson, input.learners);
    // 若尚未在线开课，先按排班冻结当班教练的基线负责区间，再切分交接。
    if (!Object.values(state.duties).some(row =>
        row.lesson === lessonId && row.duty === 'lead' && row.staff === input.outgoing)) {
        seedLeadDuties(state, lesson);
    }
    const active = Object.values(state.duties).filter(row =>
        row.lesson === lessonId && row.staff === input.outgoing && row.duty === 'lead'
        && row.from <= input.from && input.from < row.to);
    if (!active.length) {
        refuse('handover_missing', '交接时刻找不到原负责教练的有效职责区间');
    }
    const roster = enrolledLearners(state, lesson);
    const requested = input.learners.length ? input.learners
        : [...new Set(active.flatMap(row => row.learners.length ? row.learners : roster))];
    const moved = new Set(requested);
    let serial = 0;
    const endAt = Math.max(...active.map(row => row.to), input.from);
    validateStaff(state, lesson, input.incoming, 'lead', input.from, endAt);
    for (const segment of active) {
        const covered = segment.learners.length === 0 ? roster : segment.learners;
        const here = covered.filter(id => moved.has(id));
        if (!here.length) {
            continue;
        }
        if (segment.learners.length === 0 || (here.length === segment.learners.length
            && here.every(id => segment.learners.includes(id)))) {
            // 整段负责这些学员：原教练负责关系在交接点结束，其后由接手教练承担。
            segment.to = input.from;
        } else {
            segment.learners = segment.learners.filter(id => !moved.has(id));
            insert(state.duties, segment.id + '-pre-' + (serial += 1), {
                ...segment, id: segment.id + '-pre-' + serial, to: input.from, learners: here,
            });
        }
    }
    const incoming: DutySegment = {
        id: input.id, lesson: lessonId, staff: input.incoming, duty: 'lead',
        from: input.from, to: endAt, learners: [...moved], note: input.note,
    };
    return {
        incoming: insert(state.duties, incoming.id, incoming),
        moved: [...moved], at: input.from, by: actor.id, now,
    };
}

/** 开课时为每名当班教练冻结覆盖全班的负责区间，作为事后按发生时间核对的基线。 */
export function seedLeadDuties(state: State, lesson: Lesson) {
    const seeded = [];
    for (const staff of lesson.coaches) {
        const id = 'lead-' + lesson.id + '-' + staff;
        if (Object.hasOwn(state.duties, id)) {
            seeded.push(state.duties[id]);
            continue;
        }
        const segment: DutySegment = {
            id, lesson: lesson.id, staff, duty: 'lead',
            from: lesson.start, to: lesson.end, learners: [], note: '开课当班教练',
        };
        seeded.push(insert(state.duties, id, segment));
    }
    return seeded;
}

export function ensureField(state: State, booking: Booking) {
    let record = state.field[booking.id];
    if (!record) {
        record = { booking: booking.id, marks: [], revision: 1 };
        state.field[booking.id] = record;
    }
    return record;
}

function teachingReports(fact: StageFact, state: State) {
    return fact.reports.map(id => find(state.reports, id, 'report'))
        .filter(row => row.kind === 'teaching')
        .sort((a, b) => b.occurredAt - a.occurredAt || a.id.localeCompare(b.id));
}

function observationReports(fact: StageFact, state: State) {
    return fact.reports.map(id => find(state.reports, id, 'report'))
        .filter(row => row.kind === 'observation');
}

/** 依据归并到同一阶段事实的全部来源重算状态；一致才采纳，分歧即挂起争议。 */
function recompute(state: State, fact: StageFact, lesson: Lesson) {
    const teaching = teachingReports(fact, state);
    const observations = observationReports(fact, state);
    if (!teaching.length) {
        fact.status = 'observed';
        fact.units = observations.find(row => row.units !== undefined)?.units;
        fact.adoptedUnits = undefined;
        return;
    }
    const latest = teaching[0];
    const teachingUnits = new Set(teaching.map(row => row.units));
    const witnessUnits = new Set(observations.map(row => row.units).filter((v): v is number => v !== undefined));
    const consistent = teachingUnits.size === 1
        && [...witnessUnits].every(value => value === latest.units);
    fact.units = latest.units;
    if (!consistent) {
        fact.status = 'disputed';
        fact.decidedBy = undefined;
        fact.decidedAt = undefined;
        fact.decisionNote = undefined;
        fact.adoptedUnits = undefined;
        return;
    }
    if (fact.status !== 'confirmed') {
        fact.status = 'adopted';
        fact.adoptedUnits = latest.units;
        fact.decidedBy = undefined;
        fact.decidedAt = undefined;
        fact.decisionNote = undefined;
    }
}

/** 把已采纳/确认的阶段事实按顺序物化回现场 marks，供既有出勤与计费链路复用。 */
export function materialize(state: State, booking: Booking, lesson: Lesson) {
    if (lesson.status === 'closed') {
        return;
    }
    const field = ensureField(state, booking);
    const marks = factsOf(state, booking.id)
        .filter(fact => fact.status === 'adopted' || fact.status === 'confirmed')
        .sort((a, b) => a.stage - b.stage)
        .map(fact => {
            const source = teachingReports(fact, state)[0];
            return {
                stage: fact.stage,
                units: fact.adoptedUnits ?? fact.units ?? 0,
                by: source?.reporter ?? fact.decidedBy ?? 'desk',
                at: source?.occurredAt ?? lesson.start,
                note: source?.note ?? fact.decisionNote ?? '核定采纳',
            };
        });
    field.marks = marks;
}

function addDifference(state: State, report: FieldReport, code: FieldDifference['code'], detail: string, now: Minute) {
    const id = 'diff-' + report.id;
    if (Object.hasOwn(state.differences, id)) {
        return state.differences[id];
    }
    const difference: FieldDifference = {
        id, lesson: report.lesson, booking: report.booking, code,
        report: report.id, at: now, detail,
    };
    return insert(state.differences, id, difference);
}

export interface ReportInput {
    id: string;
    booking: string;
    kind: ReportKind;
    stage?: number;
    units?: number;
    note: string;
    occurredAt: Minute;
}

/**
 * 接收一条现场事实（在线或断线补报同源）。
 * 已出账/已结课后的新证据只登记差异，不改动计费事实，整堂课不会重复收费。
 */
export function receiveReport(state: State, input: ReportInput, actor: Actor, now: Minute): {
    report: FieldReport;
    fact?: StageFact;
    difference?: FieldDifference;
} {
    if (actor.role !== 'coach' && actor.role !== 'assistant') {
        refuse('report_role', '只有教练和助教能够提交现场事实');
    }
    const booking = find(state.bookings, input.booking, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (booking.status !== 'enrolled' || lesson.status === 'cancelled') {
        conflict('report_booking', '只能为已确认且未取消的学位登记现场事实');
    }
    if (input.occurredAt > now || input.occurredAt < lesson.start || input.occurredAt >= lesson.end) {
        refuse('report_window', '事实发生时间须在课次时段内且不晚于办理时间');
    }
    if (input.kind !== 'attendance') {
        if (input.stage === undefined || input.stage < 0 || input.stage >= lesson.product.stageWeights.length) {
            refuse('unknown_stage', '阶段不在开课时承诺的教学大纲内');
        }
    }
    if (input.kind === 'teaching' && (input.units === undefined || input.units < 1 || input.units > 10000)) {
        refuse('stage_units', '授课记录的阶段完成量必须处于 1 到 10000');
    }
    if (input.kind === 'observation' && input.units !== undefined
        && (input.units < 1 || input.units > 10000)) {
        refuse('stage_units', '观察记录的完成量必须处于 1 到 10000');
    }
    responsibilityAt(state, lesson, booking, actor, input.occurredAt,
        actor.role === 'coach' ? 'lead' : 'assistant');
    const backfill = now > input.occurredAt || now >= lesson.end;
    const report: FieldReport = {
        id: input.id, booking: booking.id, lesson: lesson.id, kind: input.kind,
        stage: input.stage, units: input.units, note: input.note,
        occurredAt: input.occurredAt, submittedAt: now,
        reporter: actor.id, reporterRole: actor.role, backfill,
    };
    insert(state.reports, report.id, report);
    const field = ensureField(state, booking);
    const lessonClosed = lesson.status === 'closed';
    const billed = Boolean(state.invoices[booking.id]);

    if (input.kind === 'attendance') {
        if (field.checkin) {
            report.corroborates = 'checkin:' + booking.id;
            if (lessonClosed || billed) {
                return {
                    report,
                    difference: addDifference(state, report, 'jointly_corroborated',
                        '出勤事实已由在先记录证明，补报仅作旁证', now),
                };
            }
            return { report };
        }
        if (lessonClosed || billed) {
            report.corroborates = undefined;
            const prior = reportsOf(state, booking.id).filter(row => row.id !== report.id);
            return {
                report,
                difference: addDifference(state, report,
                    prior.length ? 'jointly_corroborated' : 'extra_subject',
                    prior.length ? '该学员已有在先现场材料' : '补报涉及一名先前未纳入核定的学员', now),
            };
        }
        field.checkin = { booking: booking.id, by: actor.id, at: input.occurredAt };
        return { report };
    }

    const key = factKey(booking.id, input.stage!);
    const subjectKnown = reportsOf(state, booking.id).some(row => row.id !== report.id);
    const fact = state.facts[key] ?? {
        id: key, booking: booking.id, lesson: lesson.id, stage: input.stage!,
        status: 'observed' as FactStatus, reports: [], billingLocked: false,
    };
    if (!Object.hasOwn(state.facts, key)) {
        state.facts[key] = fact;
    }
    if (!fact.reports.includes(report.id)) {
        fact.reports.push(report.id);
    }

    // 先按全部来源重算事实状态（采纳/争议/仅观察），保留可追查的真实分歧。
    const previouslyRecognized = fact.status === 'adopted' || fact.status === 'confirmed'
        ? (fact.adoptedUnits ?? fact.units) : undefined;
    recompute(state, fact, lesson);

    if (fact.billingLocked) {
        const code = classifyPostBilling(input, subjectKnown, previouslyRecognized);
        return {
            report, fact,
            difference: addDifference(state, report, code, differenceMessage(code), now),
        };
    }

    if (lessonClosed || billed) {
        // 已结课或已出账后的新证据不改写已承认计费，只登记差异；事实状态保留供追查。
        const code = classifyPostBilling(input, subjectKnown, previouslyRecognized);
        if (fact.status === 'adopted' || fact.status === 'confirmed') {
            fact.billingLocked = true;
        }
        return {
            report, fact,
            difference: addDifference(state, report, code, differenceMessage(code), now),
        };
    }

    materialize(state, booking, lesson);
    return { report, fact };
}

function differenceMessage(code: FieldDifference['code']) {
    return code === 'extra_subject' ? '补报涉及先前未纳入核定的学员，不重复出账'
        : code === 'post_billing_conflict' ? '与已承认教学存在分歧，留待差异追查'
            : '同一练习已由多来源共同证明，不重复计费';
}

/**
 * 计费后到达的证据分类：
 * - 该学员此前完全没有材料 -> 额外主体；
 * - 对一个已承认阶段给出不同完成量 -> 计费后冲突；
 * - 主张一个未被承认的阶段的教学 -> 计费后冲突（扩大已核定范围）；
 * - 与已承认量一致的旁证 -> 共同证明，不重复计费。
 */
function classifyPostBilling(input: ReportInput, subjectKnown: boolean,
    recognizedUnits: number | undefined): FieldDifference['code'] {
    if (!subjectKnown) {
        return 'extra_subject';
    }
    if (recognizedUnits === undefined) {
        return input.kind === 'teaching' ? 'post_billing_conflict' : 'jointly_corroborated';
    }
    const contradicts = input.kind === 'teaching'
        ? input.units !== recognizedUnits
        : input.units !== undefined && input.units !== recognizedUnits;
    return contradicts ? 'post_billing_conflict' : 'jointly_corroborated';
}

/** 在线链路生成内部补报编号，保证同一学位同类事实多条记录时编号唯一。 */
export function onlineReportId(state: State, booking: string, kind: ReportKind, stage?: number) {
    const count = Object.values(state.reports).filter(row => row.booking === booking).length;
    return 'online-' + booking + '-' + kind + '-' + (stage ?? 'att') + '-' + count;
}

/** 有权工作人员（教务或当班教练）对争议阶段作出适用一段的决定。 */
export function decideFact(state: State, bookingId: string, stage: number, decision: 'confirm' | 'reject',
    units: number | undefined, note: string, actor: Actor, now: Minute) {
    const booking = find(state.bookings, bookingId, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (actor.role === 'coach' && !lesson.coaches.includes(actor.id)) {
        refuse('coach_assignment', '只有本次课的教练能够核定争议');
    }
    if (actor.role !== 'office' && actor.role !== 'coach') {
        refuse('decision_role', '只有教务或当班教练能够核定争议');
    }
    const fact = find(state.facts, factKey(bookingId, stage), 'fact');
    if (fact.billingLocked) {
        conflict('fact_locked', '该阶段已纳入计费，不能改写，须按差异处理');
    }
    if (fact.status !== 'disputed') {
        conflict('fact_state', '只有争议中的阶段需要核定');
    }
    if (decision === 'confirm') {
        const value = units ?? fact.units;
        if (value === undefined || value < 1 || value > 10000) {
            refuse('stage_units', '核定采纳的完成量必须处于 1 到 10000');
        }
        fact.status = 'confirmed';
        fact.adoptedUnits = value;
    } else {
        fact.status = 'rejected';
        fact.adoptedUnits = undefined;
    }
    fact.decidedBy = actor.id;
    fact.decidedAt = now;
    fact.decisionNote = note;
    materialize(state, booking, lesson);
    ensureField(state, booking).revision += 1;
    return fact;
}

/** 可承认的教学须从首阶段起连续；争议、仅观察或驳回都会阻断其后的先修链。 */
export function recognizedBps(state: State, lesson: Lesson, bookingId: string) {
    let total = 0;
    for (let stage = 0; stage < lesson.product.stageWeights.length; stage += 1) {
        const fact = state.facts[factKey(bookingId, stage)];
        if (!fact || (fact.status !== 'adopted' && fact.status !== 'confirmed')) {
            break;
        }
        const units = fact.adoptedUnits ?? fact.units ?? 0;
        total += units * lesson.product.stageWeights[stage];
    }
    return Math.floor(total / 10000);
}

/** 接续后第一个可教阶段：第一个尚未被采纳/确认的阶段。 */
export function nextTeachableStage(state: State, lesson: Lesson, bookingId: string) {
    for (let stage = 0; stage < lesson.product.stageWeights.length; stage += 1) {
        const fact = state.facts[factKey(bookingId, stage)];
        if (!fact || (fact.status !== 'adopted' && fact.status !== 'confirmed')) {
            return stage;
        }
    }
    return lesson.product.stageWeights.length;
}

/** 出勤须有真实签到或出勤类事实；职责区间只证明负责关系，不证明学员到场。 */
export function attendanceProven(state: State, bookingId: string) {
    const field = state.field[bookingId];
    return Boolean(field?.checkin)
        || Object.values(state.reports).some(row =>
            row.booking === bookingId && row.kind === 'attendance');
}

export function lockBookingFacts(state: State, bookingId: string) {
    for (const fact of factsOf(state, bookingId)) {
        fact.billingLocked = true;
    }
}

/** 先登记与争议没有先修关系、已能证明完整的连续训练；一次只出一张账单。 */
export function registerRecognized(state: State, bookingId: string, actor: Actor, now: Minute) {
    const booking = find(state.bookings, bookingId, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (state.invoices[bookingId]) {
        conflict('already_billed', '该学员已出账，后续补报按差异处理，不能重复收费');
    }
    const recognized = recognizedBps(state, lesson, bookingId);
    if (recognized <= 0) {
        conflict('nothing_recognized', '尚无连续可承认的教学事实可以登记');
    }
    for (let stage = 0; stage < lesson.product.stageWeights.length; stage += 1) {
        const fact = state.facts[factKey(bookingId, stage)];
        if (fact && (fact.status === 'adopted' || fact.status === 'confirmed')) {
            fact.billingLocked = true;
        }
    }
    return { recognized, stageCount: nextTeachableStage(state, lesson, bookingId) };
}

export function lessonDifferences(state: State, lessonId: string) {
    return Object.values(state.differences).filter(row => row.lesson === lessonId)
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}
