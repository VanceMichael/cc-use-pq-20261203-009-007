import {
    authorize, conflict, find, refuse, type Actor, type DutySegment, type Minute, type State,
} from '../model.js';
import {
    assignDuty, decideFact, factsOf, handoverDuty, lessonDifferences, nextTeachableStage,
    receiveReport, recognizedBps, reportsOf, type ReportInput,
} from './reporting.js';
import { issueInvoice } from '../finance/billing.js';

function staffRole(actor: Actor) {
    if (actor.role !== 'coach' && actor.role !== 'office') {
        authorize(actor, 'office', 'coach');
    }
}

/** 登记助教观察区间或教练负责区间；教务或该班当班教练可办。 */
export function registerDuty(state: State, lessonId: string, input: {
    id: string; staff: string; duty: DutySegment['duty'];
    from: Minute; to: Minute; learners: string[]; note: string;
}, actor: Actor, now: Minute) {
    staffRole(actor);
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (actor.role === 'coach' && !lesson.coaches.includes(actor.id)) {
        authorize(actor, 'office');
    }
    return assignDuty(state, lessonId, input, actor, now);
}

export function registerHandover(state: State, lessonId: string, input: {
    id: string; at: Minute; outgoing: string; incoming: string; learners: string[]; note: string;
}, actor: Actor, now: Minute) {
    staffRole(actor);
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (actor.role === 'coach' && !lesson.coaches.includes(actor.id) && actor.id !== input.outgoing) {
        authorize(actor, 'office');
    }
    return handoverDuty(state, lessonId, {
        id: input.id, from: input.at, outgoing: input.outgoing, incoming: input.incoming,
        learners: input.learners, note: input.note,
    }, actor, now);
}

export function backfillReport(state: State, input: ReportInput, actor: Actor, now: Minute) {
    return receiveReport(state, input, actor, now);
}

export function settleFact(state: State, bookingId: string, stage: number,
    decision: 'confirm' | 'reject', units: number | undefined, note: string, actor: Actor, now: Minute) {
    return decideFact(state, bookingId, stage, decision, units, note, actor, now);
}

/** 先登记无先修争议、已完整证明的连续训练，按已承认比例出一张账单。 */
export function registerBookingTeaching(state: State, bookingId: string, actor: Actor, now: Minute) {
    if (actor.role !== 'office' && actor.role !== 'coach') {
        authorize(actor, 'office', 'coach');
    }
    const booking = find(state.bookings, bookingId, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (actor.role === 'coach' && !lesson.coaches.includes(actor.id)) {
        authorize(actor, 'office');
    }
    if (state.invoices[bookingId]) {
        conflict('already_billed', '该学员已出账，后续补报按差异处理，不能重复收费');
    }
    const recognized = recognizedBps(state, lesson, bookingId);
    if (recognized <= 0) {
        refuse('nothing_recognized', '尚无连续可承认的教学事实可以登记');
    }
    for (let stage = 0; stage < lesson.product.stageWeights.length; stage += 1) {
        const fact = state.facts[bookingId + '#s' + stage];
        if (fact && (fact.status === 'adopted' || fact.status === 'confirmed')) {
            fact.billingLocked = true;
        }
    }
    const next = nextTeachableStage(state, lesson, bookingId);
    const invoice = issueInvoice(state, booking, 'teaching', recognized, actor, now);
    return { invoice, recognizedBps: recognized, registeredThroughStage: next - 1, nextStage: next };
}

/** 教务视角：一课之内的出勤、观察、授课记录及各自发生时间、提交人和归并事实。 */
export function lessonReportBook(state: State, lessonId: string) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    const bookings = Object.values(state.bookings).filter(row => row.lesson === lessonId)
        .sort((a, b) => a.id.localeCompare(b.id));
    const rows = bookings.map(booking => ({
        booking: booking.id,
        learner: booking.learner,
        reports: reportsOf(state, booking.id).map(row => ({
            id: row.id, kind: row.kind, stage: row.stage, units: row.units,
            reporter: row.reporter, reporterRole: row.reporterRole,
            occurredAt: row.occurredAt, submittedAt: row.submittedAt,
            backfill: row.backfill, note: row.note, corroborates: row.corroborates,
        })),
        facts: factsOf(state, booking.id).map(fact => ({
            stage: fact.stage, status: fact.status, units: fact.units,
            adoptedUnits: fact.adoptedUnits, billingLocked: fact.billingLocked,
            decidedBy: fact.decidedBy, decidedAt: fact.decidedAt, decisionNote: fact.decisionNote,
            sources: fact.reports,
        })),
        differences: lessonDifferences(state, lessonId).filter(row => row.booking === booking.id),
    }));
    return {
        lesson: lessonId,
        duties: Object.values(state.duties).filter(row => row.lesson === lessonId)
            .sort((a, b) => a.from - b.from || a.staff.localeCompare(b.staff)),
        roster: rows,
    };
}

/** 教务查询：每个学员已承认到哪一阶段、争议卡在哪、接续后可教阶段。 */
export function lessonCoverage(state: State, lessonId: string) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    const bookings = Object.values(state.bookings)
        .filter(row => row.lesson === lessonId && row.status === 'enrolled')
        .sort((a, b) => a.id.localeCompare(b.id));
    return {
        lesson: lessonId,
        stageLabels: lesson.product.stageLabels,
        rows: bookings.map(booking => {
            const facts = factsOf(state, booking.id);
            const disputed = facts.filter(fact => fact.status === 'disputed').map(fact => fact.stage);
            const observedOnly = facts.filter(fact => fact.status === 'observed').map(fact => fact.stage);
            return {
                booking: booking.id,
                learner: booking.learner,
                recognizedBps: recognizedBps(state, lesson, booking.id),
                nextTeachableStage: nextTeachableStage(state, lesson, booking.id),
                disputedStages: disputed,
                observedOnlyStages: observedOnly,
                billed: Boolean(state.invoices[booking.id]),
            };
        }),
    };
}

/** 财务视角：已承认教学、阻塞出账的争议与差异。 */
export function financeSettlement(state: State, lessonId: string) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    const bookings = Object.values(state.bookings)
        .filter(row => row.lesson === lessonId && row.status === 'enrolled')
        .sort((a, b) => a.id.localeCompare(b.id));
    const rows = bookings.map(booking => {
        const facts = factsOf(state, booking.id);
        // 阻塞项是所有未进入承认链的阶段；已承认（adopted/confirmed）的阶段不阻塞。
        const blockers = facts.filter(fact => fact.status !== 'adopted' && fact.status !== 'confirmed')
            .map(fact => ({ stage: fact.stage, status: fact.status, billingLocked: fact.billingLocked }));
        const invoice = state.invoices[booking.id];
        return {
            booking: booking.id,
            learner: booking.learner,
            recognizedBps: recognizedBps(state, lesson, booking.id),
            invoice: invoice?.id,
            recognized: invoice?.recognized,
            blockers,
            differences: lessonDifferences(state, lessonId).filter(row => row.booking === booking.id)
                .map(row => ({ code: row.code, detail: row.detail, report: row.report })),
        };
    });
    return {
        lesson: lessonId,
        phase: lesson.status,
        differences: lessonDifferences(state, lessonId),
        rows,
    };
}
